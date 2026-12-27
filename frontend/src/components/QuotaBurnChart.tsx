import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  BurnSample,
  PoolGroup,
  QuotaHistoryReset,
  QuotaHistoryResponse,
  QuotaHistoryTask,
  QuotaSnapshot,
} from '../types';
import { getQuotaHistory } from '../api';
import { HISTORY_CACHE_KEY, readUiCache, writeUiCache } from '../state/quotaStore';
import { Card } from './Card';
import { toPercentFloor } from '../../../src/shared/percent.ts';
import { POOL_GROUP_SHORT_LABELS } from '../../../src/shared/models.ts';
import { resetTimeMs } from '../../../src/shared/resetTime.ts';
import { formatTime, useTimeFormat } from '../utils/time';

interface QuotaBurnChartProps {
  quota?: QuotaSnapshot[];
  syncKey?: number | null;
  minHeadroomPercent?: number;
  parentOffline?: boolean;
}

const WEEKLY_CYCLE_MS = 7 * 24 * 3_600_000;
const Y_TICKS = [100, 50, 0] as const;

const POOL_STYLE: Record<
  PoolGroup,
  {
    stroke: string;
    ring: string;
    bar: string;
    text: string;
    dot: string;
  }
> = {
  gemini: {
    stroke: 'stroke-pine-iris',
    ring: 'border-pine-iris bg-pine-base shadow-[0_0_8px_var(--accent-indigo)]',
    bar: 'bg-pine-iris',
    text: 'text-pine-iris',
    dot: 'bg-pine-iris',
  },
  claude: {
    stroke: 'stroke-pine-foam',
    ring: 'border-pine-foam bg-pine-base shadow-[0_0_8px_var(--accent-cyan)]',
    bar: 'bg-pine-foam',
    text: 'text-pine-foam',
    dot: 'bg-pine-foam',
  },
};

interface PlotPoint {
  ms: number;
  remaining: number;
  x: number;
  y: number;
  resetTime: string;
}

interface PoolSeries {
  poolId: string;
  poolGroup: PoolGroup;
  label: string;
  hasActiveCycle: boolean;
  resetMs: number | null;
  resetX: number | null;
  remainingPercent: number;
  currentRemainingRaw: number;
  nowX: number;
  nowY: number;
  segments: PlotPoint[][];
  rawSamples: BurnSample[];
  burnRatePctPerHr: number;
  hasActiveBurn: boolean;
  projectedEndRemaining: number | null;
  endY: number | null;
  zeroX: number | null;
  hitMs: number | null;
  hitX: number | null;
  hitY: number | null;
  hitsFloorEarly: boolean;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const formatShortDate = (ms: number): string => {
  const date = new Date(ms);
  const month = date.toLocaleString('en-US', { month: 'short' }).toUpperCase();
  return `${month} ${date.getDate()}`;
};

const formatTooltipTimestamp = (ms: number, timeFormat: '12h' | '24h'): string => {
  const date = new Date(ms);
  const dayLabel = date.toLocaleString('en-US', { month: 'short', day: 'numeric' });
  return `${dayLabel}, ${formatTime(ms, { timeFormat })}`;
};

const nearestSample = (samples: BurnSample[], targetMs: number): BurnSample | null => {
  let best: BurnSample | null = null;
  let bestDist = Infinity;
  for (const sample of samples) {
    const ms = Date.parse(sample.at);
    if (!Number.isFinite(ms)) continue;
    const dist = Math.abs(ms - targetMs);
    if (dist < bestDist) {
      bestDist = dist;
      best = sample;
    }
  }
  return best;
};

const buildCycleSegments = (
  samples: BurnSample[],
  resetsMs: number[],
  cycleStartMs: number,
  nowMs: number,
  toX: (ms: number) => number,
  toY: (remaining: number) => number
): PlotPoint[][] => {
  const segments: PlotPoint[][] = [];
  let current: PlotPoint[] = [];

  for (const sample of samples) {
    const ms = Date.parse(sample.at);
    if (!Number.isFinite(ms) || ms < cycleStartMs || ms > nowMs) continue;
    const remaining = clamp(sample.remainingFraction * 100, 0, 100);
    const point: PlotPoint = {
      ms,
      remaining,
      x: toX(ms),
      y: toY(remaining),
      resetTime: sample.resetTime,
    };

    const prev = current[current.length - 1];
    if (prev) {
      const cycleChanged = prev.resetTime !== point.resetTime;
      const crossedReset = resetsMs.some((resetMs) => resetMs > prev.ms && resetMs <= point.ms);
      const jumpedUp = point.remaining - prev.remaining >= 30;
      if (cycleChanged || crossedReset || jumpedUp) {
        if (current.length > 0) segments.push(current);
        current = [point];
        continue;
      }
    }
    current.push(point);
  }

  if (current.length > 0) segments.push(current);
  return segments;
};

/** Simplify sub-pixel micro-jitter and emit a clamped monotone cubic SVG path. */
const buildSmoothPath = (points: PlotPoint[]): string => {
  if (points.length < 2) return '';

  // Drop tiny 1-2% rolling-window jitters inside tight X spans while preserving real drops.
  const simplified: PlotPoint[] = [points[0]];
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = simplified[simplified.length - 1];
    const pt = points[i];
    const next = points[i + 1];
    const dx = pt.x - prev.x;
    const dyPrev = Math.abs(pt.y - prev.y);
    const dyNext = Math.abs(next.y - pt.y);
    if (dx < 0.45 && dyPrev < 1.8 && dyNext < 1.8) continue;
    if (dx < 0.15 && dyPrev < 0.5) continue;
    simplified.push(pt);
  }
  const lastPt = points[points.length - 1];
  if (simplified[simplified.length - 1] !== lastPt) simplified.push(lastPt);

