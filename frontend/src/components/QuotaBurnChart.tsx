import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  BurnSample,
  PoolGroup,
  QuotaHistoryPool,
  QuotaHistoryReset,
  QuotaHistoryResponse,
  QuotaHistoryTask,
} from '../types';
import { getQuotaHistory } from '../api';
import { Card } from './Card';
import { toPercentFloor } from '../../../src/shared/percent.ts';
import { formatTime, useTimeFormat } from '../utils/time';

interface QuotaBurnChartProps {
  syncKey?: number | null;
  minHeadroomPercent?: number;
}

const RANGE_OPTIONS = [
  { days: 1, label: '24h' },
  { days: 3, label: '3d' },
  { days: 7, label: '7d' },
] as const;

const VIEW_WIDTH = 800;
const VIEW_HEIGHT = 220;
const PAD_LEFT = 40;
const PAD_RIGHT = 16;
const PAD_TOP = 16;
const PAD_BOTTOM = 28;
const PLOT_WIDTH = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_HEIGHT = VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM;

const Y_TICKS = [0, 25, 50, 75, 100] as const;

const POOL_COLORS: Record<PoolGroup, { stroke: string; dot: string; text: string }> = {
  gemini: {
    stroke: 'stroke-pine-iris',
    dot: 'fill-pine-iris',
    text: 'text-pine-iris',
  },
  claude: {
    stroke: 'stroke-pine-foam',
    dot: 'fill-pine-foam',
    text: 'text-pine-foam',
  },
};

const POOL_SHORT_LABEL: Record<PoolGroup, string> = {
  gemini: 'Gemini',
  claude: 'Claude',
};

interface SamplePoint {
  atMs: number;
  at: string;
  remainingFraction: number;
  resetTime: string;
  x: number;
  y: number;
}

const xForTime = (atMs: number, sinceMs: number, untilMs: number): number => {
  const span = Math.max(1, untilMs - sinceMs);
  const ratio = Math.min(1, Math.max(0, (atMs - sinceMs) / span));
  return PAD_LEFT + ratio * PLOT_WIDTH;
};

const yForFraction = (fraction: number): number => {
  const clamped = Math.min(1, Math.max(0, fraction));
  return PAD_TOP + (1 - clamped) * PLOT_HEIGHT;
};

