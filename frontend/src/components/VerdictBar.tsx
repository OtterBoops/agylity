import { useEffect, useMemo, useState } from 'preact/hooks';
import { faChevronDown } from '@fortawesome/free-solid-svg-icons';
import type {
  DispatchForecast,
  ForecastLiveDetails,
  ForecastTierGate,
  ForecastTierStatus,
  PoolGroup,
  QuotaSnapshot,
} from '../types';
import {
  clearAutonomyQuench,
  getBacklogPage,
  getDispatchForecast,
  getRoutines,
  getRunners,
  getTasks,
} from '../api';
import { pushToast } from '../state/toastStore';
import {
  FORECAST_CACHE_KEY,
  normalizeDispatchForecast,
  readForecastCache,
  writeUiCache,
} from '../state/quotaStore';
import { POOL_GROUP_SHORT_LABELS } from '../../../src/shared/models.ts';
import { toPercentFloor } from '../../../src/shared/percent.ts';
import { formatTime, useTimeFormat, type TimeFormat } from '../utils/time';
import { Card } from './Card';
import { Icon } from './Icon';
import { stripGhTitlePrefix } from './tasks/executionRow';

const FORECAST_POLL_MS = 15_000;

const TONE_DOT: Record<ForecastTierStatus, string> = {
  ready: 'bg-pine-foam',
  holding: 'bg-pine-gold',
  blocked: 'bg-pine-love',
  off: 'bg-pine-muted',
};

const GATE_VALUE_TONE: Record<ForecastTierStatus, string> = {
  ready: 'text-pine-foam',
  holding: 'text-pine-gold',
  blocked: 'text-pine-love',
  off: 'text-pine-muted',
};

const TIERS: Array<{ key: keyof DispatchForecast['gates']; label: string }> = [
  { key: 'manual', label: 'Manual' },
  { key: 'backlog', label: 'Backlog' },
  { key: 'routines', label: 'Routines' },
];

type DetailKey = 'manual' | 'backlog' | 'routines' | 'warnings';

const DETAIL_ID = 'verdict-detail';

const CHIP_BASE =
  'inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden';

const chipClass = (open: boolean, tone = 'text-pine-subtle') =>
  `${CHIP_BASE} ${open ? 'bg-pine-overlay text-pine-text' : `${tone} hover:bg-pine-overlay/60 hover:text-pine-text`}`;

const poolShortLabel = (poolGroup: PoolGroup | null | undefined): string =>
  poolGroup ? POOL_GROUP_SHORT_LABELS[poolGroup] : '';

const formatDuration = (ms: number, includeSeconds: boolean): string => {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return includeSeconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
};

const probeAge = (iso: string, nowMs: number): string => {
  const elapsed = nowMs - Date.parse(iso);
  if (!Number.isFinite(elapsed) || elapsed < 0) return 'unknown';
  const minutes = Math.floor(elapsed / 60_000);
  return minutes < 1 ? 'just now' : `${minutes}m ago`;
};

const parseRoutineOpensInMs = (detail: string): number | null => {
  const resetMatch = /Reset in ([\d.]+)h/i.exec(detail);
  if (!resetMatch) return null;
  const resetHours = Number(resetMatch[1]);
  if (!Number.isFinite(resetHours)) return null;
  const openAtMatch = /opens at <=([\d.]+)h/i.exec(detail);
  const openAtHours = openAtMatch ? Number(openAtMatch[1]) : 0;
  const waitHours = Math.max(0, resetHours - (Number.isFinite(openAtHours) ? openAtHours : 0));
  return waitHours * 3_600_000;
};

const parseRoutineWindowThreshold = (detail: string): string | null => {
  const match = /opens at <=([\d.]+h)/i.exec(detail);
  return match ? `${match[1]} before reset` : null;
};

const parseBurnWaitMsFromHeadline = (headline: string): number | null => {
  const match = /burn in (?:(\d+)h\s*)?(?:(\d+)m)?/i.exec(headline);
  if (!match || (!match[1] && !match[2])) return null;
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = match[2] ? Number(match[2]) : 0;
  return (hours * 60 + minutes) * 60_000;
};

