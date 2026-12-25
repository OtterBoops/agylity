import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type {
  AlertEvent,
  DeliveryChannelResult,
  NotificationDestination,
  SentryAlertState,
} from '../types';
import { clearAlertEvents, getAlertEvents } from '../api';
import { useTimeFormat } from '../utils/time';
import { configStore, useStore } from '../state';
import { pushErrorToast, pushToast } from '../state/toastStore';
import { formatCompactDateTime } from '../components/tasks/executionRow';
import {
  POOL_GROUP_LABELS,
  POOL_GROUP_SHORT_LABELS,
  type PoolGroup,
} from '../../../src/shared/models.ts';
import { TableHeadRow, TableRow, TableShell, TH } from '../components/TableShell';

interface AlertsViewProps {
  alerts: SentryAlertState | null;
}

const KIND_LABEL: Record<string, string> = {
  milestone: 'Milestone',
  early_reset: 'Early reset',
};

// Channels logged before instances existed carry a bare type name instead of `<type>:<id>`.
const LEGACY_CHANNEL_LABELS: Record<string, string> = {
  discord: 'Discord',
  webhook: 'Webhook',
  console: 'Console',
};

interface ChannelChipProps {
  name: string;
  result: DeliveryChannelResult | undefined;
}

// A muted type still logs the channel, so the muted chip must read as "nothing was sent".
const ChannelChip = ({ name, result }: ChannelChipProps) => {
  const suppressed = result?.suppressed === true;
  const failed = !suppressed && result?.success === false;
  const tone = suppressed
    ? 'border-pine-highlight bg-pine-overlay text-pine-subtle'
    : failed
      ? 'border-pine-love/40 bg-pine-love/10 text-pine-love'
      : 'border-pine-foam/40 bg-pine-foam/10 text-pine-foam';
  const status = suppressed ? 'suppressed' : failed ? 'failed' : null;

  return (
    <span
      class={`inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 font-mono text-xs whitespace-nowrap ${tone}`}
      title={failed ? result?.error : suppressed ? 'Muted by its notification type' : undefined}
    >
      <span class={suppressed ? 'line-through' : undefined}>{name}</span>
      {status && <span class="text-xs uppercase">{status}</span>}
    </span>
  );
};

const channelLabel = (key: string, destinations: readonly NotificationDestination[]): string => {
  const [type, id] = key.split(':');
  const destination = destinations.find((entry) => entry.type === type && entry.id === id);
  return destination?.label || destination?.type || LEGACY_CHANNEL_LABELS[key] || key;
};

// A pool id is the group id or `<group>:<slug>`, so only the prefix names the group.
const poolLabels = (poolId: string): { short: string; long: string } => {
  const group = poolId.split(':')[0] as PoolGroup;
  const short = POOL_GROUP_SHORT_LABELS[group];
  return short ? { short, long: POOL_GROUP_LABELS[group] } : { short: poolId, long: poolId };
};

