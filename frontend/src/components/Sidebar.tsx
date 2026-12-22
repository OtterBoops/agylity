import type { ComponentChildren } from 'preact';
import { useState, useEffect, useRef, useCallback } from 'preact/hooks';
import { Link } from 'preact-router/match';
import {
  faAngleLeft,
  faAngleRight,
  faArrowUpRightFromSquare,
  faBars,
  faBell,
  faChartPie,
  faCheckToSlot,
  faBullhorn,
  faCodeBranch,
  faCoins,
  faGear,
  faKey,
  faList,
  faNetworkWired,
  faRotate,
  faSearch,
  faServer,
  faSliders,
  faXmark,
  type IconDefinition,
} from '@fortawesome/free-solid-svg-icons';
import { Icon } from './Icon';
import { checkHealth } from '../api';
import { describeProbe } from '../utils/probe';
import {
  APP_VERSION,
  fetchLatestMainCommit,
  fetchLatestRelease,
  isNewerVersion,
  mainCommitUrl,
  mainCompareUrl,
} from '../utils/version';
import {
  DEFAULT_BUILD_CHANNEL,
  formatBuildLabel,
  isNewerMainCommit,
  normalizeBuildCommit,
  resolveBuildChannel,
  type BuildChannel,
} from '../../../src/shared/build.ts';
import { formatTime, useTimeFormat } from '../utils/time';
import { dialogBackdropClickHandler, useDialogScrollLock } from '../utils/dialog';
import { ConnectionInspectorModal } from './ConnectionInspectorModal';
import { resolveSettingsSection, type SettingsSectionId } from '../utils/settingsHash';

interface SidebarProps {
  coordinatorEnabled?: boolean;
  coordinatorReady?: boolean;
  lastProbeSource?: string;
  lastProbeAt?: string;
  minHeadroomPercent?: number;
  pageTitle?: string;
  isRefreshing?: boolean;
  refreshCooldown?: number;
  remainingCredits?: number | null;
  onRefresh?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenAuthModal?: () => void;
}

interface NavItem {
  href: string;
  label: string;
  icon: IconDefinition;
  badge?: string;
  /** Set for hash-routed items, where the router can only match the pathname. */
  active?: boolean;
  /** Present only on items that collapse in place while the coordinator is disabled. */
  revealed?: boolean;
}

const RELEASES_LATEST_URL = 'https://github.com/OtterBoops/agylity/releases/latest';

const ProbeDot = ({ color, size = 'size-2' }: { color: string; size?: string }) => (
  <span class={`relative flex ${size} shrink-0`}>
    <span
      class={`absolute inline-flex size-full rounded-full opacity-75 motion-reduce:animate-none ${color}`}
    />
    <span class={`relative inline-flex ${size} rounded-full ${color}`} />
  </span>
);