const formatWallClockTarget = (
  iso: string,
  nowMs: number,
  timeFormat: TimeFormat
): string | null => {
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return null;
  const target = new Date(targetMs);
  const now = new Date(nowMs);
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  const clock = formatTime(target, { timeFormat });
  if (sameDay) return clock;
  const weekday = target.toLocaleDateString([], { weekday: 'short' });
  return `${weekday} ${clock}`;
};

const deriveFallbackSummary = (
  tier: keyof DispatchForecast['gates'],
  gate: ForecastTierGate,
  live: ForecastLiveDetails | null,
  waitingRoutineCount: number | null
): string => {
  if (gate.summary) return gate.summary;
  if (gate.status === 'off') {
    if (tier === 'backlog') return 'Empty';
    if (tier === 'routines') return /disabled/i.test(gate.reason) ? 'Off' : 'None';
    return 'Off';
  }
  if (/auth|re-auth/i.test(gate.reason)) return 'Auth';
  if (/0 runners/i.test(gate.reason)) return '0 runners';
  if (/quenched/i.test(gate.reason)) return 'Quenched';
  if (tier === 'manual') {
    if (gate.status === 'ready') return 'Ready';
    if (/floor/i.test(gate.reason)) return 'Low quota';
    return 'Blocked';
  }
  if (tier === 'backlog') {
    const count = live?.pendingBacklogCount;
    if (/concurrency limit/i.test(gate.reason)) {
      return count ? `${count} (cap)` : 'At cap';
    }
    if (gate.status === 'ready') return count ? `${count} queued` : 'Ready';
    return count ? `${count} held` : 'Holding';
  }
  if (tier === 'routines') {
    const ready = live?.readyRoutineCount ?? 0;
    if (gate.status === 'ready') return ready > 0 ? `${ready} ready` : 'Ready';
    if (/cycle/i.test(gate.reason)) return 'Cycle done';
    if (waitingRoutineCount && waitingRoutineCount > 0) return `${waitingRoutineCount} armed`;
    return gate.status === 'blocked' ? 'Blocked' : 'Waiting';
  }
  return gate.status;
};