export const AlertsView = ({ alerts }: AlertsViewProps) => {
  const [timeFormat] = useTimeFormat();
  const { config } = useStore(configStore);
  const destinations: readonly NotificationDestination[] = config.resolved?.destinations ?? [];
  const [events, setEvents] = useState<AlertEvent[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [kindFilter, setKindFilter] = useState<'all' | 'milestone' | 'early_reset'>('all');
  const [poolFilter, setPoolFilter] = useState<string>('');
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const requestIdRef = useRef(0);
  const hasLoadedOlderRef = useRef(false);

  const load = useCallback(
    async (before?: string) => {
      const reqId = ++requestIdRef.current;
      if (before) hasLoadedOlderRef.current = true;
      else hasLoadedOlderRef.current = false;
      setLoading(true);
      try {
        const page = await getAlertEvents({
          limit: 50,
          before,
          pool: poolFilter || undefined,
          kind: kindFilter === 'all' ? undefined : kindFilter,
        });
        if (reqId !== requestIdRef.current) return;
        setEvents((prev) => (before ? [...prev, ...page.events] : page.events));
        setNextBefore(page.nextBefore);
        setError(null);
      } catch (err: any) {
        if (reqId !== requestIdRef.current) return;
        console.error('[agylity] could not load alert history', err);
        setError(err?.message || 'Could not load alert history');
      } finally {
        if (reqId === requestIdRef.current) setLoading(false);
      }
    },
    [poolFilter, kindFilter]
  );

  // A delivered alert only shows up after a new probe, so the probe stamp is the refresh trigger.
  const lastProbeAt = alerts?.lastProbeAt ?? null;
  const prevProbeAtRef = useRef(lastProbeAt);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (lastProbeAt === prevProbeAtRef.current) return;
    prevProbeAtRef.current = lastProbeAt;
    // Do not wipe older pages while the user is paginating through delivery history.
    if (hasLoadedOlderRef.current) return;
    void load();
  }, [lastProbeAt, load]);

  const pools = alerts?.pools ? Object.entries(alerts.pools) : [];

  return (
    <div class="mx-auto flex w-full max-w-5xl flex-col gap-8 pb-8">
      <section>
        <h2 class="mb-1 text-lg font-semibold text-pine-text">Sentry state</h2>
        <p class="mb-4 text-sm text-pine-subtle">
          What is armed for the current reset cycle, per pool.
        </p>

        <TableShell>
          <table class="w-full min-w-[560px] table-fixed text-left">
            <colgroup>
              <col class="w-[28%]" />
              <col class="w-[18%]" />
              <col class="w-[32%]" />
              <col class="w-[22%]" />
            </colgroup>
            <thead>
              <TableHeadRow>
                <TH class="px-3.5">Pool</TH>
                <TH class="px-3.5">Remaining</TH>
                <TH class="px-3.5">Milestones fired</TH>
                <TH class="px-3.5">Last alert</TH>
              </TableHeadRow>
            </thead>
            <tbody>
              {pools.length === 0 ? (
                <tr>
                  <td colspan={4} class="px-3.5 py-4 text-center text-xs text-pine-subtle">
                    {error
                      ? 'Sentry state unavailable while backend is unreachable.'
                      : 'No sentry state yet: the first probe has not completed.'}
                  </td>
                </tr>
              ) : (
                pools.map(([poolId, pool]) => {
                  const label = poolLabels(poolId);
                  const milestonesText = (pool.firedMilestones ?? []).join(', ') || '-';
                  const lastAlertText = pool.lastAlertSentAt
                    ? formatCompactDateTime(pool.lastAlertSentAt, timeFormat)
                    : '-';
                  return (
                    <TableRow key={poolId}>
                      <td
                        class="truncate px-3.5 font-mono text-xs text-pine-iris"
                        title={label.long}
                      >
                        {label.short}
                      </td>
                      <td class="px-3.5 font-mono text-xs text-pine-text">
                        {Math.round((pool.remainingFraction ?? 0) * 100)}%
                      </td>
                      <td
                        class="truncate px-3.5 font-mono text-xs text-pine-gold"
                        title={milestonesText}
                      >
                        {milestonesText}
                      </td>
                      <td
                        class="truncate px-3.5 font-mono text-xs text-pine-subtle"
                        title={lastAlertText}
                      >
                        {lastAlertText}
                      </td>
                    </TableRow>
                  );
                })
              )}
            </tbody>
          </table>
        </TableShell>
      </section>

      <section>
        <h2 class="mb-1 text-lg font-semibold text-pine-text">Delivery history</h2>
        <p class="mb-4 text-sm text-pine-subtle">
          Every alert that reached the notifier, newest first.
        </p>

        <div class="mb-4 flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Filter alerts by kind"
            class="flex flex-wrap gap-1 rounded-lg border border-pine-highlight bg-pine-surface p-1"
          >
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'milestone', label: 'Milestone' },
                { id: 'early_reset', label: 'Early reset' },
              ] as const
            ).map((entry) => (
              <button
                key={entry.id}
                type="button"
                aria-pressed={kindFilter === entry.id}
                onClick={() => setKindFilter(entry.id)}
                class={`cursor-pointer rounded-md px-3 py-1 text-xs font-semibold whitespace-nowrap uppercase transition-colors ${
                  kindFilter === entry.id
                    ? 'bg-pine-iris text-pine-base'
                    : 'text-pine-subtle hover:bg-pine-overlay/60 hover:text-pine-text'
                }`}
              >
                {entry.label}
              </button>
            ))}
          </div>

          {pools.length > 1 && (
            <select
              id="alerts-pool-filter"
              name="poolFilter"
              aria-label="Filter alerts by pool"
              value={poolFilter}
              onChange={(event) => setPoolFilter((event.target as HTMLSelectElement).value)}
              class="h-9 cursor-pointer rounded-lg border border-pine-highlight bg-pine-surface px-3 text-xs text-pine-text outline-none focus:border-pine-iris"
            >
              <option value="">All pools</option>
              {pools.map(([poolId]) => (
                <option key={poolId} value={poolId}>
                  {poolLabels(poolId).short}
                </option>
              ))}
            </select>
          )}

          {events.length > 0 && (
            <button
              type="button"
              disabled={clearing}
              onClick={async () => {
                if (!confirmingClear) {
                  setConfirmingClear(true);
                  return;
                }
                setClearing(true);
                try {
                  const res = await clearAlertEvents();
                  setConfirmingClear(false);
                  setEvents([]);
                  setNextBefore(null);
                  pushToast({
                    tone: 'success',
                    title: `Cleared ${res.cleared} alert${res.cleared === 1 ? '' : 's'}.`,
                  });
                } catch (err: any) {
                  pushErrorToast(`Failed to clear alert history: ${err?.message || String(err)}`);
                } finally {
                  setClearing(false);
                }
              }}
              onBlur={() => setConfirmingClear(false)}
              class={`ml-auto min-h-9 cursor-pointer rounded-lg border px-3 text-xs font-semibold whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                confirmingClear
                  ? 'border-pine-love bg-pine-love text-pine-base'
                  : 'border-pine-love/40 bg-pine-love/10 text-pine-love hover:bg-pine-love/20'
              }`}
            >
              {clearing ? 'Clearing...' : confirmingClear ? 'Confirm clear?' : 'Clear history'}
            </button>
          )}
        </div>

        {error && (
          <div
            role="alert"
            class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-pine-love/40 bg-pine-love/10 px-3 py-2 text-xs text-pine-love"
          >
            <span>Could not load alert history: {error}</span>
            <button
              type="button"
              onClick={() => void load()}
              class="cursor-pointer rounded-md border border-pine-love/40 bg-pine-love/20 px-2.5 py-0.5 text-[11px] font-semibold text-pine-love hover:bg-pine-love hover:text-pine-base"
            >
              Retry
            </button>
          </div>
        )}

        {(!error || events.length > 0) && (
          <TableShell>
            <table class="w-full min-w-[620px] table-fixed text-left">
              <colgroup>
                <col class="w-[20%]" />
                <col class="w-[18%]" />
                <col class="w-[20%]" />
                <col class="w-[14%]" />
                <col class="w-[28%]" />
              </colgroup>
              <thead>
                <TableHeadRow>
                  <TH class="px-3.5">Fired</TH>
                  <TH class="px-3.5">Pool</TH>
                  <TH class="px-3.5">Kind</TH>
                  <TH class="px-3.5">Headroom</TH>
                  <TH class="px-3.5">Channel</TH>
                </TableHeadRow>
              </thead>
              <tbody>
                {events.length === 0 ? (
                  <tr>
                    <td colspan={5} class="px-3.5 py-4 text-center text-xs text-pine-subtle">
                      {loading ? 'Loading history...' : 'No alerts delivered yet.'}
                    </td>
                  </tr>
                ) : (
                  events.map((event) => {
                    const label = poolLabels(event.poolId);
                    return (
                      <TableRow key={event.id}>
                        <td class="truncate px-3.5 font-mono text-xs text-pine-subtle">
                          {formatCompactDateTime(event.firedAt, timeFormat)}
                        </td>
                        <td
                          class="truncate px-3.5 font-mono text-xs text-pine-iris"
                          title={label.long}
                        >
                          {label.short}
                        </td>
                        <td class="truncate px-3.5 text-xs text-pine-gold">
                          {KIND_LABEL[event.kind] ?? event.kind}
                          {event.kind === 'milestone' && event.milestoneHours !== null
                            ? ` ${event.milestoneHours}h`
                            : ''}
                        </td>
                        <td class="px-3.5 font-mono text-xs text-pine-text">
                          {event.headroomPercent === null
                            ? '-'
                            : `${Math.round(event.headroomPercent)}%`}
                        </td>
                        <td class="px-3.5 text-xs text-pine-subtle">
                          {Object.keys(event.channels).length === 0 ? (
                            <span class="text-pine-subtle">no channel configured</span>
                          ) : (
                            <div class="flex flex-wrap items-center gap-1">
                              {Object.entries(event.channels).map(([key, result]) => (
                                <ChannelChip
                                  key={key}
                                  name={channelLabel(key, destinations)}
                                  result={result}
                                />
                              ))}
                            </div>
                          )}
                        </td>
                      </TableRow>
                    );
                  })
                )}
              </tbody>
            </table>
          </TableShell>
        )}

        {nextBefore && (
          <button
            type="button"
            onClick={() => void load(nextBefore)}
            disabled={loading}
            class="mt-4 min-h-11 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-2 text-sm text-pine-text enabled:hover:bg-pine-highlight disabled:opacity-50"
          >
            {loading ? 'Loading...' : 'Load older alerts'}
          </button>
        )}
      </section>
    </div>
  );
};