  if (simplified.length === 2) {
    const a = simplified[0];
    const b = simplified[1];
    return `M${a.x.toFixed(2)},${a.y.toFixed(2)} L${b.x.toFixed(2)},${b.y.toFixed(2)}`;
  }

  // Fritsch-Carlson monotone cubic interpolation: smooth curves that never overshoot 0..100%.
  const n = simplified.length;
  const dx: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const d = Math.max(1e-4, simplified[i + 1].x - simplified[i].x);
    dx.push(d);
    slopes.push((simplified[i + 1].y - simplified[i].y) / d);
  }
  const tangents: number[] = new Array(n).fill(0);
  tangents[0] = slopes[0]!;
  tangents[n - 1] = slopes[n - 2]!;
  for (let i = 1; i < n - 1; i += 1) {
    const s0 = slopes[i - 1];
    const s1 = slopes[i];
    if (s0 * s1 <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (s0 + s1) / 2;
    }
  }
  for (let i = 0; i < n - 1; i += 1) {
    const m = slopes[i];
    if (Math.abs(m) < 1e-6) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i] / m;
      const b = tangents[i + 1] / m;
      const h = Math.hypot(a, b);
      if (h > 3) {
        const scale = 3 / h;
        tangents[i] = scale * a * m;
        tangents[i + 1] = scale * b * m;
      }
    }
  }

  let d = `M${simplified[0].x.toFixed(2)},${simplified[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = simplified[i];
    const p1 = simplified[i + 1];
    const step = dx[i];
    const cp1x = p0.x + step / 3;
    const cp1y = clamp(p0.y + (tangents[i] * step) / 3, 0, 100);
    const cp2x = p1.x - step / 3;
    const cp2y = clamp(p1.y - (tangents[i + 1] * step) / 3, 0, 100);
    d += ` C${cp1x.toFixed(2)},${cp1y.toFixed(2)} ${cp2x.toFixed(2)},${cp2y.toFixed(2)} ${p1.x.toFixed(2)},${p1.y.toFixed(2)}`;
  }
  return d;
};

type ChartRange = 'cycle' | '14d' | '30d';

const RANGE_OPTIONS: Array<{ id: ChartRange; label: string; days: number }> = [
  { id: 'cycle', label: 'Cycle', days: 7 },
  { id: '14d', label: '14d', days: 14 },
  { id: '30d', label: '30d', days: 30 },
];

export const QuotaBurnChart = ({
  quota = [],
  syncKey = null,
  minHeadroomPercent = 10,
  parentOffline = false,
}: QuotaBurnChartProps) => {
  const [range, setRange] = useState<ChartRange>('cycle');
  const [loadedRange, setLoadedRange] = useState<ChartRange>('cycle');
  const [loadingRange, setLoadingRange] = useState(false);
  const [history, setHistory] = useState<QuotaHistoryResponse | null>(() =>
    readUiCache<QuotaHistoryResponse>(HISTORY_CACHE_KEY)
  );
  const [error, setError] = useState<string | null>(null);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [timeFormat] = useTimeFormat();
  const plotRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    const days = RANGE_OPTIONS.find((opt) => opt.id === range)?.days ?? 7;
    if (range !== loadedRange) setLoadingRange(true);
    getQuotaHistory(days)
      .then((res) => {
        if (cancelled) return;
        setHistory(res);
        setLoadedRange(range);
        setLoadingRange(false);
        if (range === 'cycle') {
          writeUiCache(HISTORY_CACHE_KEY, res);
        }
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadingRange(false);
        setError(err instanceof Error ? err.message : 'Failed to load quota history');
      });
    return () => {
      cancelled = true;
    };
  }, [syncKey, range]);

  const chart = useMemo(() => {
    const poolDescriptors =
      quota.length > 0
        ? quota.map((pool) => ({
            poolId: pool.poolId,
            poolGroup: pool.poolGroup,
            label: POOL_GROUP_SHORT_LABELS[pool.poolGroup],
            livePool: pool,
          }))
        : (history?.pools ?? []).map((pool) => ({
            poolId: pool.poolId,
            poolGroup: pool.poolGroup,
            label: POOL_GROUP_SHORT_LABELS[pool.poolGroup],
            livePool: null as QuotaSnapshot | null,
          }));

    if (poolDescriptors.length === 0) return null;

    const nowMs = Date.now();
    const activeResetTimes = poolDescriptors
      .map((entry) => resetTimeMs(entry.livePool?.resetTime))
      .filter((ms): ms is number => ms !== null);

    const earliestResetMs =
      activeResetTimes.length > 0 ? Math.min(...activeResetTimes) : nowMs + WEEKLY_CYCLE_MS;
    const latestResetMs =
      activeResetTimes.length > 0 ? Math.max(...activeResetTimes) : nowMs + WEEKLY_CYCLE_MS;
    const defaultCycleStartMs = earliestResetMs - WEEKLY_CYCLE_MS;
    const cycleEndMs = Math.max(latestResetMs, nowMs + 3_600_000);

    const allResets: QuotaHistoryReset[] = history?.resets ?? [];
    let cycleStartMs: number;
    if (loadedRange === 'cycle') {
      const inWindowEarlyResets = allResets
        .filter((reset) => reset.kind === 'early_reset')
        .map((reset) => Date.parse(reset.at))
        .filter(
          (ms) =>
            Number.isFinite(ms) &&
            ms > defaultCycleStartMs &&
            ms <= nowMs &&
            cycleEndMs - ms >= 6 * 3_600_000
        );
      const rawCycleStartMs =
        inWindowEarlyResets.length > 0 ? Math.max(...inWindowEarlyResets) : defaultCycleStartMs;
      // Keep at least 24h of history visible so Day 1 after a reset still shows last cycle's burn.
      cycleStartMs = Math.min(rawCycleStartMs, nowMs - 24 * 3_600_000);
    } else {
      const lookbackDays = loadedRange === '30d' ? 30 : 14;
      cycleStartMs = nowMs - lookbackDays * 24 * 3_600_000;
    }

    const spanMs = Math.max(1, cycleEndMs - cycleStartMs);
    const clampedNowMs = clamp(nowMs, cycleStartMs, cycleEndMs);

    const floorPct = clamp(minHeadroomPercent, 0, 100);
    const toX = (ms: number): number => clamp(((ms - cycleStartMs) / spanMs) * 100, 0, 100);
    const toY = (remaining: number): number => clamp(100 - remaining, 0, 100);
    const nowX = toX(clampedNowMs);
    const floorY = toY(floorPct);

    const resetMarkers = allResets
      .map((reset) => ({ reset, ms: Date.parse(reset.at) }))
      .filter(
        (entry) =>
          Number.isFinite(entry.ms) && entry.ms > cycleStartMs + 60_000 && entry.ms <= clampedNowMs
      )
      .map((entry) => ({ ...entry, x: toX(entry.ms) }));

    const series: PoolSeries[] = poolDescriptors.map((entry) => {
      const historyPool =
        history?.pools.find((p) => p.poolId === entry.poolId) ??
        history?.pools.find((p) => p.poolGroup === entry.poolGroup) ??
        null;
      const rawSamples = historyPool?.samples ?? [];
      const poolResets = allResets.filter(
        (r) => r.poolId === entry.poolId || r.poolGroup === entry.poolGroup
      );
      const poolResetTimesMs = poolResets
        .map((r) => Date.parse(r.at))
        .filter((ms) => Number.isFinite(ms));

      const livePool = entry.livePool;
      const resetMs = resetTimeMs(livePool?.resetTime);
      const hasActiveCycle = resetMs !== null;
      const resetX = resetMs !== null ? toX(resetMs) : null;

      const remainingFraction = livePool
        ? clamp(livePool.remainingFraction, 0, 1)
        : rawSamples.length > 0
          ? clamp(rawSamples[rawSamples.length - 1]?.remainingFraction ?? 1, 0, 1)
          : 1;
      const remainingPercent = toPercentFloor(remainingFraction);
      const currentRemainingRaw = remainingFraction * 100;
      const nowY = toY(currentRemainingRaw);

      const segments = buildCycleSegments(
        rawSamples,
        poolResetTimesMs,
        cycleStartMs,
        clampedNowMs,
        toX,
        toY
      );
      const lastSeg = segments[segments.length - 1];
      if (lastSeg && hasActiveCycle) {
        const lastPt = lastSeg[lastSeg.length - 1];
        if (!lastPt || Math.abs(lastPt.x - nowX) > 0.2 || Math.abs(lastPt.y - nowY) > 0.2) {
          lastSeg.push({
            ms: clampedNowMs,
            remaining: currentRemainingRaw,
            x: nowX,
            y: nowY,
            resetTime: livePool?.resetTime ?? '',
          });
        }
      } else if (hasActiveCycle) {
        segments.push([
          {
            ms: clampedNowMs,
            remaining: currentRemainingRaw,
            x: nowX,
            y: nowY,
            resetTime: livePool?.resetTime ?? '',
          },
        ]);
      }

      const burnRatePctPerHr =
        livePool?.burnProjection && livePool.burnProjection.burnRatePerHour > 0
          ? livePool.burnProjection.burnRatePerHour * 100
          : 0;
      const hasActiveBurn = burnRatePctPerHr > 0;
      const hoursLeft = resetMs !== null ? Math.max(0, (resetMs - nowMs) / 3_600_000) : 0;
      const projectedEndRaw = hasActiveCycle
        ? currentRemainingRaw - burnRatePctPerHr * hoursLeft
        : null;
      const projectedEndClamped = projectedEndRaw !== null ? clamp(projectedEndRaw, 0, 100) : null;
      const endY = projectedEndClamped !== null ? toY(projectedEndClamped) : null;

      let zeroX: number | null = null;
      if (
        hasActiveCycle &&
        resetMs !== null &&
        hasActiveBurn &&
        currentRemainingRaw > 0 &&
        projectedEndRaw !== null &&
        projectedEndRaw < 0
      ) {
        const zeroMs = nowMs + (currentRemainingRaw / burnRatePctPerHr) * 3_600_000;
        if (zeroMs > nowMs && zeroMs < resetMs) {
          zeroX = toX(zeroMs);
        }
      }

      let hitMs: number | null = null;
      if (
        hasActiveCycle &&
        resetMs !== null &&
        hasActiveBurn &&
        currentRemainingRaw > floorPct &&
        projectedEndRaw !== null &&
        projectedEndRaw <= floorPct
      ) {
        const candidateMs =
          nowMs + ((currentRemainingRaw - floorPct) / burnRatePctPerHr) * 3_600_000;
        if (candidateMs >= nowMs && candidateMs <= resetMs) {
          hitMs = candidateMs;
        }
      }

      return {
        poolId: entry.poolId,
        poolGroup: entry.poolGroup,
        label: entry.label,
        hasActiveCycle,
        resetMs,
        resetX,
        remainingPercent,
        currentRemainingRaw,
        nowX,
        nowY,
        segments,
        rawSamples,
        burnRatePctPerHr,
        hasActiveBurn,
        projectedEndRemaining:
          projectedEndClamped !== null ? Math.floor(projectedEndClamped) : null,
        endY,
        zeroX,
        hitMs,
        hitX: hitMs !== null ? toX(hitMs) : null,
        hitY: hitMs !== null ? floorY : null,
        hitsFloorEarly: hitMs !== null,
      };
    });

    // Subtle task-run markers along each pool's actual burn curve, clustered when runs overlap on X.
    const rawTaskDots = (history?.tasks ?? [])
      .map((task: QuotaHistoryTask) => {
        const ms = Date.parse(task.startedAt);
        if (!Number.isFinite(ms) || ms < cycleStartMs || ms > clampedNowMs) return null;
        const match = series.find((s) => s.poolGroup === task.poolGroup);
        if (!match) return null;
        const nearby = nearestSample(match.rawSamples, ms);
        if (!nearby) return null;
        const nearbyMs = Date.parse(nearby.at);
        if (!Number.isFinite(nearbyMs) || Math.abs(nearbyMs - ms) > 2 * 3_600_000) return null;
        const y = toY(clamp(nearby.remainingFraction * 100, 0, 100));
        return { task, ms, x: toX(ms), y };
      })
      .filter(
        (entry): entry is { task: QuotaHistoryTask; ms: number; x: number; y: number } =>
          entry !== null
      )
      .sort((a, b) => a.x - b.x);

    interface TaskDotCluster {
      key: string;
      poolGroup: PoolGroup;
      tasks: QuotaHistoryTask[];
      anchorX: number;
      ms: number;
      x: number;
      y: number;
      hasFailure: boolean;
    }

    const CLUSTER_GAP_PCT = 1.6;
    const taskClusters: TaskDotCluster[] = [];
    for (const dot of rawTaskDots) {
      const failed = dot.task.status === 'failed' || dot.task.status === 'aborted';
      const existing = taskClusters.find(
        (c) => c.poolGroup === dot.task.poolGroup && Math.abs(dot.x - c.anchorX) <= CLUSTER_GAP_PCT
      );
      if (existing) {
        const prevCount = existing.tasks.length;
        existing.tasks.push(dot.task);
        const nextCount = existing.tasks.length;
        existing.ms = (existing.ms * prevCount + dot.ms) / nextCount;
        existing.x = toX(existing.ms);
        const match = series.find((s) => s.poolGroup === existing.poolGroup);
        const curveSample = match ? nearestSample(match.rawSamples, existing.ms) : null;
        if (curveSample) {
          existing.y = toY(clamp(curveSample.remainingFraction * 100, 0, 100));
        }
        if (failed) existing.hasFailure = true;
      } else {
        taskClusters.push({
          key: dot.task.id,
          poolGroup: dot.task.poolGroup,
          tasks: [dot.task],
          anchorX: dot.x,
          ms: dot.ms,
          x: dot.x,
          y: dot.y,
          hasFailure: failed,
        });
      }
    }

    // Calendar-aligned day ticks for Cycle so an 8-day lookback span never skips a date (e.g. JAN 1).
    const isMultiDayWeek = spanMs >= 4.5 * 24 * 3_600_000;
    let xTicks: Array<{ idx: number; ms: number; label: string; mobileVisible: boolean }>;
    if (loadedRange === 'cycle' && isMultiDayWeek) {
      const startDay = new Date(cycleStartMs);
      startDay.setHours(0, 0, 0, 0);
      const endDay = new Date(cycleEndMs);
      endDay.setHours(0, 0, 0, 0);
      const days: number[] = [];
      for (
        let cur = new Date(startDay.getTime());
        cur.getTime() <= endDay.getTime();
        cur.setDate(cur.getDate() + 1)
      ) {
        days.push(cur.getTime());
      }
      const lastIdx = Math.max(1, days.length - 1);
      xTicks = days.map((ms, idx) => ({
        idx,
        ms,
        label: formatShortDate(ms),
        mobileVisible:
          idx === 0 ||
          idx === lastIdx ||
          idx === Math.round(lastIdx / 3) ||
          idx === Math.round((lastIdx * 2) / 3),
      }));
    } else {
      const tickCount = isMultiDayWeek ? 8 : 5;
      let prevDayLabel = '';
      xTicks = Array.from({ length: tickCount }, (_, idx) => {
        const ms = cycleStartMs + (spanMs * idx) / (tickCount - 1);
        const dayLabel = formatShortDate(ms);
        const isEdge = idx === 0 || idx === tickCount - 1;
        const roundedHourMs = Math.round(ms / 3_600_000) * 3_600_000;
        const label =
          isMultiDayWeek || isEdge || dayLabel !== prevDayLabel
            ? dayLabel
            : formatTime(roundedHourMs, { timeFormat });
        prevDayLabel = dayLabel;
        return {
          idx,
          ms,
          label,
          mobileVisible: isMultiDayWeek
            ? idx === 0 || idx === 3 || idx === 5 || idx === 7
            : idx % 2 === 0,
        };
      });
    }

    return {
      cycleStartMs,
      cycleEndMs,
      spanMs,
      nowMs: clampedNowMs,
      nowX,
      floorPct,
      floorY,
      series,
      resetMarkers,
      taskClusters,
      xTicks,
    };
  }, [quota, history, minHeadroomPercent, timeFormat, loadedRange]);

  const hoverInfo = useMemo(() => {
    if (!chart || hoverX === null) return null;
    const pct = clamp(hoverX, 0, 100);
    const atMs = chart.cycleStartMs + (pct / 100) * chart.spanMs;
    const isForecast = atMs > chart.nowMs;
    const snapWindowMs =
      loadedRange === 'cycle'
        ? Math.min(45 * 60_000, Math.max(15 * 60_000, chart.spanMs * 0.012))
        : Math.max(30 * 60_000, chart.spanMs * 0.014);

    const readings = chart.series.map((s) => {
      if (isForecast && s.hasActiveCycle && s.resetMs !== null) {
        if (atMs > s.resetMs) {
          return {
            poolId: s.poolId,
            poolGroup: s.poolGroup,
            label: s.label,
            remaining: 100,
            postReset: true,
          };
        }
        const hoursAhead = Math.max(0, (atMs - chart.nowMs) / 3_600_000);
        const projected = clamp(s.currentRemainingRaw - s.burnRatePctPerHr * hoursAhead, 0, 100);
        return {
          poolId: s.poolId,
          poolGroup: s.poolGroup,
          label: s.label,
          remaining: Math.floor(projected),
          postReset: false,
        };
      }
      const sample = nearestSample(s.rawSamples, atMs);
      const remaining = sample
        ? toPercentFloor(clamp(sample.remainingFraction, 0, 1))
        : s.remainingPercent;
      return {
        poolId: s.poolId,
        poolGroup: s.poolGroup,
        label: s.label,
        remaining,
        postReset: false,
      };
    });

    const nearbyCluster = chart.taskClusters.reduce<{
      tasks: QuotaHistoryTask[];
      dist: number;
    } | null>((best, entry) => {
      const dist = Math.abs(entry.ms - atMs);
      if (dist > snapWindowMs) return best;
      return !best || dist < best.dist ? { tasks: entry.tasks, dist } : best;
    }, null)?.tasks;

    const nearbyReset = chart.resetMarkers.reduce<{
      reset: QuotaHistoryReset;
      dist: number;
    } | null>((best, entry) => {
      const dist = Math.abs(entry.ms - atMs);
      if (dist > snapWindowMs) return best;
      return !best || dist < best.dist ? { reset: entry.reset, dist } : best;
    }, null)?.reset;

    return {
      pct,
      atMs,
      isForecast,
      readings,
      nearbyTasks: nearbyCluster ?? null,
      nearbyReset,
    };
  }, [chart, hoverX, loadedRange]);

  const updateHoverFromClientX = (clientX: number): void => {
    if (!plotRef.current) return;
    const rect = plotRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    setHoverX(clamp(((clientX - rect.left) / rect.width) * 100, 0, 100));
  };

  if (!chart) {
    return (
      <Card class="flex flex-col gap-2 p-4 sm:p-5">
        <h2 class="text-sm font-semibold text-pine-text">Weekly pacing &amp; forecast</h2>
        <p class="text-xs text-pine-subtle">
          {error && !parentOffline
            ? `Could not load quota history: ${error}`
            : 'Waiting for quota telemetry...'}
        </p>
      </Card>
    );
  }

  const earlyFloorHits = chart.series.filter((s) => s.hitsFloorEarly && s.hitMs !== null);

  return (
    <Card class="flex flex-col gap-3 p-4 sm:p-5">
      <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <div class="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 class="text-sm font-semibold text-pine-text">Weekly pacing &amp; forecast</h2>
          {earlyFloorHits.map((s) => (
            <span key={s.poolId} class="text-xs font-medium text-pine-gold">
              {s.label} hits {minHeadroomPercent}% floor {formatShortDate(s.hitMs!)}
            </span>
          ))}
        </div>

        <div class="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-pine-subtle">
          <div
            role="group"
            aria-label="Chart time range"
            class="flex items-center gap-0.5 rounded-md border border-pine-highlight bg-pine-base/40 p-0.5"
          >
            {RANGE_OPTIONS.map((opt) => {
              const active = range === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setRange(opt.id)}
                  class={`cursor-pointer rounded-sm px-2 py-0.5 text-[11px] font-medium whitespace-nowrap transition-colors ${
                    active
                      ? 'bg-pine-iris/15 text-pine-iris'
                      : 'text-pine-subtle hover:text-pine-text'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          {chart.series.map((s) => (
            <span key={s.poolId} class="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span
                class={`h-0.5 w-3 rounded-full ${POOL_STYLE[s.poolGroup].bar}`}
                aria-hidden="true"
              />
              <span>{s.label}</span>
            </span>
          ))}
          <span class="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span class="h-0 w-3 border-t border-pine-love/60" aria-hidden="true" />
            <span>Floor ({chart.floorPct}%)</span>
          </span>
        </div>
      </div>

      {error && !parentOffline && (
        <p class="rounded-lg border border-pine-love/40 bg-pine-love/10 px-3 py-1.5 text-xs text-pine-love">
          History poll failed: {error}
        </p>
      )}

      {/* Full-width HTML Y-axis + crisp SVG pacing plot */}
      <div class="flex flex-col gap-2">
        <div class="flex items-stretch gap-2 pt-5">
          <div class="relative w-10 shrink-0 text-right font-mono text-[11px] text-pine-subtle">
            {Y_TICKS.map((tick) => (
              <span
                key={tick}
                class="absolute right-0 -translate-y-1/2 leading-none"
                style={{ top: `${100 - tick}%` }}
              >
                {tick}%
              </span>
            ))}
          </div>

          <div
            ref={plotRef}
            role="img"
            tabIndex={0}
            aria-label="Weekly quota pacing and forecast chart"
            class={`relative h-48 min-w-0 flex-1 cursor-default touch-pan-y outline-hidden transition-opacity duration-200 select-none focus-visible:ring-2 focus-visible:ring-pine-iris sm:h-52 ${
              loadingRange ? 'opacity-60' : 'opacity-100'
            }`}
            onPointerMove={(event) => updateHoverFromClientX(event.clientX)}
            onPointerDown={(event) => updateHoverFromClientX(event.clientX)}
            onPointerLeave={() => setHoverX(null)}
            onBlur={() => setHoverX(null)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight') {
                event.preventDefault();
                setHoverX((prev) => clamp((prev ?? chart.nowX) + 4, 0, 100));
              } else if (event.key === 'ArrowLeft') {
                event.preventDefault();
                setHoverX((prev) => clamp((prev ?? chart.nowX) - 4, 0, 100));
              } else if (event.key === 'Escape') {
                setHoverX(null);
              }
            }}
          >
            <svg
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              class="block size-full overflow-visible"
            >
              {/* Horizontal gridlines */}
              {Y_TICKS.map((tick) => {
                const y = 100 - tick;
                return (
                  <line
                    key={tick}
                    x1="0"
                    y1={y}
                    x2="100"
                    y2={y}
                    vector-effect="non-scaling-stroke"
                    class="stroke-pine-highlight/30"
                    stroke-width="1"
                  />
                );
              })}

              {/* Safety floor line */}
              {chart.floorPct > 0 && (
                <line
                  x1="0"
                  y1={chart.floorY}
                  x2="100"
                  y2={chart.floorY}
                  vector-effect="non-scaling-stroke"
                  class="stroke-pine-love/40"
                  stroke-width="1"
                />
              )}

              {/* Subtle vertical NOW hairline */}
              <line
                x1={chart.nowX}
                y1="0"
                x2={chart.nowX}
                y2="100"
                vector-effect="non-scaling-stroke"
                class="stroke-pine-highlight/80"
                stroke-width="1"
              />

              {/* Reset markers (subtle gold for early resets, subtle highlight for cycle rolls) */}
              {chart.resetMarkers.map((marker, idx) => (
                <line
                  key={`${marker.reset.poolId}-${marker.ms}-${idx}`}
                  x1={marker.x}
                  y1="0"
                  x2={marker.x}
                  y2="100"
                  vector-effect="non-scaling-stroke"
                  class={
                    marker.reset.kind === 'early_reset'
                      ? 'stroke-pine-gold/35'
                      : 'stroke-pine-highlight/55'
                  }
                  stroke-width="1"
                />
              ))}

              {/* Forecast projection line per pool (solid, softer opacity, ending cleanly at resetX) */}
              {chart.series.map((s) => {
                if (s.endY === null || s.resetX === null) return null;
                const strokeClass = POOL_STYLE[s.poolGroup].stroke;
                const forecastLinePoints = [
                  `${s.nowX.toFixed(2)},${s.nowY.toFixed(2)}`,
                  ...(s.zeroX !== null ? [`${s.zeroX.toFixed(2)},100`] : []),
                  `${s.resetX.toFixed(2)},${s.endY.toFixed(2)}`,
                ].join(' ');
                return (
                  <polyline
                    key={`${s.poolId}-forecast`}
                    fill="none"
                    points={forecastLinePoints}
                    vector-effect="non-scaling-stroke"
                    class={strokeClass}
                    stroke-width="2"
                    stroke-opacity="0.48"
                    stroke-linejoin="round"
                    stroke-linecap="round"
                  />
                );
              })}

              {/* Actual remaining % curves per pool (smoothed, clamped to 0..100%) */}
              {chart.series.map((s) => {
                const style = POOL_STYLE[s.poolGroup];
                return (
                  <g key={`${s.poolId}-actual`}>
                    {s.segments.map((segment, idx) => {
                      const pathD = buildSmoothPath(segment);
                      if (!pathD) return null;
                      return (
                        <path
                          key={idx}
                          fill="none"
                          d={pathD}
                          vector-effect="non-scaling-stroke"
                          class={style.stroke}
                          stroke-width="2.5"
                          stroke-linejoin="round"
                          stroke-linecap="round"
                        />
                      );
                    })}
                  </g>
                );
              })}

              {/* Hover crosshair */}
              {hoverInfo && (
                <line
                  x1={hoverInfo.pct}
                  y1="0"
                  x2={hoverInfo.pct}
                  y2="100"
                  vector-effect="non-scaling-stroke"
                  class="stroke-pine-text/30"
                  stroke-width="1"
                />
              )}
            </svg>

            {/* Pinned NOW label cleanly above the 100% gridline */}
            <span
              class="pointer-events-none absolute -top-5 -translate-x-1/2 rounded-sm bg-pine-overlay/90 px-1.5 py-0.5 font-mono text-[10px] leading-none text-pine-subtle transition-[left] duration-200 ease-out"
              style={{ left: `${clamp(chart.nowX, 6, 94)}%` }}
            >
              NOW
            </span>

            {/* Subtle task-run history markers along the actual curve (clustered when overlapping) */}
            {chart.taskClusters.map((cluster) => {
              const dotColor = cluster.hasFailure
                ? 'bg-pine-love'
                : POOL_STYLE[cluster.poolGroup].dot;
              const sizeClass = cluster.tasks.length > 1 ? 'size-1.5' : 'size-1';
              return (
                <span
                  key={cluster.key}
                  aria-hidden="true"
                  class={`pointer-events-none absolute -translate-1/2 rounded-full ring-1 ring-pine-base transition-[left,top] duration-200 ease-out ${sizeClass} ${dotColor}`}
                  style={{ left: `${cluster.x}%`, top: `${cluster.y}%` }}
                />
              );
            })}

            {/* Circular HTML ring markers per pool */}
            {chart.series.map((s) => {
              const style = POOL_STYLE[s.poolGroup];
              return (
                <div key={`${s.poolId}-pins`} class="pointer-events-none contents">
                  {s.hasActiveCycle && (
                    <span
                      aria-hidden="true"
                      class={`pointer-events-none absolute size-3 -translate-1/2 rounded-full border-2 transition-[left,top] duration-200 ease-out ${style.ring}`}
                      style={{ left: `${s.nowX}%`, top: `${s.nowY}%` }}
                    />
                  )}
                  {s.hitX !== null && s.hitY !== null && (
                    <span
                      aria-hidden="true"
                      class="pointer-events-none absolute size-2.5 -translate-1/2 rounded-full border-2 border-pine-gold bg-pine-base transition-[left,top] duration-200 ease-out"
                      style={{ left: `${s.hitX}%`, top: `${s.hitY}%` }}
                    />
                  )}
                  {s.endY !== null && s.resetX !== null && s.projectedEndRemaining !== null && (
                    <>
                      <span
                        aria-hidden="true"
                        class={`pointer-events-none absolute size-2.5 -translate-1/2 rounded-full border-2 bg-pine-base transition-[left,top] duration-200 ease-out ${
                          s.hitsFloorEarly ? 'border-pine-gold' : style.ring
                        }`}
                        style={{ left: `${s.resetX}%`, top: `${s.endY}%` }}
                      />
                      <span
                        class={`pointer-events-none absolute -translate-x-full rounded-xs bg-pine-surface/90 px-1 font-mono text-[11px] font-bold whitespace-nowrap transition-[left,top] duration-200 ease-out ${
                          s.endY < 16 ? 'mt-2' : '-mt-1.5 -translate-y-full'
                        } ${s.hitsFloorEarly ? 'text-pine-gold' : style.text}`}
                        style={{ left: `${s.resetX}%`, top: `${s.endY}%` }}
                      >
                        {s.projectedEndRemaining}%
                      </span>
                    </>
                  )}
                </div>
              );
            })}

            {/* Hover readout anchored to the crosshair, flipping left when past 60% */}
            {hoverInfo && (
              <div
                class="pointer-events-none absolute bottom-3 z-10 max-w-[calc(100%-1.5rem)] min-w-44 rounded-lg border border-pine-highlight bg-pine-overlay/95 px-2.5 py-1.5 text-xs shadow-lg sm:max-w-72"
                style={
                  hoverInfo.pct > 60
                    ? { right: `calc(${(100 - hoverInfo.pct).toFixed(2)}% + 10px)` }
                    : { left: `calc(${hoverInfo.pct.toFixed(2)}% + 10px)` }
                }
              >
                <div class="font-mono text-[11px] whitespace-nowrap text-pine-subtle">
                  {formatTooltipTimestamp(hoverInfo.atMs, timeFormat)}
                  {hoverInfo.isForecast ? ' · Forecast' : ''}
                </div>
                <div class="mt-1 flex flex-col gap-0.5">
                  {hoverInfo.readings.map((reading) => (
                    <div
                      key={reading.poolId}
                      class="flex items-center justify-between gap-3 whitespace-nowrap"
                    >
                      <span class={POOL_STYLE[reading.poolGroup].text}>{reading.label}</span>
                      <span class="font-mono font-bold text-pine-text tabular-nums">
                        {reading.postReset ? 'Reset (100%)' : `${reading.remaining}% left`}
                      </span>
                    </div>
                  ))}
                </div>
                {hoverInfo.nearbyReset && (
                  <div
                    class={`mt-1 border-t border-pine-highlight/50 pt-1 text-[11px] ${
                      hoverInfo.nearbyReset.kind === 'early_reset'
                        ? 'text-pine-gold'
                        : 'text-pine-subtle'
                    }`}
                  >
                    {hoverInfo.nearbyReset.kind === 'early_reset' ? 'Early reset' : 'Cycle reset'} (
                    {POOL_GROUP_SHORT_LABELS[hoverInfo.nearbyReset.poolGroup]})
                  </div>
                )}
                {hoverInfo.nearbyTasks && hoverInfo.nearbyTasks.length > 0 && (
                  <div class="mt-1 truncate border-t border-pine-highlight/50 pt-1 text-[11px] text-pine-subtle">
                    {hoverInfo.nearbyTasks.length === 1 ? (
                      <>
                        <span
                          class={
                            hoverInfo.nearbyTasks[0].status === 'failed' ||
                            hoverInfo.nearbyTasks[0].status === 'aborted'
                              ? 'text-pine-love'
                              : POOL_STYLE[hoverInfo.nearbyTasks[0].poolGroup].text
                          }
                        >
                          #{hoverInfo.nearbyTasks[0].taskNumber}
                        </span>{' '}
                        {hoverInfo.nearbyTasks[0].title}
                      </>
                    ) : (
                      <>
                        {hoverInfo.nearbyTasks.slice(0, 3).map((t, i) => (
                          <span key={t.id}>
                            {i > 0 ? ', ' : ''}
                            <span
                              class={
                                t.status === 'failed' || t.status === 'aborted'
                                  ? 'text-pine-love'
                                  : POOL_STYLE[t.poolGroup].text
                              }
                            >
                              #{t.taskNumber}
                            </span>
                          </span>
                        ))}
                        {hoverInfo.nearbyTasks.length > 3
                          ? ` +${hoverInfo.nearbyTasks.length - 3} more`
                          : ''}
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Evenly spaced 7-day calendar ticks */}
        <div class="ml-12 flex items-center justify-between gap-2 rounded-lg bg-pine-overlay/70 px-3 py-1.5 font-mono text-[11px] text-pine-subtle">
          {chart.xTicks.map((tick) => (
            <span
              key={tick.idx}
              class={`whitespace-nowrap ${tick.mobileVisible ? '' : 'hidden sm:inline'}`}
            >
              {tick.label}
            </span>
          ))}
        </div>
      </div>
    </Card>
  );
};
