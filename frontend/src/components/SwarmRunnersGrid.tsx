import { faPause, faPlay, faTrash } from '@fortawesome/free-solid-svg-icons';
import { useEffect, useState } from 'preact/hooks';
import { checkHealth } from '../api';
import { pushErrorToast } from '../state/toastStore';
import type { SwarmRunnerRecord } from '../types';
import { Button } from './Button';
import { Card } from './Card';
import { ConfirmDialog } from './ConfirmDialog';
import { MissingCredentialsBadge } from './tasks/MissingCredentialsBadge';
import { runnerStatusBadgeClass } from '../utils/status';
import { formatTime, useTimeFormat } from '../utils/time';

interface SwarmRunnersGridProps {
  runners: SwarmRunnerRecord[];
  credentialsAvailable: boolean;
  onToggleEnabled: (runner: SwarmRunnerRecord) => Promise<void>;
  onRevoke: (runner: SwarmRunnerRecord) => Promise<void>;
}

export const SwarmRunnersGrid = ({
  runners,
  credentialsAvailable,
  onToggleEnabled,
  onRevoke,
}: SwarmRunnersGridProps) => {
  const [timeFormat] = useTimeFormat();
  // Compared against each runner's report: a different agy build accepts a different id set.
  const [coordinatorAgyVersion, setCoordinatorAgyVersion] = useState<string | null>(null);
  const [confirmRevokeRunner, setConfirmRevokeRunner] = useState<SwarmRunnerRecord | null>(null);
  const [mutatingId, setMutatingId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    checkHealth()
      .then((health) => {
        if (!cancelled) setCoordinatorAgyVersion(health.agyVersion ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const handleToggle = async (r: SwarmRunnerRecord) => {
    setMutatingId(r.runnerId);
    try {
      await onToggleEnabled(r);
    } catch (err: any) {
      pushErrorToast(
        'Could not update runner status',
        err?.message || 'Failed to update runner status'
      );
    } finally {
      setMutatingId(null);
    }
  };

  const handleRevoke = async (r: SwarmRunnerRecord) => {
    setMutatingId(r.runnerId);
    try {
      await onRevoke(r);
      setConfirmRevokeRunner(null);
    } catch (err: any) {
      pushErrorToast('Could not revoke runner', err?.message || 'Failed to revoke runner');
    } finally {
      setMutatingId(null);
    }
  };

  return runners.length === 0 ? (
    <Card class="p-4">
      <p class="text-xs text-pine-subtle">
        No runners registered yet. Enter a name and labels above to generate a registration token
        and connect a Docker or CLI runner.
      </p>
    </Card>
  ) : (
    <>
      <div class="flex flex-col gap-3">
        {runners.map((r) => {
          const isMutating = mutatingId === r.runnerId;
          // An idle runner with no coordinator token has nothing to work with; busy/offline states still matter.
          const missingCredentials = !credentialsAvailable && r.status === 'idle';

          return (
            <Card
              key={r.runnerId}
              class="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between"
            >
              <div class="flex min-w-0 flex-1 flex-col gap-2">
                <div class="flex min-w-0 flex-wrap items-center gap-2">
                  <span class="font-mono text-sm font-semibold wrap-break-word text-pine-text">
                    {r.name}
                  </span>
                  {r.runnerId && r.runnerId !== r.name && (
                    <span class="font-mono text-xs text-pine-subtle">{r.runnerId}</span>
                  )}

                  {missingCredentials ? (
                    <MissingCredentialsBadge />
                  ) : (
                    <span
                      class={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-semibold tracking-wide whitespace-nowrap uppercase ${runnerStatusBadgeClass(r.status)}`}
                    >
                      {r.status}
                    </span>
                  )}

                  {!r.enabled && (
                    <span class="inline-flex items-center rounded-md border border-pine-highlight bg-pine-overlay px-2 py-0.5 text-xs font-semibold tracking-wide whitespace-nowrap text-pine-subtle uppercase">
                      Paused
                    </span>
                  )}
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  {r.systemInfo?.platform && (
                    <span class="rounded-sm bg-pine-overlay/60 px-2 py-0.5 font-mono text-xs whitespace-nowrap text-pine-subtle">
                      {r.systemInfo.platform}/{r.systemInfo.arch || 'x64'}
                    </span>
                  )}

                  {r.systemInfo?.agyVersion && (
                    <span
                      class={`rounded-sm px-2 py-0.5 font-mono text-xs whitespace-nowrap ${
                        coordinatorAgyVersion && r.systemInfo.agyVersion !== coordinatorAgyVersion
                          ? 'bg-pine-gold/15 text-pine-gold'
                          : 'bg-pine-overlay/60 text-pine-subtle'
                      }`}
                      title={
                        coordinatorAgyVersion && r.systemInfo.agyVersion !== coordinatorAgyVersion
                          ? `This runner reports agy ${r.systemInfo.agyVersion}; the coordinator runs ${coordinatorAgyVersion}`
                          : 'agy build reported by this runner'
                      }
                    >
                      agy {r.systemInfo.agyVersion}
                    </span>
                  )}

                  {r.activeTaskId && (
                    <a
                      href={`/tasks?tab=executions&id=${encodeURIComponent(r.activeTaskId)}`}
                      class="rounded-sm border border-pine-gold/40 bg-pine-gold/20 px-2 py-0.5 font-mono text-xs whitespace-nowrap text-pine-gold hover:underline"
                    >
                      task:{r.activeTaskId.slice(-6)}
                    </a>
                  )}

                  {r.labels?.map((lbl) => (
                    <span
                      key={lbl}
                      class="rounded-sm bg-pine-iris/15 px-2 py-0.5 font-mono text-xs whitespace-nowrap text-pine-iris"
                    >
                      {lbl}
                    </span>
                  ))}
                </div>
              </div>

              <div class="flex flex-wrap items-center gap-3 lg:shrink-0">
                <span class="font-mono text-xs whitespace-nowrap text-pine-subtle">
                  Seen {formatTime(r.lastSeenAt, { includeSeconds: true, timeFormat })}
                </span>

                <div class="flex items-center gap-1.5">
                  <Button
                    tone="neutral"
                    variant="surface"
                    size="xs"
                    icon={r.enabled ? faPause : faPlay}
                    class="min-w-20"
                    disabled={isMutating}
                    onClick={() => handleToggle(r)}
                    title={r.enabled ? 'Pause runner' : 'Resume runner'}
                  >
                    {r.enabled ? 'Pause' : 'Resume'}
                  </Button>

                  <Button
                    tone="danger"
                    variant="soft"
                    size="xs"
                    icon={faTrash}
                    disabled={isMutating}
                    onClick={() => setConfirmRevokeRunner(r)}
                    title="Revoke runner credential and remove"
                  >
                    Revoke
                  </Button>
                </div>
              </div>
            </Card>
          );
        })}
      </div>

      <ConfirmDialog
        isOpen={confirmRevokeRunner !== null}
        title="Revoke runner?"
        description={
          confirmRevokeRunner ? (
            <>
              Revoke credentials and remove{' '}
              <span class="font-mono text-pine-text">{confirmRevokeRunner.name}</span>. Any active
              runner using this token will lose access immediately.
            </>
          ) : null
        }
        confirmLabel={
          confirmRevokeRunner && mutatingId === confirmRevokeRunner.runnerId
            ? 'Revoking...'
            : 'Revoke'
        }
        busy={confirmRevokeRunner !== null && mutatingId === confirmRevokeRunner.runnerId}
        onConfirm={() => {
          if (confirmRevokeRunner) void handleRevoke(confirmRevokeRunner);
        }}
        onCancel={() => setConfirmRevokeRunner(null)}
      />
    </>
  );
};
