import { useState, useEffect } from 'preact/hooks';
import { Link } from 'preact-router/match';
import { faAngleLeft, faAngleRight } from '@fortawesome/free-solid-svg-icons';
import { Icon } from './Icon';
import { ConnectionInspectorModal } from './ConnectionInspectorModal';
import { describeProbe } from '../utils/probe';
import { formatTime, useTimeFormat } from '../utils/time';
import { NavCollapse } from './sidebar/NavCollapse';
import { NavSection } from './sidebar/NavSection';
import { SidebarMobileDrawer } from './sidebar/SidebarMobileDrawer';
import { SidebarTelemetryCard } from './sidebar/SidebarTelemetryCard';
import { buildNavItems } from './sidebar/navItems';
import { useBuildHealth } from './sidebar/useBuildHealth';
import { useSidebarCollapse } from './sidebar/useSidebarCollapse';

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
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [animateCoordinatorNav, setAnimateCoordinatorNav] = useState(false);

  useEffect(() => {
    if (!coordinatorReady) return;
    setAnimateCoordinatorNav(true);
  }, [coordinatorReady]);

  const { isCollapsed, toggleCollapse, railActive } = useSidebarCollapse();
  const { version } = useBuildHealth();

  const currentPath = typeof window !== 'undefined' ? window.location.pathname : '';
  const { monitorItems, settingsItems, coordinatorItems } = buildNavItems(
    currentPath,
    coordinatorEnabled
  );

  const [timeFormat] = useTimeFormat();
  const { label: probeStatus, color: probeColor } = describeProbe(lastProbeSource);

  const probeAtLabel = lastProbeAt
    ? formatTime(lastProbeAt, { includeSeconds: false, timeFormat })
    : null;
  const railTitle = `${probeStatus} · ${probeAtLabel ? `last probe ${probeAtLabel}` : 'no probe yet'} · ${version.versionLabel}${
    version.updateInfo.title ? ` · ${version.updateInfo.title}` : ''
  }`;

  return (
    <>
      <SidebarMobileDrawer
        pageTitle={pageTitle}
        onRefresh={onRefresh}
        isRefreshing={isRefreshing}
        refreshCooldown={refreshCooldown}
        coordinatorEnabled={coordinatorEnabled}
        animateCoordinatorNav={animateCoordinatorNav}
        monitorItems={monitorItems}
        settingsItems={settingsItems}
        coordinatorItems={coordinatorItems}
        onOpenCommandPalette={onOpenCommandPalette}
        onOpenAuthModal={onOpenAuthModal}
        onOpenInspector={() => setInspectorOpen(true)}
        probeStatus={probeStatus}
        probeColor={probeColor}
        lastProbeAt={lastProbeAt}
        timeFormat={timeFormat}
        remainingCredits={remainingCredits}
        version={version}
      />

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
              <NavSection
                title="Monitor"
                items={monitorItems}
                collapsed={railActive}
                animate={animateCoordinatorNav}
              />
              <NavSection
                title="Settings"
                items={settingsItems}
                collapsed={railActive}
                animate={animateCoordinatorNav}
              />
              <NavCollapse revealed={coordinatorEnabled} animate={animateCoordinatorNav}>
                <NavSection
                  title="Coordinator"
                  items={coordinatorItems}
                  collapsed={railActive}
                  animate={animateCoordinatorNav}
                  rootClass="flex flex-col pt-3"
                />
              </NavCollapse>
            </nav>
          </div>

          <SidebarTelemetryCard
            railActive={railActive}
            railTitle={railTitle}
            probeStatus={probeStatus}
            probeColor={probeColor}
            lastProbeAt={lastProbeAt}
            timeFormat={timeFormat}
            remainingCredits={remainingCredits}
            onOpenAuthModal={onOpenAuthModal}
            onOpenInspector={() => setInspectorOpen(true)}
            version={version}
          />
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
