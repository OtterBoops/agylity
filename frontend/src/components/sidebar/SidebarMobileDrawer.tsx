import { faBars, faKey, faRotate, faSearch, faXmark } from '@fortawesome/free-solid-svg-icons';
import { Link } from 'preact-router/match';
import { Icon } from '../Icon';
import { dialogBackdropClickHandler } from '../../utils/dialog';
import type { TimeFormat } from '../../utils/time';
import { BrandMark } from './BrandMark';
import { ProbeDot } from './ProbeDot';
import { SidebarNav } from './SidebarNav';
import { SidebarTelemetryCard } from './SidebarTelemetryCard';
import type { NavItem } from './navItems';
import { useMobileDrawer } from './useMobileDrawer';
import type { SidebarVersionInfo } from './useBuildHealth';

interface SidebarMobileDrawerProps {
  pageTitle?: string;
  onRefresh?: () => void;
  isRefreshing: boolean;
  refreshCooldown: number;
  coordinatorEnabled: boolean;
  animateCoordinatorNav: boolean;
  monitorItems: NavItem[];
  settingsItems: NavItem[];
  coordinatorItems: NavItem[];
  onOpenCommandPalette?: () => void;
  onOpenAuthModal?: () => void;
  onOpenInspector: () => void;
  probeStatus: string;
  probeColor: string;
  lastProbeAt?: string;
  timeFormat: TimeFormat;
  remainingCredits: number | null;
  version: SidebarVersionInfo;
}

export const SidebarMobileDrawer = ({
  pageTitle,
  onRefresh,
  isRefreshing,
  refreshCooldown,
  coordinatorEnabled,
  animateCoordinatorNav,
  monitorItems,
  settingsItems,
  coordinatorItems,
  onOpenCommandPalette,
  onOpenAuthModal,
  onOpenInspector,
  probeStatus,
  probeColor,
  lastProbeAt,
  timeFormat,
  remainingCredits,
  version,
}: SidebarMobileDrawerProps) => {
  const {
    mobileOpen,
    mobileNavRef,
    mobileToggleRef,
    openMobileNav,
    closeMobileNav,
    onDialogClose,
  } = useMobileDrawer();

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
            <BrandMark />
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
        onClose={onDialogClose}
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
          <SidebarNav
            monitorItems={monitorItems}
            settingsItems={settingsItems}
            coordinatorItems={coordinatorItems}
            coordinatorEnabled={coordinatorEnabled}
            animateCoordinatorNav={animateCoordinatorNav}
            onLinkClick={closeMobileNav}
          />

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

          <SidebarTelemetryCard
            railActive={false}
            containerClass="mt-auto shrink-0"
            probeStatus={probeStatus}
            probeColor={probeColor}
            lastProbeAt={lastProbeAt}
            timeFormat={timeFormat}
            remainingCredits={remainingCredits}
            onOpenInspector={() => {
              closeMobileNav();
              onOpenInspector();
            }}
            version={version}
          />
        </div>
      </dialog>
    </>
  );
};
