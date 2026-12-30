import { useEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type {
  AlertEvent,
  QuotaSnapshot,
  RoutineTaskRecord,
  SentryAlertState,
  SwarmRunnerRecord,
} from '../types';
import {
  getAlertEvents,
  getRoutines,
  getRunners,
  getSummary,
  getTasks,
  type SummaryMetrics,
} from '../api';
import { Card } from './Card';
import { MissingCredentialsBadge } from './tasks/MissingCredentialsBadge';
import { formatRelativeTime, formatTime, useTimeFormat } from '../utils/time';
import { readUiCache, RUNNERS_CACHE_KEY, writeUiCache } from '../state/quotaStore';
import { POOL_GROUP_SHORT_LABELS, type PoolGroup } from '../../../src/shared/models.ts';
import { toPercentFloor } from '../../../src/shared/percent.ts';

const KIND_LABEL: Record<string, string> = {
  milestone: 'Milestone',
  early_reset: 'Early reset',
};

const PROBE_SOURCE_LABEL: Record<string, string> = {
  connect_rpc: 'Connect RPC',
  acp: 'Antigravity ACP',
  cli: 'Antigravity CLI',
  unreachable: 'Unreachable',
  auth_required: 'Auth required',
};

const formatPoolIdLabel = (poolId: string, quota: QuotaSnapshot[]): string => {
  const matched = quota.find(
    (pool) => pool.poolId.toLowerCase() === poolId.toLowerCase() || pool.poolGroup === poolId
  );
  if (matched) return POOL_GROUP_SHORT_LABELS[matched.poolGroup];
  if (poolId in POOL_GROUP_SHORT_LABELS) {
    return POOL_GROUP_SHORT_LABELS[poolId as PoolGroup];
  }
  return poolId;
};

interface OverviewSummaryProps {
  quota: QuotaSnapshot[];
  alerts: SentryAlertState | null;
  minHeadroomPercent?: number;
  coordinatorEnabled?: boolean;
  offline?: boolean;
}

interface SummarySectionProps {
  title: string;
  href: string;
  actionLabel: string;
  children: ComponentChildren;
}

const SummarySection = ({ title, href, actionLabel, children }: SummarySectionProps) => (
  <Card class="flex flex-col">
    <div class="flex items-center justify-between gap-3 border-b border-pine-highlight/40 px-4 py-2.5">
      <h2 class="text-sm font-semibold text-pine-text">{title}</h2>
      <a
        href={href}
        class="inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap text-pine-iris transition-colors hover:text-pine-foam"
      >
        {actionLabel} -&gt;
      </a>
    </div>
    <div class="flex flex-1 flex-col gap-2 p-4 text-xs text-pine-subtle">{children}</div>
  </Card>
);

const ErrorLine = ({ children }: { children: ComponentChildren }) => (
  <p class="text-pine-love">{children}</p>
);

export const OverviewSummary = ({
  quota,
  alerts,
  minHeadroomPercent = 10,
  coordinatorEnabled = false,
  offline = false,
}: OverviewSummaryProps) => {
  const [timeFormat] = useTimeFormat();
  const [summary, setSummary] = useState<SummaryMetrics | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [failedTasks, setFailedTasks] = useState<number | null>(null);
  const [runners, setRunners] = useState<SwarmRunnerRecord[]>(
    () => readUiCache<SwarmRunnerRecord[]>(RUNNERS_CACHE_KEY) ?? []
  );
  const [credentialsAvailable, setCredentialsAvailable] = useState(true);
  const [runnersError, setRunnersError] = useState<string | null>(null);
  const [routines, setRoutines] = useState<RoutineTaskRecord[]>([]);
  const [routinesError, setRoutinesError] = useState<string | null>(null);
  const [latestEvent, setLatestEvent] = useState<AlertEvent | null>(null);
  const [eventsLoaded, setEventsLoaded] = useState(false);
  const [eventsError, setEventsError] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const loadAlertEvents = () => {
      getAlertEvents({ limit: 1 })
        .then((page) => {
          if (cancelled) return;
          setLatestEvent(page.events[0] ?? null);
          setEventsError(false);
          setEventsLoaded(true);
        })
        .catch(() => {
          if (cancelled) return;
          setEventsError(true);
          setEventsLoaded(true);
        });
    };

    const loadCoordinatorState = () => {
      getSummary()
        .then((next) => {
          if (cancelled) return;
          setSummary(next);
          setSummaryError(null);
        })
        .catch((err: any) => {
          if (!cancelled) setSummaryError(err?.message || 'task state poll failed');
        });

      getRunners()
        .then((next) => {
          if (cancelled) return;
          setRunners(next.runners);
          setCredentialsAvailable(next.credentialsAvailable);
          writeUiCache(RUNNERS_CACHE_KEY, next.runners);
          setRunnersError(null);
        })
        .catch((err: any) => {
          if (!cancelled) setRunnersError(err?.message || 'runner poll failed');
        });

      getRoutines()
        .then((next) => {
          if (cancelled) return;
          setRoutines(next);
          setRoutinesError(null);
        })
        .catch((err: any) => {
          if (!cancelled) setRoutinesError(err?.message || 'routine poll failed');
        });

      getTasks({ status: 'failed', limit: 1 })
        .then((page) => {
          if (!cancelled) setFailedTasks(page.total);
        })
        .catch(() => {});
    };

    const refresh = () => {
      if (document.hidden) return;
      loadAlertEvents();
      if (coordinatorEnabled) loadCoordinatorState();
    };

    refresh();
    const timer = setInterval(refresh, 10_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [coordinatorEnabled]);

  const onlineRunners = runners.filter((runner) => runner.enabled && runner.status !== 'offline');
  const busyRunners = onlineRunners.filter((runner) => runner.status === 'busy');
  const offlineRunners = runners.filter((runner) => runner.enabled && runner.status === 'offline');
  const pausedRunners = runners.filter((runner) => !runner.enabled);
  const activeBusyRunner = busyRunners.find((runner) => runner.activeTaskId);
  const lastSeenAt = runners.reduce<string | null>((latest, runner) => {
    if (!runner.lastSeenAt) return latest;
    if (!latest) return runner.lastSeenAt;
    return Date.parse(runner.lastSeenAt) > Date.parse(latest) ? runner.lastSeenAt : latest;
  }, null);

  const belowFloor = quota.some((pool) => {
    const fractions: number[] = [];
    const addBucket = (bucket: typeof pool.weekly): void => {
      if (!bucket || bucket.disabled === true) return;
      if (
        typeof bucket.remainingFraction === 'number' &&
        Number.isFinite(bucket.remainingFraction)
      ) {
        fractions.push(bucket.remainingFraction);
      }
    };
    if (typeof pool.remainingFraction === 'number' && Number.isFinite(pool.remainingFraction)) {
      fractions.push(pool.remainingFraction);
    }
    addBucket(pool.weekly);
    addBucket(pool.shortTerm);
    for (const bucket of pool.buckets ?? []) addBucket(bucket);
    if (fractions.length === 0) return false;
    const floorPercent = toPercentFloor(Math.max(0, Math.min(1, Math.min(...fractions))));
    return floorPercent < minHeadroomPercent;
  });
  const firedMilestones = Object.entries(alerts?.pools ?? {}).flatMap(([poolId, pool]) =>
    pool.firedMilestones.map((milestone) => `${poolId} ${milestone}`)
  );

  const enabledRoutines = routines.filter((routine) => routine.enabled);
  const waitingRoutines = enabledRoutines.filter(
    (routine) => routine.eligibility?.state === 'waiting_window'
  );
  const readyRoutines = enabledRoutines.filter((routine) => routine.eligibility?.state === 'ready');
  const runningRoutines = enabledRoutines.filter(
    (routine) => routine.eligibility?.state === 'running'
  );
  const completedRoutines = enabledRoutines.filter(
    (routine) => routine.eligibility?.state === 'cycle_complete'
  );
  const failedRoutines = enabledRoutines.filter(
    (routine) => routine.eligibility?.state === 'cycle_failed'
  );
  const blockedRoutines = enabledRoutines.filter((routine) =>
    ['pool_disabled', 'low_headroom', 'no_telemetry'].includes(routine.eligibility?.state ?? '')
  );
  const routineBreakdown = [
    readyRoutines.length > 0 ? `${readyRoutines.length} ready` : null,
    runningRoutines.length > 0 ? `${runningRoutines.length} running` : null,
    waitingRoutines.length > 0 ? `${waitingRoutines.length} waiting for burn` : null,
    completedRoutines.length > 0 ? `${completedRoutines.length} cycle done` : null,
    blockedRoutines.length > 0 ? `${blockedRoutines.length} blocked` : null,
  ].filter((part): part is string => part !== null);
  const queuedWithoutRunner =
    summary !== null && summary.tasksQueued > 0 && summary.runnersOnline === 0;

  return (
    <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
      <SummarySection title="Alerts & Sentry State" href="/alerts" actionLabel="View alerts">
        {quota.length === 0 ? (
          <p>No quota telemetry.</p>
        ) : (
          <>
            <p class="text-pine-text">
              Probe{' '}
              {alerts?.lastProbeSource
                ? (PROBE_SOURCE_LABEL[alerts.lastProbeSource] ?? alerts.lastProbeSource)
                : 'active'}
              {alerts?.lastProbeAt ? (
                <span class="font-mono text-pine-subtle">
                  {' '}
                  · {formatTime(alerts.lastProbeAt, { timeFormat })}
                </span>
              ) : null}
            </p>
            <p class={belowFloor ? 'text-pine-love' : 'text-pine-foam'}>
              {belowFloor
                ? `Below the ${minHeadroomPercent}% dispatch floor.`
                : `All pools above ${minHeadroomPercent}% dispatch floor.`}
            </p>
          </>
        )}
        {alerts?.authRequired && <ErrorLine>Probe authentication required.</ErrorLine>}
        {alerts?.earlyResetNotice && alerts.earlyResetNotice.pools.length > 0 && (
          <p class="text-pine-gold">Early-reset notice active.</p>
        )}
        {firedMilestones.length > 0 && (
          <p class="text-pine-gold">Milestones fired: {firedMilestones.join(', ')}.</p>
        )}
        {eventsError ? (
          <ErrorLine>Alert history unavailable.</ErrorLine>
        ) : latestEvent ? (
          <p>
            Last alert:{' '}
            <span class="text-pine-text">{KIND_LABEL[latestEvent.kind] ?? latestEvent.kind}</span>{' '}
            on <span class="text-pine-text">{formatPoolIdLabel(latestEvent.poolId, quota)}</span> ·{' '}
            {formatRelativeTime(latestEvent.firedAt)}
          </p>
        ) : eventsLoaded ? (
          <p>No alerts in current cycle.</p>
        ) : (
          <p>Loading alert history...</p>
        )}
      </SummarySection>

      <SummarySection title="Tasks & Backlog" href="/tasks" actionLabel="Open tasks">
        {!coordinatorEnabled ? (
          <p>{offline ? 'Backend offline.' : 'Coordinator is disabled.'}</p>
        ) : summaryError ? (
          <ErrorLine>Could not load task state: {summaryError}</ErrorLine>
        ) : !summary ? (
          <p>Loading task state...</p>
        ) : (
          <>
            <p class="text-pine-text">
              Active {summary.tasksActive} · Queued {summary.tasksQueued}
            </p>
            <p class="text-pine-text">
              Backlog {summary.backlogPending} pending
              {summary.backlogPaused > 0 ? ` · ${summary.backlogPaused} paused` : ''}
            </p>
            {failedTasks !== null && failedTasks > 0 && (
              <p>
                <a
                  href="/tasks?tab=executions&status=failed"
                  class="text-pine-love hover:underline"
                >
                  {failedTasks} failed run{failedTasks === 1 ? '' : 's'}
                </a>
              </p>
            )}
            {queuedWithoutRunner && <p class="text-pine-gold">Queued with no runner online.</p>}
            {failedTasks === 0 && !queuedWithoutRunner && (
              <p class="text-pine-foam">No failed or stuck runs.</p>
            )}
          </>
        )}
      </SummarySection>

      <SummarySection title="Runners" href="/settings/runners" actionLabel="Manage">
        {!coordinatorEnabled ? (
          <p>{offline ? 'Backend offline.' : 'Coordinator is disabled.'}</p>
        ) : runnersError ? (
          <ErrorLine>Could not load runners: {runnersError}</ErrorLine>
        ) : runners.length === 0 ? (
          <p>No runners registered.</p>
        ) : (
          <>
            <p class="text-pine-text">
              Online {onlineRunners.length} · Busy {busyRunners.length} · Offline{' '}
              {offlineRunners.length}
              {pausedRunners.length > 0 ? ` · Paused ${pausedRunners.length}` : ''}
            </p>
            {activeBusyRunner?.activeTaskId && (
              <p>
                Running{' '}
                <a
                  href={`/tasks?tab=executions&id=${encodeURIComponent(activeBusyRunner.activeTaskId)}`}
                  class="font-mono text-pine-iris hover:underline"
                >
                  {activeBusyRunner.activeTaskId.slice(-6)}
                </a>
                {busyRunners.length > 1 ? ` +${busyRunners.length - 1} more` : ''}
              </p>
            )}
            {!credentialsAvailable && (
              <p class="flex flex-wrap items-center gap-2">
                <MissingCredentialsBadge />
                <span>GitHub credentials missing.</span>
              </p>
            )}
            {lastSeenAt && (
              <p class="font-mono">Last seen {formatTime(lastSeenAt, { timeFormat })}</p>
            )}
          </>
        )}
      </SummarySection>

      <SummarySection title="Routines" href="/tasks?tab=schedules" actionLabel="Schedules">
        {!coordinatorEnabled ? (
          <p>{offline ? 'Backend offline.' : 'Coordinator is disabled.'}</p>
        ) : summary && !summary.routinesEnabled ? (
          <p>Routines are disabled in settings.</p>
        ) : routinesError ? (
          <ErrorLine>Could not load routines: {routinesError}</ErrorLine>
        ) : routines.length === 0 ? (
          <p>No routines configured.</p>
        ) : (
          <>
            <p class="text-pine-text">
              Enabled {enabledRoutines.length} of {routines.length}
              {routines.length > enabledRoutines.length
                ? ` · Paused ${routines.length - enabledRoutines.length}`
                : ''}
            </p>
            {readyRoutines.length > 0 ? (
              <p class="text-pine-foam">{routineBreakdown.join(' · ')}</p>
            ) : routineBreakdown.length > 0 ? (
              <p class="wrap-break-word">{routineBreakdown.join(' · ')}</p>
            ) : (
              <p>No pre-reset window armed.</p>
            )}
            {failedRoutines.length > 0 && (
              <p class="wrap-break-word text-pine-love">
                Cycle failed: {failedRoutines[0]?.eligibility?.detail}
                {failedRoutines.length > 1 ? ` (+${failedRoutines.length - 1} more)` : ''}
              </p>
            )}
          </>
        )}
      </SummarySection>
    </div>
  );
};
