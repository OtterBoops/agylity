import { faArrowUpRightFromSquare, faCoins, faKey } from '@fortawesome/free-solid-svg-icons';
import { Card } from '../Card';
import { Icon } from '../Icon';
import { formatTime, type TimeFormat } from '../../utils/time';
import { ProbeDot } from './ProbeDot';
import { RELEASES_LATEST_URL } from './navItems';
import type { SidebarVersionInfo } from './useBuildHealth';

interface SidebarTelemetryCardProps {
  railActive: boolean;
  railTitle?: string;
  containerClass?: string;
  probeStatus: string;
  probeColor: string;
  lastProbeAt?: string;
  timeFormat: TimeFormat;
  remainingCredits: number | null;
  onOpenAuthModal?: () => void;
  onOpenInspector: () => void;
  version: SidebarVersionInfo;
}

export const SidebarTelemetryCard = ({
  railActive,
  railTitle = '',
  containerClass,
  probeStatus,
  probeColor,
  lastProbeAt,
  timeFormat,
  remainingCredits,
  onOpenAuthModal,
  onOpenInspector,
  version,
}: SidebarTelemetryCardProps) => {
  const { buildChannel, buildCommit, footerVersionLabel, versionHref, updateInfo } = version;

  return (
    <div
      class={
        containerClass ??
        `flex flex-col p-2 xl:p-3 ${railActive ? 'items-center' : 'xl:w-60 2xl:w-64'}`
      }
    >
      <Card
        class={`flex flex-col overflow-hidden transition-[width,padding,border-color] duration-200 ease-out hover:border-pine-iris/60 ${
          railActive ? 'w-10 p-1' : 'w-full p-3'
        }`}
      >
        <button
          type="button"
          onClick={onOpenInspector}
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
            {!railActive && <span class="truncate font-medium text-pine-text">{probeStatus}</span>}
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
              ) : probeStatus !== 'Offline' ? (
                <span class="text-xs whitespace-nowrap text-pine-subtle">Up to date</span>
              ) : null}
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
};