const buildSegments = (
  samples: BurnSample[],
  resetTimesMs: number[],
  sinceMs: number,
  untilMs: number
): SamplePoint[][] => {
  const segments: SamplePoint[][] = [];
  let current: SamplePoint[] = [];

  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (!sample) continue;
    const atMs = Date.parse(sample.at);
    if (!Number.isFinite(atMs)) continue;

    const point: SamplePoint = {
      atMs,
      at: sample.at,
      remainingFraction: sample.remainingFraction,
      resetTime: sample.resetTime,
      x: xForTime(atMs, sinceMs, untilMs),
      y: yForFraction(sample.remainingFraction),
    };

    const prev = current[current.length - 1];
    if (prev) {
      const cycleChanged =
        prev.resetTime !== '' && point.resetTime !== '' && prev.resetTime !== point.resetTime;
      const crossedReset = resetTimesMs.some((r) => r > prev.atMs && r <= point.atMs);
      if (cycleChanged || crossedReset) {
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

const formatAxisDate = (ms: number, days: number, timeFormat: '12h' | '24h'): string => {
  const date = new Date(ms);
  if (days <= 1) {
    return formatTime(ms, { timeFormat });
  }
  const month = date.toLocaleString(undefined, { month: 'short' });
  const day = date.getDate();
  return `${month} ${day}`;
};

const formatTooltipTimestamp = (ms: number, timeFormat: '12h' | '24h'): string => {
  const date = new Date(ms);
  const dayLabel = date.toLocaleString(undefined, { month: 'short', day: 'numeric' });
  return `${dayLabel}, ${formatTime(ms, { timeFormat })}`;
};

const nearestSampleAt = (samples: BurnSample[], targetMs: number): BurnSample | null => {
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

const taskDotClass = (status: QuotaHistoryTask['status']): string => {
  if (status === 'failed' || status === 'aborted') return 'fill-pine-love';
  if (status === 'completed') return 'fill-pine-foam';
  return 'fill-pine-pine';
};

export const QuotaBurnChart = ({
  syncKey = null,
  minHeadroomPercent = 10,
}: QuotaBurnChartProps) => {
  const [days, setDays] = useState<number>(7);
  const [history, setHistory] = useState<QuotaHistoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hoverMs, setHoverMs] = useState<number | null>(null);
  const [timeFormat] = useTimeFormat();
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    getQuotaHistory(days)
      .then((res) => {
        if (cancelled) return;
        setHistory(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load quota history');
      });
    return () => {
      cancelled = true;
    };
  }, [days, syncKey]);

  const chartData = useMemo(() => {
    if (!history) return null;
    const sinceMs = Date.parse(history.since);
    const untilMs = Date.parse(history.until);
    if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || untilMs <= sinceMs) return null;

    const totalSamples = history.pools.reduce((sum, pool) => sum + pool.samples.length, 0);
    const resetsByPool = new Map<string, number[]>();
    for (const reset of history.resets) {
      const ms = Date.parse(reset.at);
      if (!Number.isFinite(ms)) continue;
      const list = resetsByPool.get(reset.poolId) ?? [];
      list.push(ms);
      resetsByPool.set(reset.poolId, list);
    }

    const series = history.pools.map((pool: QuotaHistoryPool) => ({
      pool,
      segments: buildSegments(pool.samples, resetsByPool.get(pool.poolId) ?? [], sinceMs, untilMs),
    }));

    const xTicks: Array<{ ms: number; x: number; label: string }> = [];
    const tickCount = days === 1 ? 4 : days === 3 ? 3 : 7;
    for (let i = 0; i <= tickCount; i += 1) {
      const ms = sinceMs + ((untilMs - sinceMs) * i) / tickCount;
      xTicks.push({
        ms,
        x: xForTime(ms, sinceMs, untilMs),
        label: formatAxisDate(ms, days, timeFormat),
      });
    }

    const resetMarkers = history.resets
      .map((reset: QuotaHistoryReset) => {
        const ms = Date.parse(reset.at);
        if (!Number.isFinite(ms) || ms < sinceMs || ms > untilMs) return null;
        return { reset, ms, x: xForTime(ms, sinceMs, untilMs) };
      })
      .filter(
        (entry): entry is { reset: QuotaHistoryReset; ms: number; x: number } => entry !== null
      );

    const taskDots = history.tasks
      .map((task: QuotaHistoryTask) => {
        const ms = Date.parse(task.startedAt);
        if (!Number.isFinite(ms) || ms < sinceMs || ms > untilMs) return null;
        const pool = history.pools.find((p) => p.poolGroup === task.poolGroup);
        const nearby = pool ? nearestSampleAt(pool.samples, ms) : null;
        const y = nearby ? yForFraction(nearby.remainingFraction) : PAD_TOP + PLOT_HEIGHT - 4;
        return { task, ms, x: xForTime(ms, sinceMs, untilMs), y };
      })
      .filter(
        (entry): entry is { task: QuotaHistoryTask; ms: number; x: number; y: number } =>
          entry !== null
      );

    return { sinceMs, untilMs, totalSamples, series, xTicks, resetMarkers, taskDots };
  }, [history, days, timeFormat]);

  const tooltip = useMemo(() => {
    if (!chartData || !history || hoverMs === null) return null;
    const clampedMs = Math.min(chartData.untilMs, Math.max(chartData.sinceMs, hoverMs));
    const x = xForTime(clampedMs, chartData.sinceMs, chartData.untilMs);
    const snapWindowMs = Math.max(
      10 * 60_000,
      ((chartData.untilMs - chartData.sinceMs) / PLOT_WIDTH) * 14
    );

    const poolReadings = history.pools
      .map((pool) => {
        const sample = nearestSampleAt(pool.samples, clampedMs);
        if (!sample) return null;
        return {
          poolId: pool.poolId,
          poolGroup: pool.poolGroup,
          percent: toPercentFloor(Math.max(0, Math.min(1, sample.remainingFraction))),
        };
      })
      .filter(
        (item): item is { poolId: string; poolGroup: PoolGroup; percent: number } => item !== null
      );

    const nearbyTask = chartData.taskDots.reduce<{ task: QuotaHistoryTask; dist: number } | null>(
      (best, entry) => {
        const dist = Math.abs(entry.ms - clampedMs);
        if (dist > snapWindowMs) return best;
        return !best || dist < best.dist ? { task: entry.task, dist } : best;
      },
      null
    )?.task;

    const nearbyReset = chartData.resetMarkers.reduce<{
      reset: QuotaHistoryReset;
      dist: number;
    } | null>((best, entry) => {
      const dist = Math.abs(entry.ms - clampedMs);
      if (dist > snapWindowMs) return best;
      return !best || dist < best.dist ? { reset: entry.reset, dist } : best;
    }, null)?.reset;

    return {
      atMs: clampedMs,
      x,
      leftPercent: ((x / VIEW_WIDTH) * 100).toFixed(2),
      alignRight: x > VIEW_WIDTH * 0.65,
      poolReadings,
      nearbyTask,
      nearbyReset,
    };
  }, [chartData, history, hoverMs]);

  const updateHoverFromPointer = (clientX: number): void => {
    if (!svgRef.current || !chartData) return;
    const rect = svgRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((clientX - rect.left) / rect.width) * VIEW_WIDTH;
    const ratio = (svgX - PAD_LEFT) / PLOT_WIDTH;
    const clampedRatio = Math.min(1, Math.max(0, ratio));
    setHoverMs(chartData.sinceMs + clampedRatio * (chartData.untilMs - chartData.sinceMs));
  };

  const handleKeyDown = (event: KeyboardEvent): void => {
    if (!chartData) return;
    const step = (chartData.untilMs - chartData.sinceMs) / 24;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      setHoverMs((prev) => Math.min(chartData.untilMs, (prev ?? chartData.sinceMs) + step));
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setHoverMs((prev) => Math.max(chartData.sinceMs, (prev ?? chartData.untilMs) - step));
    } else if (event.key === 'Escape') {
      setHoverMs(null);
    }
  };

  const floorY = yForFraction(Math.max(0, Math.min(100, minHeadroomPercent)) / 100);
  const showEmpty = !error && chartData !== null && chartData.totalSamples < 2;

  return (
    <Card class="flex flex-col gap-3 p-4 sm:p-5">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5">
          <h2 class="text-sm font-semibold text-pine-text">Quota Burn History</h2>
          <div class="flex flex-wrap items-center gap-3 text-xs text-pine-subtle">
            <span class="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span class="h-0.5 w-3 rounded-full bg-pine-iris" aria-hidden="true" />
              <span>Gemini</span>
            </span>
            <span class="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span class="h-0.5 w-3 rounded-full bg-pine-foam" aria-hidden="true" />
              <span>Claude</span>
            </span>
            <span class="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span class="h-0 w-3 border-t border-dashed border-pine-love" aria-hidden="true" />
              <span>Floor ({minHeadroomPercent}%)</span>
            </span>
            <span class="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span class="h-2.5 w-0 border-l border-dashed border-pine-gold" aria-hidden="true" />
              <span>Early reset</span>
            </span>
          </div>
        </div>
        <div
          role="group"
          aria-label="Quota history range"
          class="inline-flex items-center rounded-lg border border-pine-highlight bg-pine-sunken p-0.5"
        >
          {RANGE_OPTIONS.map((option) => {
            const active = days === option.days;
            return (
              <button
                key={option.days}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setDays(option.days);
                  setHoverMs(null);
                }}
                class={`cursor-pointer rounded-md px-2.5 py-1 font-mono text-xs whitespace-nowrap transition-colors ${
                  active
                    ? 'bg-pine-overlay font-bold text-pine-text'
                    : 'text-pine-subtle hover:text-pine-text'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      {error ? (
        <div class="flex h-40 items-center justify-center rounded-lg border border-pine-love/40 bg-pine-love/10 px-4 text-xs text-pine-love">
          Could not load quota history: {error}
        </div>
      ) : !chartData ? (
        <div class="flex h-44 items-center justify-center rounded-lg border border-pine-highlight/40 bg-pine-sunken/50 px-4 text-xs text-pine-subtle">
          Loading quota history...
        </div>
      ) : showEmpty ? (
        <div class="flex h-44 items-center justify-center rounded-lg border border-pine-highlight/40 bg-pine-sunken/50 px-4 text-xs text-pine-subtle">
          Collecting quota samples...
        </div>
      ) : (
        <div class="relative w-full">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
            role="img"
            tabIndex={0}
            aria-label="Quota burn history chart"
            class="block h-52 w-full rounded-lg bg-pine-sunken/40 outline-hidden focus-visible:ring-2 focus-visible:ring-pine-iris sm:h-56"
            onPointerMove={(event) => updateHoverFromPointer(event.clientX)}
            onPointerLeave={() => setHoverMs(null)}
            onKeyDown={handleKeyDown}
            onBlur={() => setHoverMs(null)}
          >
            {/* Horizontal grid lines and Y axis ticks */}
            {Y_TICKS.map((pct) => {
              const y = yForFraction(pct / 100);
              return (
                <g key={pct}>
                  <line
                    x1={PAD_LEFT}
                    y1={y}
                    x2={VIEW_WIDTH - PAD_RIGHT}
                    y2={y}
                    class="stroke-pine-highlight/30"
                    strokeWidth="1"
                  />
                  <text
                    x={PAD_LEFT - 6}
                    y={y + 3}
                    text-anchor="end"
                    class="fill-pine-muted font-mono text-[10px]"
                  >
                    {pct}%
                  </text>
                </g>
              );
            })}

            {/* Dispatch safety floor */}
            {minHeadroomPercent > 0 && (
              <line
                x1={PAD_LEFT}
                y1={floorY}
                x2={VIEW_WIDTH - PAD_RIGHT}
                y2={floorY}
                class="stroke-pine-love/80"
                strokeWidth="1.25"
                strokeDasharray="4 4"
              />
            )}

            {/* Reset vertical markers */}
            {chartData.resetMarkers.map(({ reset, x }, idx) => (
              <line
                key={`${reset.poolId}-${reset.at}-${idx}`}
                x1={x}
                y1={PAD_TOP}
                x2={x}
                y2={PAD_TOP + PLOT_HEIGHT}
                class={
                  reset.kind === 'early_reset' ? 'stroke-pine-gold/90' : 'stroke-pine-muted/60'
                }
                strokeWidth={reset.kind === 'early_reset' ? '1.5' : '1'}
                strokeDasharray="3 3"
              />
            ))}

            {/* Pool burn polylines broken cleanly across resets */}
            {chartData.series.map(({ pool, segments }) => {
              const color = POOL_COLORS[pool.poolGroup];
              return (
                <g key={pool.poolId}>
                  {segments.map((segment, segIdx) => {
                    if (segment.length === 1) {
                      const pt = segment[0];
                      if (!pt) return null;
                      return (
                        <circle
                          key={`${pool.poolId}-pt-${segIdx}`}
                          cx={pt.x}
                          cy={pt.y}
                          r="2.5"
                          class={color.dot}
                        />
                      );
                    }
                    const points = segment
                      .map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
                      .join(' ');
                    return (
                      <polyline
                        key={`${pool.poolId}-seg-${segIdx}`}
                        fill="none"
                        points={points}
                        class={color.stroke}
                        strokeWidth="2"
                        strokeLinejoin="round"
                        strokeLinecap="round"
                      />
                    );
                  })}
                </g>
              );
            })}

            {/* Task run dots */}
            {chartData.taskDots.map(({ task, x, y }) => (
              <circle
                key={task.id}
                cx={x}
                cy={y}
                r="3"
                class={`${taskDotClass(task.status)} stroke-pine-base`}
                strokeWidth="1"
              />
            ))}

            {/* X axis labels */}
            {chartData.xTicks.map((tick, idx) => (
              <text
                key={`${tick.ms}-${idx}`}
                x={tick.x}
                y={VIEW_HEIGHT - 8}
                text-anchor={
                  idx === 0 ? 'start' : idx === chartData.xTicks.length - 1 ? 'end' : 'middle'
                }
                class="fill-pine-muted font-mono text-[10px]"
              >
                {tick.label}
              </text>
            ))}

            {/* Interactive hover/focus crosshair */}
            {tooltip && (
              <line
                x1={tooltip.x}
                y1={PAD_TOP}
                x2={tooltip.x}
                y2={PAD_TOP + PLOT_HEIGHT}
                class="stroke-pine-text/45"
                strokeWidth="1"
                strokeDasharray="2 2"
              />
            )}
          </svg>

          {tooltip && (
            <div
              class={`pointer-events-none absolute top-2 z-10 min-w-44 rounded-lg border border-pine-highlight bg-pine-overlay/95 px-2.5 py-2 text-xs shadow-lg ${
                tooltip.alignRight ? '-translate-x-full' : ''
              }`}
              style={{ left: `${tooltip.leftPercent}%` }}
            >
              <div class="font-mono text-pine-text">
                {formatTooltipTimestamp(tooltip.atMs, timeFormat)}
              </div>
              {tooltip.poolReadings.length > 0 && (
                <div class="mt-1 flex flex-col gap-0.5">
                  {tooltip.poolReadings.map((reading) => (
                    <div key={reading.poolId} class="flex items-center justify-between gap-3">
                      <span class={POOL_COLORS[reading.poolGroup].text}>
                        {POOL_SHORT_LABEL[reading.poolGroup]}
                      </span>
                      <span class="font-mono text-pine-text tabular-nums">{reading.percent}%</span>
                    </div>
                  ))}
                </div>
              )}
              {tooltip.nearbyReset && (
                <div class="mt-1 border-t border-pine-highlight/50 pt-1 text-pine-gold">
                  {tooltip.nearbyReset.kind === 'early_reset' ? 'Early reset' : 'Cycle roll'} (
                  {POOL_SHORT_LABEL[tooltip.nearbyReset.poolGroup]})
                </div>
              )}
              {tooltip.nearbyTask && (
                <div class="mt-1 border-t border-pine-highlight/50 pt-1 text-pine-subtle">
                  <span
                    class={
                      tooltip.nearbyTask.status === 'failed' ||
                      tooltip.nearbyTask.status === 'aborted'
                        ? 'text-pine-love'
                        : 'text-pine-foam'
                    }
                  >
                    #{tooltip.nearbyTask.taskNumber}
                  </span>{' '}
                  {tooltip.nearbyTask.title}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
};