const hydrateLegacyLive = async (
  forecast: DispatchForecast,
  quota: QuotaSnapshot[]
): Promise<{ live: ForecastLiveDetails; waitingRoutineCount: number }> => {
  const [executingRes, claimedRes, backlogRes, routinesRes, runnersRes] = await Promise.allSettled([
    getTasks({ status: 'executing', limit: 5 }),
    getTasks({ status: 'claimed', limit: 5 }),
    getBacklogPage({ scope: 'active', limit: 10 }),
    getRoutines(),
    getRunners(),
  ]);

  const executing = executingRes.status === 'fulfilled' ? executingRes.value.tasks : [];
  const claimed = claimedRes.status === 'fulfilled' ? claimedRes.value.tasks : [];
  const activeTasks = [...executing, ...claimed];

  const runners = runnersRes.status === 'fulfilled' ? runnersRes.value.runners : [];
  const runnerNames = new Map(runners.map((runner) => [runner.runnerId, runner.name]));
  const runnersOnline = runners.filter(
    (runner) => runner.enabled && runner.status !== 'offline'
  ).length;

  const backlogTasks = backlogRes.status === 'fulfilled' ? backlogRes.value.tasks : [];
  const pendingBacklog = backlogTasks.filter((item) => item.status === 'pending');

  const routines = routinesRes.status === 'fulfilled' ? routinesRes.value : [];
  const enabledRoutines = routines.filter((routine) => routine.enabled);
  const readyRoutines = enabledRoutines.filter((routine) => routine.eligibility?.state === 'ready');
  const waitingRoutines = enabledRoutines
    .filter((routine) => routine.eligibility?.state === 'waiting_window')
    .sort(
      (a, b) =>
        (parseRoutineOpensInMs(a.eligibility?.detail ?? '') ?? Number.POSITIVE_INFINITY) -
        (parseRoutineOpensInMs(b.eligibility?.detail ?? '') ?? Number.POSITIVE_INFINITY)
    );

  const firstRun = activeTasks[0];
  const activeRun = firstRun
    ? {
        id: firstRun.id,
        title: firstRun.title,
        poolGroup: firstRun.poolGroup,
        startedAt: firstRun.claimedAt ?? firstRun.createdAt,
        runnerName: firstRun.runnerId ? (runnerNames.get(firstRun.runnerId) ?? null) : null,
      }
    : null;

  let nextUp: ForecastLiveDetails['nextUp'] = null;
  if (readyRoutines[0]) {
    nextUp = {
      kind: 'routine',
      title: readyRoutines[0].title,
      poolGroup: forecast.pool,
      detail:
        runnersOnline === 0
          ? '0 runners online'
          : activeTasks.length > 0
            ? 'waits for runner slot'
            : 'dispatching next tick',
    };
  } else if (pendingBacklog[0]) {
    nextUp = {
      kind: 'backlog',
      title: pendingBacklog[0].title,
      poolGroup: forecast.pool,
      detail:
        runnersOnline === 0
          ? '0 runners online'
          : activeTasks.length > 0
            ? 'waits for runner slot'
            : 'queued',
    };
  } else if (waitingRoutines[0]) {
    const threshold = parseRoutineWindowThreshold(waitingRoutines[0].eligibility?.detail ?? '');
    nextUp = {
      kind: 'routine',
      title: waitingRoutines[0].title,
      poolGroup: forecast.pool,
      detail: threshold ?? 'at burn window',
    };
  }

  let window: ForecastLiveDetails['window'] = null;
  if (forecast.state === 'burning' && forecast.pool) {
    const matchPool = quota.find((entry) => entry.poolGroup === forecast.pool);
    if (matchPool?.resetTime && Number.isFinite(Date.parse(matchPool.resetTime))) {
      const endsAtMs = Date.parse(matchPool.resetTime);
      const startedAtMs = Math.min(Date.now(), endsAtMs - 6 * 3_600_000);
      window = {
        kind: 'burn_active',
        poolGroup: forecast.pool,
        startedAt: new Date(startedAtMs).toISOString(),
        endsAt: matchPool.resetTime,
        headroomPercent: toPercentFloor(Math.max(0, Math.min(1, matchPool.remainingFraction))),
      };
    }
  } else if (forecast.state === 'armed') {
    const routineWaitMs =
      pendingBacklog.length === 0 && waitingRoutines[0]
        ? parseRoutineOpensInMs(waitingRoutines[0].eligibility?.detail ?? '')
        : null;
    const waitMs = routineWaitMs ?? parseBurnWaitMsFromHeadline(forecast.headline);
    if (waitMs !== null) {
      const baseMs = Date.parse(forecast.evaluatedAt);
      const anchorMs = Number.isFinite(baseMs) ? baseMs : Date.now();
      window = {
        kind: 'burn_upcoming',
        poolGroup: forecast.pool,
        startedAt: new Date(anchorMs).toISOString(),
        endsAt: new Date(anchorMs + waitMs).toISOString(),
        headroomPercent: null,
      };
    }
  }

  return {
    live: {
      runnersOnline,
      activeCount: activeTasks.length,
      pendingBacklogCount: pendingBacklog.length,
      readyRoutineCount: readyRoutines.length,
      activeRun,
      nextUp,
      window,
    },
    waitingRoutineCount: waitingRoutines.length,
  };
};

interface VerdictBarProps {
  syncKey?: number | null;
  quota?: QuotaSnapshot[];
  coordinatorEnabled?: boolean;
  offlineError?: string | null;
  lastUpdated?: number | null;
  onRetry?: () => void;
}