const NavCollapse = ({
  revealed,
  animate,
  children,
}: {
  revealed: boolean;
  animate: boolean;
  children: ComponentChildren;
}) => (
  <div
    class={`grid ${
      animate
        ? 'transition-[grid-template-rows,opacity] duration-200 motion-reduce:transition-none'
        : ''
    } ${revealed ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}
    inert={!revealed}
    aria-hidden={!revealed}
  >
    <div class="overflow-hidden">{children}</div>
  </div>
);

export const Sidebar = ({
  coordinatorEnabled = false,
  coordinatorReady = false,
  lastProbeSource,
  lastProbeAt,
  minHeadroomPercent = 10,
  pageTitle,
  isRefreshing = false,
  refreshCooldown = 0,
  remainingCredits = null,
  onRefresh,
  onOpenCommandPalette,
  onOpenAuthModal,
}: SidebarProps) => {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [animateCoordinatorNav, setAnimateCoordinatorNav] = useState(false);

  useEffect(() => {
    if (!coordinatorReady) return;
    setAnimateCoordinatorNav(true);
  }, [coordinatorReady]);
  const mobileNavRef = useRef<HTMLDialogElement>(null);
  const mobileToggleRef = useRef<HTMLButtonElement>(null);

  const openMobileNav = useCallback(() => {
    const dialog = mobileNavRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    setMobileOpen(true);
  }, []);

  const closeMobileNav = useCallback(() => {
    const dialog = mobileNavRef.current;
    if (dialog?.open) dialog.close();
  }, []);

  useDialogScrollLock(mobileOpen);

  useEffect(() => {
    if (!mobileOpen) return;
    const frame = requestAnimationFrame(() => {
      mobileNavRef.current?.querySelector<HTMLElement>('a[href]')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [mobileOpen]);

  useEffect(() => {
    const query = window.matchMedia('(min-width: 768px)');
    const sync = () => {
      if (query.matches) closeMobileNav();
    };
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [closeMobileNav]);
  const [isCollapsed, setIsCollapsed] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      try {
        return localStorage.getItem('agylity_sidebar_collapsed') === 'true';
      } catch {
        return false;
      }
    }
    return false;
  });

  const toggleCollapse = () => {
    setIsCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('agylity_sidebar_collapsed', String(next));
      } catch {}
      return next;
    });
  };

  // Provenance lives on the coordinator, not the bundle: one client build serves every channel.
  const [build, setBuild] = useState<{
    channel: BuildChannel;
    commit: string | null;
  } | null>(null);

  const [updateInfo, setUpdateInfo] = useState<{
    hasUpdate: boolean;
    label: string | null;
    title: string | null;
    url: string | null;
  }>({
    hasUpdate: false,
    label: null,
    title: null,
    url: null,
  });

  useEffect(() => {
    let mounted = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    const loadBuild = () => {
      const retry = () => {
        if (!mounted) return;
        const delay = Math.min(30_000, 1000 * 2 ** attempt);
        attempt += 1;
        retryTimer = setTimeout(loadBuild, delay);
      };
      void checkHealth()
        .then((health) => {
          if (!mounted) return;
          if (health.status === 'error') {
            retry();
            return;
          }
          setBuild({
            channel: resolveBuildChannel(health.buildChannel),
            commit: normalizeBuildCommit(health.buildCommit),
          });
        })
        .catch(retry);
    };
    loadBuild();
    return () => {
      mounted = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, []);

  // A main build compares commits; every other channel compares release tags.
  useEffect(() => {
    if (!build) return;
    let mounted = true;
    if (build.channel === 'main' && build.commit) {
      const current = build.commit;
      void fetchLatestMainCommit(current).then((latest) => {
        if (!mounted || !latest || !isNewerMainCommit(current, latest.sha)) return;
        setUpdateInfo({
          hasUpdate: true,
          label: latest.sha,
          title: `New main build ${latest.sha} available`,
          url: mainCompareUrl(current, latest.sha),
        });
      });
    } else {
      void fetchLatestRelease().then((rel) => {
        if (!mounted || !rel || !isNewerVersion(APP_VERSION, rel.latest)) return;
        setUpdateInfo({
          hasUpdate: true,
          label: `v${rel.latest}`,
          title: `New version v${rel.latest} available`,
          url: rel.url,
        });
      });
    }
    return () => {
      mounted = false;
    };
  }, [build]);

  const currentPath = typeof window !== 'undefined' ? window.location.pathname : '';
  const monitorItems: NavItem[] = [
    {
      href: '/overview',
      label: 'Overview',
      icon: faChartPie,
      active: currentPath === '/' || currentPath === '/overview',
    },
    { href: '/tasks', label: 'Tasks', icon: faCheckToSlot, revealed: coordinatorEnabled },
    { href: '/alerts', label: 'Alerts', icon: faBell },
    { href: '/logs', label: 'Logs', icon: faList },
  ];

  const onSettings = currentPath.startsWith('/settings');
  const settingsSection = resolveSettingsSection();

  const sectionActive = (id: SettingsSectionId) => onSettings && settingsSection === id;
  const settingsItems: NavItem[] = [
    {
      href: '/settings/general',
      label: 'General',
      icon: faGear,
      active: sectionActive('general'),
    },
    {
      href: '/settings/notifications',
      label: 'Notifications',
      icon: faBullhorn,
      active: undefined,
    },
    {
      href: '/settings/advanced',
      label: 'Advanced',
      icon: faSliders,
      active: sectionActive('advanced'),
    },
  ];
  const coordinatorItems: NavItem[] = [
    {
      href: '/settings/coordinator',
      label: 'Coordinator',
      icon: faNetworkWired,
      active: sectionActive('coordinator'),
    },
    {
      href: '/settings/runners',
      label: 'Runners',
      icon: faServer,
      active: sectionActive('runners'),
    },
    {
      href: '/settings/repositories',
      label: 'Repositories',
      icon: faCodeBranch,
      active: sectionActive('repositories'),
    },
  ];

  const [timeFormat] = useTimeFormat();

  const [isWide, setIsWide] = useState(() =>
    typeof window === 'undefined' ? true : window.matchMedia('(min-width: 1280px)').matches
  );
  useEffect(() => {
    const query = window.matchMedia('(min-width: 1280px)');
    const sync = () => setIsWide(query.matches);
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  const { label: probeStatus, color: probeColor } = describeProbe(lastProbeSource);

  // The rail is forced below xl, so the footer keys off rendered width, not the preference.
  const railActive = isCollapsed || !isWide;
  const probeAtLabel = lastProbeAt
    ? formatTime(lastProbeAt, { includeSeconds: false, timeFormat })
    : null;
  const buildChannel = build?.channel ?? DEFAULT_BUILD_CHANNEL;
  const buildCommit = build?.commit ?? null;
  const versionLabel = formatBuildLabel(buildChannel, APP_VERSION, buildCommit);
  const footerVersionLabel =
    updateInfo.hasUpdate && buildChannel === 'main' ? 'main' : versionLabel;
  const versionHref =
    buildChannel === 'main' && buildCommit
      ? mainCommitUrl(buildCommit)
      : 'https://github.com/OtterBoops/agylity/releases';
  const railTitle = `${probeStatus} · ${probeAtLabel ? `last probe ${probeAtLabel}` : 'no probe yet'} · ${versionLabel}${
    updateInfo.title ? ` · ${updateInfo.title}` : ''
  }`;

  const renderNavSection = (
    title: string | null,
    items: NavItem[],
    collapsed = false,
    onLinkClick?: () => void,
    rootClass = 'flex flex-col pt-3 first:pt-0'
  ) => (
    <div class={rootClass}>
      <div class="relative flex h-5 items-center">
        {title ? (
          <>
            <span
              class={`text-xs font-bold tracking-widest text-pine-subtle uppercase transition-opacity duration-150 ${
                collapsed ? 'opacity-0' : 'opacity-100'
              }`}
            >
              {title}
            </span>
            <span
              class={`ml-2 h-px flex-1 bg-pine-highlight/30 transition-opacity duration-150 ${
                collapsed ? 'opacity-0' : 'opacity-100'
              }`}
            />
            <div
              class={`pointer-events-none absolute inset-x-0 h-px bg-pine-highlight/30 transition-opacity duration-150 ${
                collapsed ? 'opacity-100' : 'opacity-0'
              }`}
              title={title}
            />
          </>
        ) : (
          <div class="h-px w-full bg-pine-highlight/30" />
        )}
      </div>
      <div class="flex flex-col">
        {items.map((item) => {
          // Spacing rides the direct child of the list, so a collapsed wrapper leaves no gap.
          const link = (
            <Link
              key={item.href}
              href={item.href}
              onClick={onLinkClick}
              activeClassName={
                item.active === undefined ? 'bg-pine-iris/15 font-semibold !text-pine-iris' : ''
              }
              title={collapsed ? item.label : undefined}
              class={`group relative mt-0.5 flex cursor-pointer items-center gap-3 overflow-hidden rounded-xl px-3 py-2 text-left text-sm font-medium whitespace-nowrap transition-[width,background-color,color] duration-200 ease-out first:mt-0 ${
                collapsed ? 'w-14' : 'w-full'
              } ${
                item.active
                  ? 'bg-pine-iris/15 font-semibold text-pine-iris'
                  : 'text-pine-subtle hover:bg-pine-overlay/60 hover:text-pine-text'
              }`}
            >
              <div class="flex size-8 shrink-0 items-center justify-center rounded-lg border border-pine-highlight bg-pine-overlay/40 text-pine-subtle transition-colors group-hover:bg-pine-overlay group-hover:text-pine-text group-[.text-pine-iris]:border-pine-iris/30 group-[.text-pine-iris]:text-pine-iris">
                <Icon icon={item.icon} class="size-4" />
              </div>
              <span
                class={`shrink-0 whitespace-nowrap transition-opacity duration-150 group-[.text-pine-iris]:text-pine-iris ${
                  collapsed ? 'opacity-0' : 'opacity-100'
                }`}
              >
                {item.label}
              </span>
              {item.badge && (
                <span
                  class={`ml-auto rounded-sm border border-pine-highlight bg-pine-overlay px-1.5 py-0.5 text-xs font-semibold tracking-wider whitespace-nowrap text-pine-subtle uppercase transition-opacity duration-150 ${
                    collapsed ? 'opacity-0' : 'opacity-100'
                  }`}
                >
                  {item.badge}
                </span>
              )}
            </Link>
          );

          return item.revealed === undefined ? (
            link
          ) : (
            <NavCollapse key={item.href} revealed={item.revealed} animate={animateCoordinatorNav}>
              {link}
            </NavCollapse>
          );
        })}
      </div>
    </div>
  );

  return (
    <>
      <div class="sticky top-0 z-40 flex h-14 w-full items-center justify-between gap-2 border-b border-pine-highlight bg-pine-surface px-4 md:hidden">
        <div class="flex min-w-0 items-center gap-2.5">
          <button
            ref={mobileToggleRef}
            type="button"
            onClick={() => (mobileOpen ? closeMobileNav() : openMobileNav())}
            class="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-pine-highlight bg-pine-overlay/60 text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
            aria-label="Toggle navigation menu"
            aria-expanded={mobileOpen}
            aria-controls="mobile-nav"
          >
            <Icon icon={mobileOpen ? faXmark : faBars} class="size-4" />
          </button>
          <Link
            href="/overview"
            aria-label="Agylity home"
            class="flex size-10 shrink-0 items-center justify-center rounded-lg border border-pine-highlight bg-pine-overlay"
          >
            <svg viewBox="0 0 24 24" fill="none" class="size-5 text-pine-iris" aria-hidden="true">
              <path
                fill-rule="evenodd"
                clip-rule="evenodd"
                d="M10.882 1.441A1.25 1.25 0 0 1 13.118 1.441L22.118 19.441A1.25 1.25 0 0 1 21 21.25H17A1.25 1.25 0 0 1 15.882 20.559L13.727 16.25H10.273L8.118 20.559A1.25 1.25 0 0 1 7 21.25H3A1.25 1.25 0 0 1 1.882 19.441ZM11.598 9.899A0.45 0.45 0 0 1 12.402 9.899L13.652 12.399A0.45 0.45 0 0 1 13.25 13.05H10.75A0.45 0.45 0 0 1 10.348 12.399Z"
                fill="currentColor"
              />
            </svg>
          </Link>
          <h1 class="truncate text-base leading-none font-bold tracking-tight text-pine-text">
            {pageTitle ?? 'Agylity'}
          </h1>
          <ProbeDot color={probeColor} />
        </div>

        <div class="flex shrink-0 items-center gap-1.5">
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshCooldown > 0 || isRefreshing}
              class="inline-flex size-10 cursor-pointer items-center justify-center rounded-lg border border-pine-highlight bg-pine-overlay/60 text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50"
              title="Poll latest quota snapshots"
              aria-label="Poll latest quota snapshots"
            >
              <Icon icon={faRotate} class={`size-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>
      </div>

      <dialog
        id="mobile-nav"
        ref={mobileNavRef}
        aria-label="Navigation"
        onClose={() => {
          setMobileOpen(false);
          mobileToggleRef.current?.focus();
        }}
        class="fixed inset-y-0 right-auto left-0 m-0 h-dvh max-h-none w-72 max-w-[85vw] -translate-x-full overscroll-contain border-r border-pine-highlight bg-pine-surface p-0 text-pine-text opacity-0 transition-[translate,opacity,display,overlay] transition-discrete duration-200 ease-out backdrop:bg-black/0 backdrop:transition-[background-color,display,overlay] backdrop:transition-discrete backdrop:duration-200 open:translate-x-0 open:opacity-100 open:backdrop:bg-black/60 motion-reduce:transition-none motion-reduce:backdrop:transition-none md:hidden starting:open:-translate-x-full starting:open:opacity-0 starting:open:backdrop:bg-black/0"
        onClick={dialogBackdropClickHandler(mobileNavRef, closeMobileNav)}
      >
        <div class="flex size-full flex-col gap-4 overflow-y-auto overscroll-contain p-4">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-bold tracking-widest text-pine-subtle uppercase">
              Navigation
            </span>
            <button
              type="button"
              onClick={closeMobileNav}
              aria-label="Close navigation menu"
              class="flex size-11 cursor-pointer items-center justify-center rounded-lg text-pine-muted transition-colors hover:bg-pine-overlay hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
            >
              <Icon icon={faXmark} class="size-4" />
            </button>
          </div>
          <nav class="flex flex-col">
            {renderNavSection('Monitor', monitorItems, false, closeMobileNav)}
            {renderNavSection('Settings', settingsItems, false, closeMobileNav)}
            <NavCollapse revealed={coordinatorEnabled} animate={animateCoordinatorNav}>
              {renderNavSection(
                'Coordinator',
                coordinatorItems,
                false,
                closeMobileNav,
                'flex flex-col pt-3'
              )}
            </NavCollapse>
          </nav>

          {(onOpenCommandPalette || onOpenAuthModal) && (
            <div class="flex items-center gap-2 border-t border-pine-highlight pt-3">
              {onOpenCommandPalette && (
                <button
                  type="button"
                  onClick={() => {
                    closeMobileNav();
                    onOpenCommandPalette();
                  }}
                  class="flex min-h-10 flex-1 cursor-pointer items-center justify-center gap-2 rounded-lg border border-pine-highlight bg-pine-overlay/60 px-3 text-xs font-semibold text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
                >
                  <Icon icon={faSearch} class="size-3.5 text-pine-iris" />
                  <span>Search</span>
                </button>
              )}
              {onOpenAuthModal && (
                <button
                  type="button"
                  onClick={() => {
                    closeMobileNav();
                    onOpenAuthModal();
                  }}
                  class="flex min-h-10 flex-1 cursor-pointer items-center justify-center gap-2 rounded-lg border border-pine-highlight bg-pine-overlay/60 px-3 text-xs font-semibold text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
                >
                  <Icon icon={faKey} class="size-3.5 text-pine-iris" />
                  <span>Auth</span>
                </button>
              )}
            </div>
          )}

          <div class="mt-auto flex shrink-0 flex-col gap-2 rounded-xl border border-pine-highlight bg-pine-surface p-3 text-xs">
            <button
              type="button"
              onClick={() => setInspectorOpen(true)}
              aria-label="Connection telemetry"
              class="flex cursor-pointer items-center justify-between gap-2 text-left transition-colors hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
            >
              <span class="flex items-center gap-2">
                <ProbeDot color={probeColor} />
                <span class="font-medium text-pine-text">{probeStatus}</span>
              </span>
              {lastProbeAt && (
                <span class="shrink-0 font-mono text-xs text-pine-subtle" title={lastProbeAt}>
                  {formatTime(lastProbeAt, { includeSeconds: false, timeFormat })}
                </span>
              )}
            </button>

            {typeof remainingCredits === 'number' && (
              <div class="flex items-center justify-between border-t border-pine-highlight/60 pt-2 text-xs">
                <span class="flex items-center gap-1.5 text-pine-subtle">
                  <Icon icon={faCoins} class="size-3 text-pine-iris" />
                  <span>AI Credits</span>
                </span>
                <span class="font-mono font-semibold text-pine-iris">{remainingCredits}</span>
              </div>
            )}

            <div class="flex items-center justify-between border-t border-pine-highlight/60 pt-2 font-mono text-xs text-pine-muted">
              <a
                href={versionHref}
                target="_blank"
                rel="noopener noreferrer"
                class="hover:text-pine-text"
              >
                {footerVersionLabel}
              </a>
              {updateInfo.hasUpdate ? (
                <a
                  href={updateInfo.url || RELEASES_LATEST_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={updateInfo.title ?? undefined}
                  class="flex items-center gap-1 rounded-sm bg-pine-iris/20 px-1.5 py-0.5 text-xs font-semibold text-pine-iris hover:bg-pine-iris/30"
                >
                  <span>Update {updateInfo.label}</span>
                  <Icon icon={faArrowUpRightFromSquare} class="size-2.5" />
                </a>
              ) : (
                <span class="text-xs text-pine-muted/70">Up to date</span>
              )}
            </div>
          </div>
        </div>
      </dialog>

      <div
        class={`relative hidden motion-reduce:transition-none md:flex md:h-full md:shrink-0 md:transition-[width] md:duration-200 md:ease-out ${
          isCollapsed ? 'md:w-[84px]' : 'md:w-[84px] xl:w-60 2xl:w-64'
        }`}
      >
        <aside
          id="app-sidebar"
          class="flex size-full flex-col justify-between overflow-x-hidden overflow-y-auto border-r border-pine-highlight bg-pine-surface/95"
        >
          <div class="px-3.5 py-4 xl:w-60 2xl:w-64">
            <div class="mb-6 flex h-9 items-center px-2.5">
              <Link
                href="/overview"
                class="flex cursor-pointer items-center gap-2.5"
                title="Agylity Dashboard"
              >
                <div class="flex size-9 shrink-0 items-center justify-center rounded-lg border border-pine-highlight bg-pine-overlay">
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    class="size-5 text-pine-iris"
                    aria-hidden="true"
                  >
                    <path
                      fill-rule="evenodd"
                      clip-rule="evenodd"
                      d="M10.882 1.441A1.25 1.25 0 0 1 13.118 1.441L22.118 19.441A1.25 1.25 0 0 1 21 21.25H17A1.25 1.25 0 0 1 15.882 20.559L13.727 16.25H10.273L8.118 20.559A1.25 1.25 0 0 1 7 21.25H3A1.25 1.25 0 0 1 1.882 19.441ZM11.598 9.899A0.45 0.45 0 0 1 12.402 9.899L13.652 12.399A0.45 0.45 0 0 1 13.25 13.05H10.75A0.45 0.45 0 0 1 10.348 12.399Z"
                      fill="currentColor"
                    />
                  </svg>
                </div>
                <span
                  class={`text-xl leading-none font-bold tracking-tight whitespace-nowrap text-pine-text transition-opacity duration-150 ${
                    railActive ? 'opacity-0' : 'opacity-100'
                  }`}
                >
                  Agylity
                </span>
              </Link>
            </div>

            <nav class="flex flex-col">
              {renderNavSection('Monitor', monitorItems, railActive)}
              {renderNavSection('Settings', settingsItems, railActive)}
              <NavCollapse revealed={coordinatorEnabled} animate={animateCoordinatorNav}>
                {renderNavSection(
                  'Coordinator',
                  coordinatorItems,
                  railActive,
                  undefined,
                  'flex flex-col pt-3'
                )}
              </NavCollapse>
            </nav>
          </div>

          <div
            class={`flex flex-col p-2 xl:p-3 ${railActive ? 'items-center' : 'xl:w-60 2xl:w-64'}`}
          >
            <div
              class={`flex flex-col overflow-hidden rounded-xl border border-pine-highlight bg-pine-surface transition-[width,padding,border-color] duration-200 ease-out hover:border-pine-iris/60 ${
                railActive ? 'w-10 p-1' : 'w-full p-3'
              }`}
            >
              <button
                type="button"
                onClick={() => setInspectorOpen(true)}
                class={`flex w-full cursor-pointer items-center text-left text-xs focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden ${
                  railActive ? 'h-8 justify-center' : 'justify-between gap-2'
                }`}
                title={railActive ? railTitle : 'Click to view detailed system telemetry'}
                aria-label={
                  railActive
                    ? `Connection status: ${railTitle}. Activate to inspect telemetry.`
                    : undefined
                }
              >
                <span class="flex min-w-0 items-center gap-2">
                  <ProbeDot color={probeColor} />
                  {!railActive && (
                    <span class="truncate font-medium text-pine-text">{probeStatus}</span>
                  )}
                </span>
                {!railActive && lastProbeAt && (
                  <span class="shrink-0 font-mono text-xs text-pine-subtle" title={lastProbeAt}>
                    {formatTime(lastProbeAt, { includeSeconds: false, timeFormat })}
                  </span>
                )}
              </button>

              <div
                class={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
                  railActive ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100'
                }`}
                inert={railActive}
                aria-hidden={railActive}
              >
                <div class="flex flex-col gap-2 overflow-hidden">
                  {(typeof remainingCredits === 'number' || onOpenAuthModal) && (
                    <div class="mt-2 flex items-center gap-1.5 border-t border-pine-highlight/60 pt-2">
                      {typeof remainingCredits === 'number' && (
                        <div
                          class="inline-flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay/60 px-2.5 text-xs font-semibold text-pine-text"
                          title="Available Google AI Credits / Flex Tokens"
                        >
                          <Icon icon={faCoins} class="size-3 shrink-0 text-pine-iris" />
                          <span class="truncate font-mono text-pine-iris">{remainingCredits}</span>
                        </div>
                      )}
                      {onOpenAuthModal && (
                        <button
                          type="button"
                          onClick={onOpenAuthModal}
                          title="Configure Control-Plane Auth Token"
                          aria-label="Configure Control-Plane Auth Token"
                          class="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-pine-highlight bg-pine-overlay/60 text-pine-iris transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
                        >
                          <Icon icon={faKey} class="size-3.5" />
                        </button>
                      )}
                    </div>
                  )}

                  <div
                    class={`flex items-center justify-between gap-2 overflow-hidden border-t border-pine-highlight pt-2 font-mono text-xs whitespace-nowrap text-pine-subtle ${
                      typeof remainingCredits === 'number' || onOpenAuthModal ? '' : 'mt-2'
                    }`}
                  >
                    <a
                      href={versionHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      class="inline-flex min-w-0 items-center gap-1 truncate whitespace-nowrap transition-colors hover:text-pine-text"
                      title={
                        buildChannel === 'main' && buildCommit
                          ? `Commit ${buildCommit} on main`
                          : 'Agylity Releases on GitHub'
                      }
                    >
                      <span>{footerVersionLabel}</span>
                    </a>

                    {updateInfo.hasUpdate ? (
                      <a
                        href={updateInfo.url || RELEASES_LATEST_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="inline-flex shrink-0 items-center gap-1 rounded-sm bg-pine-iris/20 px-1.5 py-0.5 text-xs font-semibold whitespace-nowrap text-pine-iris transition-colors hover:bg-pine-iris/30"
                        title={updateInfo.title ?? undefined}
                      >
                        <span>Update {updateInfo.label}</span>
                        <Icon icon={faArrowUpRightFromSquare} class="size-2.5 shrink-0" />
                      </a>
                    ) : (
                      <span class="text-xs whitespace-nowrap text-pine-subtle">Up to date</span>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </aside>

        <button
          type="button"
          onClick={toggleCollapse}
          class="absolute top-1/2 right-0 z-20 hidden h-14 w-3.5 translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-pine-highlight bg-pine-surface text-pine-muted shadow-sm transition-colors hover:border-pine-iris hover:bg-pine-overlay hover:text-pine-iris focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden xl:flex"
          title={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-expanded={!isCollapsed}
          aria-controls="app-sidebar"
        >
          <Icon icon={isCollapsed ? faAngleRight : faAngleLeft} class="size-2.5" />
        </button>
      </div>

      <ConnectionInspectorModal
        isOpen={inspectorOpen}
        onClose={() => setInspectorOpen(false)}
        lastProbeSource={lastProbeSource}
        lastProbeAt={lastProbeAt}
        coordinatorEnabled={coordinatorEnabled}
        minHeadroomPercent={minHeadroomPercent}
      />
    </>
  );
};