export const VerdictBar = ({
  syncKey = null,
  quota = [],
  coordinatorEnabled = true,
  offlineError = null,
  lastUpdated = null,
  onRetry,
}: VerdictBarProps) => {
  const [timeFormat] = useTimeFormat();
  const [forecast, setForecast] = useState<DispatchForecast | null>(() => readForecastCache());
  const [legacyLive, setLegacyLive] = useState<ForecastLiveDetails | null>(null);
  const [legacyWaitingRoutines, setLegacyWaitingRoutines] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [openDetail, setOpenDetail] = useState<DetailKey | null>(null);
  const [resuming, setResuming] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      getDispatchForecast()
        .then((next) => {
          if (cancelled) return;
          const safe = normalizeDispatchForecast(next);
          if (!safe) {
            setFailed(true);
            return;
          }
          setForecast(safe);
          writeUiCache(FORECAST_CACHE_KEY, safe);
          setFailed(false);
          if (safe.live) {
            setLegacyLive(null);
            setLegacyWaitingRoutines(null);
          } else if (coordinatorEnabled) {
            void hydrateLegacyLive(safe, quota).then((hydrated) => {
              if (!cancelled) {
                setLegacyLive(hydrated.live);
                setLegacyWaitingRoutines(hydrated.waitingRoutineCount);
              }
            });
          }
        })
        .catch(() => {
          if (!cancelled) setFailed(true);
        });
    };
    load();
    const timer = setInterval(() => {
      if (!document.hidden) load();
    }, FORECAST_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [syncKey, coordinatorEnabled, reloadTick]);

  const handleResumeAutonomy = async () => {
    if (resuming) return;
    setResuming(true);
    try {
      await clearAutonomyQuench();
      pushToast({ tone: 'success', title: 'Autonomy resumed' });
      setReloadTick((tick) => tick + 1);
    } catch (err) {
      pushToast({
        tone: 'error',
        title: 'Failed to resume autonomy',
        message: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setResuming(false);
    }
  };

  const live = forecast?.live ?? legacyLive;
  const needsSecondTick = Boolean(
    live?.activeRun || live?.window?.kind === 'burn_active' || live?.window?.kind === 'quench'
  );

  useEffect(() => {
    const intervalMs = needsSecondTick ? 1_000 : 30_000;
    const timer = setInterval(() => {
      if (!document.hidden) setNowMs(Date.now());
    }, intervalMs);
    return () => clearInterval(timer);
  }, [needsSecondTick]);

  const offline = Boolean(offlineError);
  const stale = !offline && failed && forecast !== null;
  const tone: ForecastTierStatus = offline ? 'blocked' : stale ? 'off' : (forecast?.tone ?? 'off');
  const warnings = forecast?.warnings ?? [];
  const authRequired = warnings.some((warning) => /auth|re-auth/i.test(warning));
  const noRunners =
    warnings.includes('0 runners online') || (live?.runnersOnline === 0 && coordinatorEnabled);
  const pulseDot =
    !offline && !stale && (forecast?.state === 'running' || forecast?.state === 'burning');

  const headline = useMemo(() => {
    if (offline) {
      if (quota.length > 0) {
        const saved = lastUpdated ? ` from ${formatTime(lastUpdated, { timeFormat })}` : '';
        return `Backend offline · cached snapshot${saved}`;
      }
      return offlineError ? `Backend offline · ${offlineError}` : 'Backend offline';
    }
    if (!forecast) {
      return failed ? 'Swarm forecast unavailable' : 'Checking swarm forecast...';
    }
    if (stale) {
      return `Stale forecast from ${probeAge(forecast.evaluatedAt, nowMs)} · poll failing`;
    }
    if (forecast.state === 'running' && live?.activeRun) {
      const startedMs = Date.parse(live.activeRun.startedAt);
      const elapsed = Number.isFinite(startedMs)
        ? formatDuration(Math.max(0, nowMs - startedMs), true)
        : null;
      const where = live.activeRun.runnerName || poolShortLabel(live.activeRun.poolGroup);
      const meta = [elapsed, where].filter(Boolean).join(' · ');
      const extra = live.activeCount > 1 ? ` +${live.activeCount - 1}` : '';
      const runTitle =
        stripGhTitlePrefix(live.activeRun.title.trim()).trim() ||
        (live.activeRun.id ? `Task #${live.activeRun.id}` : 'Active task');
      return `Running "${runTitle}"${meta ? ` (${meta})` : ''}${extra}`;
    }
    if (forecast.state === 'burning' && live?.window?.kind === 'burn_active') {
      const endsMs = Date.parse(live.window.endsAt);
      const left = Number.isFinite(endsMs)
        ? formatDuration(Math.max(0, endsMs - nowMs), false)
        : null;
      const pool = poolShortLabel(live.window.poolGroup ?? forecast.pool);
      const headroom =
        typeof live.window.headroomPercent === 'number'
          ? ` (${live.window.headroomPercent}% unspent)`
          : '';
      return `Burn window open${pool ? ` · ${pool}` : ''}${left ? ` · ${left} left` : ''}${headroom}`;
    }
    if (forecast.state === 'quenched' && live?.window?.kind === 'quench') {
      const endsMs = Date.parse(live.window.endsAt);
      const left = Number.isFinite(endsMs)
        ? formatDuration(Math.max(0, endsMs - nowMs), false)
        : null;
      return `Autonomy quenched${left ? ` · ${left} left` : ''}`;
    }
    if (forecast.state === 'armed' && live?.window?.kind === 'burn_upcoming') {
      const endsMs = Date.parse(live.window.endsAt);
      const wait = Number.isFinite(endsMs)
        ? formatDuration(Math.max(0, endsMs - nowMs), false)
        : null;
      const pool = poolShortLabel(live.window.poolGroup ?? forecast.pool);
      const verb =
        live.pendingBacklogCount === 0 && live.nextUp?.kind === 'routine' ? 'opens' : 'burn';
      return `Armed${pool ? ` · ${pool}` : ''}${wait ? ` ${verb} in ${wait}` : ''}`;
    }
    return forecast.headline;
  }, [
    offline,
    offlineError,
    quota.length,
    lastUpdated,
    timeFormat,
    forecast,
    failed,
    stale,
    live,
    nowMs,
  ]);

  const primaryAction = useMemo(() => {
    if (offline || !forecast || stale) return null;
    if (authRequired) {
      return { href: '/logs', label: 'Fix auth', tone: 'text-pine-love hover:text-pine-love/80' };
    }
    if (noRunners) {
      return {
        href: '/settings/runners',
        label: 'Runners',
        tone: 'text-pine-gold hover:text-pine-gold/80',
      };
    }
    if (live?.activeRun?.id) {
      return {
        href: `/tasks?tab=executions&id=${encodeURIComponent(live.activeRun.id)}`,
        label: 'Open run',
        tone: 'text-pine-iris hover:text-pine-foam',
      };
    }
    if (live && live.pendingBacklogCount > 0) {
      return {
        href: '/tasks',
        label: `Queue (${live.pendingBacklogCount})`,
        tone: 'text-pine-iris hover:text-pine-foam',
      };
    }
    return null;
  }, [offline, forecast, stale, authRequired, noRunners, live]);

  const windowTargetLabel = useMemo(() => {
    if (offline || !forecast || stale || primaryAction || !live?.window) return null;
    const formatted = formatWallClockTarget(live.window.endsAt, nowMs, timeFormat);
    if (!formatted) return null;
    if (live.window.kind === 'burn_upcoming') return `Opens ${formatted}`;
    if (live.window.kind === 'burn_active') return `Resets ${formatted}`;
    return `Ends ${formatted}`;
  }, [offline, forecast, stale, primaryAction, live?.window, nowMs, timeFormat]);

  const progressBar = useMemo(() => {
    const win = live?.window;
    if (!win || (win.kind !== 'burn_active' && win.kind !== 'quench')) return null;
    const startMs = Date.parse(win.startedAt);
    const endMs = Date.parse(win.endsAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
    const ratio = Math.max(0, Math.min(1, (nowMs - startMs) / (endMs - startMs)));
    const pct = win.kind === 'quench' ? (1 - ratio) * 100 : ratio * 100;
    return {
      pct: Math.max(2, Math.min(100, pct)),
      color: win.kind === 'burn_active' ? 'bg-pine-foam' : 'bg-pine-gold',
    };
  }, [live?.window, nowMs]);

  const secondaryLeft = useMemo(() => {
    if (offline) {
      return (
        <span class="min-w-0 truncate text-pine-subtle" title={offlineError ?? undefined}>
          {quota.length > 0
            ? 'Percentages are not live · retrying automatically'
            : 'Retrying automatically'}
        </span>
      );
    }
    if (!forecast || stale) return null;
    if (live?.nextUp) {
      const pool = poolShortLabel(live.nextUp.poolGroup);
      const context = [pool, live.nextUp.detail].filter(Boolean).join(' · ');
      return (
        <span class="min-w-0 truncate">
          <span class="text-pine-muted">Next:</span>{' '}
          <span class="text-pine-text">{live.nextUp.title}</span>
          {context && <span class="text-pine-subtle"> · {context}</span>}
        </span>
      );
    }
    const extraWarning = warnings.find(
      (warning) => warning !== '0 runners online' && !/auth|re-auth/i.test(warning)
    );
    if (extraWarning) {
      const open = openDetail === 'warnings';
      return (
        <button
          type="button"
          onClick={() => setOpenDetail((prev) => (prev === 'warnings' ? null : 'warnings'))}
          aria-expanded={open}
          aria-controls={open ? DETAIL_ID : undefined}
          class={`${chipClass(open, 'text-pine-gold')} max-w-full min-w-0`}
          title={warnings.length > 1 ? warnings.join(' · ') : extraWarning}
        >
          <span class="min-w-0 truncate">
            {extraWarning}
            {warnings.length > 1 ? ` (+${warnings.length - 1})` : ''}
          </span>
          <Icon
            icon={faChevronDown}
            class={`size-2 shrink-0 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`}
          />
        </button>
      );
    }
    if (live && live.runnersOnline > 0) {
      return (
        <span class="text-pine-muted">
          {live.runnersOnline} {live.runnersOnline === 1 ? 'runner' : 'runners'}{' '}
          {live.activeCount > 0 ? `(${live.activeCount} busy)` : 'idle'} · no queued work
        </span>
      );
    }
    return null;
  }, [offline, offlineError, quota.length, forecast, stale, live, warnings, openDetail]);

  const toggleDetail = (key: DetailKey) => setOpenDetail((prev) => (prev === key ? null : key));

  const activeTier = TIERS.find((tier) => tier.key === openDetail);
  const detail =
    openDetail === 'warnings' && warnings.length > 0
      ? { kind: 'warnings' as const }
      : activeTier && forecast
        ? {
            kind: 'text' as const,
            label: activeTier.label,
            text: forecast.gates[activeTier.key].reason,
          }
        : null;

  return (
    <Card
      class={`relative flex w-full flex-col gap-1 overflow-hidden px-4 py-2 text-xs ${
        offline ? 'border-pine-love/40 bg-pine-love/10' : ''
      }`}
    >
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <span
            class={`size-2 shrink-0 rounded-full ${TONE_DOT[tone]} ${pulseDot ? 'animate-pulse motion-reduce:animate-none' : ''}`}
            aria-hidden="true"
          />
          <span
            class={`min-w-0 flex-1 font-medium wrap-break-word ${
              offline ? 'text-pine-love' : 'text-pine-text'
            }`}
            title={offline ? (offlineError ?? undefined) : undefined}
          >
            {headline}
          </span>
        </div>

        <div class="flex shrink-0 items-center gap-2.5">
          {!offline && forecast?.overageAllowed && (
            <a
              href="/settings/general"
              title="Usage past 0% may draw paid credits"
              class="rounded-sm bg-pine-gold/15 px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-pine-gold transition-colors hover:bg-pine-gold/25"
            >
              Overage ON
            </a>
          )}
          {offline ? (
            onRetry && (
              <button
                type="button"
                onClick={onRetry}
                class="cursor-pointer rounded-md border border-pine-love/40 bg-pine-love/20 px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap text-pine-love transition-colors hover:bg-pine-love hover:text-pine-base focus-visible:ring-2 focus-visible:ring-pine-love focus-visible:outline-hidden"
              >
                Retry
              </button>
            )
          ) : (
            <>
              {!stale && forecast?.state === 'quenched' && (
                <button
                  type="button"
                  disabled={resuming}
                  onClick={() => void handleResumeAutonomy()}
                  class="cursor-pointer rounded-md border border-pine-gold/40 bg-pine-gold/15 px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap text-pine-gold transition-colors hover:bg-pine-gold hover:text-pine-base focus-visible:ring-2 focus-visible:ring-pine-gold focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {resuming ? 'Resuming...' : 'Resume now'}
                </button>
              )}
              {primaryAction ? (
                <a
                  href={primaryAction.href}
                  class={`inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap transition-colors ${primaryAction.tone}`}
                >
                  {primaryAction.label} -&gt;
                </a>
              ) : (
                windowTargetLabel && (
                  <span class="font-mono text-[11px] whitespace-nowrap text-pine-subtle">
                    {windowTargetLabel}
                  </span>
                )
              )}
            </>
          )}
        </div>
      </div>

      {forecast && (
        <div
          class={`flex flex-col gap-1 text-[11px] text-pine-subtle md:flex-row md:items-center md:justify-between md:gap-3 ${
            offline ? 'opacity-80' : ''
          }`}
        >
          <div class="flex min-w-0 flex-1 items-center gap-2">{secondaryLeft}</div>
          <div class="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-0.5">
            {TIERS.map(({ key, label }) => {
              const gate = forecast.gates[key];
              const summary = deriveFallbackSummary(key, gate, live, legacyWaitingRoutines);
              const open = openDetail === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => toggleDetail(key)}
                  aria-expanded={open}
                  aria-controls={open ? DETAIL_ID : undefined}
                  title={`${label}: ${gate.reason}`}
                  class={chipClass(open)}
                >
                  <span
                    class={`size-1.5 shrink-0 rounded-full ${TONE_DOT[gate.status]}`}
                    aria-hidden="true"
                  />
                  <span>{label}</span>
                  <span class={`font-medium ${GATE_VALUE_TONE[gate.status]}`}>{summary}</span>
                  <Icon
                    icon={faChevronDown}
                    class={`size-2 shrink-0 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`}
                  />
                </button>
              );
            })}
          </div>
        </div>
      )}

      {forecast && detail && (
        <div
          id={DETAIL_ID}
          role="status"
          class="border-t border-pine-highlight/60 pt-1.5 text-[11px] text-pine-subtle"
        >
          {detail.kind === 'warnings' ? (
            <div class="flex flex-col gap-1">
              <span class="font-medium text-pine-text">
                {warnings.length} {warnings.length === 1 ? 'warning' : 'warnings'}
              </span>
              <ul class="flex list-disc flex-col gap-0.5 pl-4">
                {warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p class="flex flex-wrap gap-x-2 gap-y-0.5">
              <span class="font-medium text-pine-text">{detail.label}</span>
              <span>{detail.text}</span>
            </p>
          )}
        </div>
      )}

      {progressBar && (
        <div
          class="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-pine-highlight/40"
          aria-hidden="true"
        >
          <div
            class={`h-full transition-[width] duration-1000 ${progressBar.color}`}
            style={{ width: `${progressBar.pct}%` }}
          />
        </div>
      )}
    </Card>
  );
};
