import { useEffect, useState } from 'preact/hooks';
import type { QuotaBurnProjection, QuotaSnapshot } from '../types';
import { useModelCatalog } from '../state/modelCatalogStore';
import { Card } from './Card';
import {
  CANONICAL_AGY_MODELS,
  POOL_GROUP_SHORT_LABELS,
  POOL_GROUPS,
  isOrchestratorModelId,
  type PoolGroup,
} from '../../../src/shared/models.ts';
import { QUOTA_GRID_COLUMNS, quotaGridPlaceholders } from '../../../src/shared/layout.ts';
import {
  quotaStatus,
  resetDateLabel,
  resetWindowLabel,
  resetWindowState,
  type QuotaTone,
} from '../utils/quota.ts';
import { formatTime, useTimeFormat } from '../utils/time';

interface QuotaGridProps {
  quota: QuotaSnapshot[];
  minHeadroomPercent?: number;
  error?: string | null;
  lastUpdated?: number | null;
  onRetry?: () => void;
}

// `burnRatePerHour` is a fraction of the pool per hour, so every render scales it to percent.
const burnPercentPerHour = (projection: QuotaBurnProjection): number =>
  projection.burnRatePerHour * 100;

// Mirrors the server's toPercentFloor: rounding up would show a pool clearing a floor the gate blocks.
const percentFloor = (fraction: number): number =>
  Math.floor(Number((fraction * 100).toPrecision(12)));

const WEEKLY_CYCLE_HOURS = 7 * 24;

const STATUS_CLASSES: Record<QuotaTone, { tone: string; bar: string }> = {
  ready: { tone: 'text-pine-iris', bar: 'bg-pine-iris' },
  burst: { tone: 'text-pine-gold', bar: 'bg-pine-gold' },
  tapped: { tone: 'text-pine-foam', bar: 'bg-pine-pine' },
  floor: { tone: 'text-pine-foam', bar: 'bg-pine-foam' },
  spent: { tone: 'text-pine-foam', bar: 'bg-pine-foam' },
  urgent: { tone: 'text-pine-love', bar: 'bg-pine-love' },
  soon: { tone: 'text-pine-gold', bar: 'bg-pine-gold' },
  idle: { tone: 'text-pine-subtle', bar: 'bg-pine-iris' },
};

export const QuotaGrid = ({
  quota,
  minHeadroomPercent = 10,
  error = null,
  lastUpdated = null,
  onRetry,
}: QuotaGridProps) => {
  const [now, setNow] = useState(Date.now());
  const [barsRevealed, setBarsRevealed] = useState(false);
  const [timeFormat] = useTimeFormat();
  const catalog = useModelCatalog();

  const catalogLabelsByPoolGroup = new Map<string, { models: string[]; routes: string[] }>();
  for (const entry of catalog.models) {
    const bucket = catalogLabelsByPoolGroup.get(entry.poolGroup) ?? { models: [], routes: [] };
    // Orchestration routes are dispatch targets, not models, so they are listed apart.
    (isOrchestratorModelId(entry.id) ? bucket.routes : bucket.models).push(entry.label);
    catalogLabelsByPoolGroup.set(entry.poolGroup, bucket);
  }

  const absentModelsByPoolGroup = new Map<PoolGroup, string>(
    POOL_GROUPS.map((poolGroup) => [
      poolGroup,
      CANONICAL_AGY_MODELS.filter((model) => model.poolGroup === poolGroup)
        .map((model) => model.label)
        .join(', '),
    ])
  );

  // The grid shows one cell per pool group, so a pool this plan does not include still appears.
  const presentPoolGroups = new Set<PoolGroup>(quota.map((pool) => pool.poolGroup));
  const poolsPerGroup = new Map<PoolGroup, number>();
  for (const pool of quota) {
    const group = pool.poolGroup;
    poolsPerGroup.set(group, (poolsPerGroup.get(group) ?? 0) + 1);
  }
  const absentPoolGroups =
    quota.length > 0 ? POOL_GROUPS.filter((poolGroup) => !presentPoolGroups.has(poolGroup)) : [];
  const cellCount = quota.length + absentPoolGroups.length;

  useEffect(() => {
    const timer = setTimeout(() => setBarsRevealed(true), 180);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    const tick = () => {
      if (document.hidden) return;
      setNow(Date.now());
    };
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);

  if (quota.length === 0) {
    if (error) {
      return (
        <div id="quotaGrid" class="grid grid-cols-1">
          <div
            role="alert"
            class="flex flex-col gap-3 rounded-xl border border-pine-love/40 bg-pine-love/10 p-5 text-pine-love sm:p-6"
          >
            <div class="flex items-center justify-between">
              <span class="text-sm font-semibold">[Error] Sentry Telemetry Offline</span>
              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  class="cursor-pointer rounded-lg border border-pine-love/40 bg-pine-love/20 px-3 py-1 text-xs font-semibold hover:bg-pine-love hover:text-pine-base focus-visible:ring-2 focus-visible:ring-pine-love focus-visible:outline-hidden"
                >
                  Retry Connection
                </button>
              )}
            </div>
            <p class="text-xs text-pine-subtle">{error}</p>
          </div>
        </div>
      );
    }
    return (
      <div id="quotaGrid" class="grid grid-cols-1 gap-4 sm:gap-6">
        <Card class="flex flex-col gap-4 p-5 sm:p-6">
          <p class="text-sm text-pine-subtle">Probing Antigravity Language Server models...</p>
        </Card>
      </div>
    );
  }

  return (
    <div
      id="quotaGrid"
      class={`grid gap-px overflow-hidden rounded-xl border border-pine-highlight ${QUOTA_GRID_COLUMNS}`}
    >
      {error && (
        <div
          role="alert"
          class="col-span-full flex flex-col gap-2 border-b border-pine-love/40 bg-pine-love/10 p-5 text-pine-love sm:p-6"
        >
          <div class="flex items-center justify-between gap-3">
            <span class="text-sm font-semibold">[Stale] Quota Refresh Failed</span>
            {onRetry && (
              <button
                type="button"
                onClick={onRetry}
                class="cursor-pointer rounded-lg border border-pine-love/40 bg-pine-love/20 px-3 py-1 text-xs font-semibold hover:bg-pine-love hover:text-pine-base focus-visible:ring-2 focus-visible:ring-pine-love focus-visible:outline-hidden"
              >
                Retry Connection
              </button>
            )}
          </div>
          <p class="text-xs text-pine-subtle">
            Showing the last cached snapshot
            {lastUpdated ? `, saved ${formatTime(lastUpdated, { timeFormat })}` : ''}; these
            percentages are not live. {error}
          </p>
        </div>
      )}
      {quota.map((pool) => {
        const poolDisplayName = pool.displayName || pool.poolGroup || pool.poolId;
        // The card is one bucket: a group holding several pools is named by the bucket, a single
        // pool by its codename alone.
        const poolGroupKey = pool.poolGroup;
        const poolCardTitle =
          (poolsPerGroup.get(poolGroupKey) ?? 1) > 1
            ? `${poolDisplayName} pool`
            : `${POOL_GROUP_SHORT_LABELS[poolGroupKey]} pool`;
        const weeklyFraction = pool.weekly?.remainingFraction ?? pool.remainingFraction;
        const weeklyHours = pool.weekly?.hoursUntilReset ?? pool.hoursUntilReset;
        const weeklyResetTime = pool.weekly?.resetTime ?? pool.resetTime;
        const weeklyPct = percentFloor(weeklyFraction);
        const shortTerm = pool.shortTerm;
        const shortTermPct = shortTerm ? percentFloor(shortTerm.remainingFraction) : null;
        const hasShortTermBar =
          shortTerm !== undefined && shortTerm.disabled !== true && shortTermPct !== null;

        const catalogModels = catalogLabelsByPoolGroup.get(pool.poolGroup);
        const hasCatalogModels =
          catalogModels !== undefined &&
          catalogModels.models.length + catalogModels.routes.length > 0;
        const poolModelLabels = hasCatalogModels ? catalogModels.models : (pool.models ?? []);
        const poolRouteLabels = hasCatalogModels ? catalogModels.routes : [];
        const poolModelsLabel = [...poolModelLabels, ...poolRouteLabels].join(', ') || 'N/A';
        const poolHeaderLines = [
          ...(poolModelLabels.length > 0 ? [poolModelLabels.join(', ')] : []),
          ...(poolRouteLabels.length > 0 ? [poolRouteLabels.join(', ')] : []),
        ];

        const windowActive = resetWindowState(weeklyResetTime, now) !== 'unset';
        const { tone, text: statusText } = quotaStatus({
          weeklyPercent: weeklyPct,
          shortTermPercent: shortTermPct,
          minHeadroomPercent,
          weeklyHours,
          windowActive,
        });
        const { tone: statusTone, bar: barColor } = STATUS_CLASSES[tone];

        const weeklyCountdown = resetWindowLabel(weeklyResetTime, now, 'Resets', weeklyPct);
        const weeklyDateStr = resetDateLabel(weeklyResetTime, timeFormat);

        const projection = pool.burnProjection;
        const projectionText = projection
          ? projection.hoursUntilFloor === null
            ? `~${projection.projectedRemainingAtResetPercent}% at reset`
            : `floor in ~${Math.round(projection.hoursUntilFloor)}h`
          : null;
        const budgetRate =
          weeklyHours > 0 ? ((weeklyFraction * 100) / weeklyHours).toFixed(1) : null;
        const expectedWeeklyPct =
          windowActive && weeklyHours > 0 && weeklyHours <= WEEKLY_CYCLE_HOURS
            ? (weeklyHours / WEEKLY_CYCLE_HOURS) * 100
            : null;
        const paceTickPos =
          expectedWeeklyPct !== null ? Math.min(98, Math.max(2, expectedWeeklyPct)) : null;

        let paceLabel = null;
        if (weeklyPct < minHeadroomPercent) {
          paceLabel = (
            <span class="font-mono text-xs font-semibold whitespace-nowrap text-pine-foam">
              Floor engaged
            </span>
          );
        } else if (projection) {
          const observedBurn = burnPercentPerHour(projection).toFixed(1);
          paceLabel = (
            <span
              class="font-mono text-xs font-semibold whitespace-nowrap text-pine-iris"
              title={
                budgetRate
                  ? `Cycle-to-date average burn (target budget: ~${budgetRate}%/hr to reset)`
                  : 'Cycle-to-date average burn'
              }
            >
              ~{observedBurn}%/hr burn
            </span>
          );
        } else if (budgetRate) {
          paceLabel = (
            <span
              class="font-mono text-xs font-semibold whitespace-nowrap text-pine-iris"
              title="Target consumption pace to fully utilize pool before reset"
            >
              ~{budgetRate}%/hr budget
            </span>
          );
        }

        return (
          <div
            key={pool.poolId}
            class="flex h-full flex-col justify-start gap-4 bg-pine-surface p-4 ring-1 ring-pine-highlight/70 sm:p-5"
          >
            {/* Minimum header height keeps the Weekly Limit bars aligned while allowing 2-line titles + routes to expand. */}
            <div class="flex min-h-17 flex-col">
              <div class="flex items-start justify-between gap-3">
                <h2
                  class="line-clamp-2 min-w-0 flex-1 text-base/snug font-semibold text-pine-text"
                  title={poolCardTitle}
                >
                  {poolCardTitle}
                </h2>
                <span class={`flex shrink-0 items-center gap-1.5 ${statusTone}`}>
                  <span class="size-[6px] rounded-full bg-current" aria-hidden="true" />
                  <span class="font-mono text-xs tracking-wider whitespace-nowrap uppercase">
                    {statusText}
                  </span>
                </span>
              </div>
              {/* Full width: beside the status chip the member list lost half its space to truncation. */}
              {(poolHeaderLines.length > 0 ? poolHeaderLines : ['N/A']).map((line) => (
                <p
                  key={line}
                  class="mt-0.5 truncate text-xs text-pine-subtle"
                  title={poolModelsLabel}
                >
                  {line}
                </p>
              ))}
            </div>

            <div class="flex flex-col gap-2 border-t border-pine-highlight/40 pt-2">
              <div class="flex items-center justify-between gap-3">
                <span class="text-xs tracking-wider text-pine-subtle uppercase">Weekly Limit</span>
                <span class="text-right text-2xl font-semibold tracking-tight text-pine-text tabular-nums">
                  {weeklyPct}%
                </span>
              </div>
              <div
                role="progressbar"
                aria-valuenow={Math.min(100, Math.max(0, weeklyPct))}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={`${pool.displayName || pool.poolId} weekly quota remaining`}
                class="relative h-1 bg-pine-sunken"
              >
                <div
                  class={`h-full transition-[width,background-color] duration-500 ease-in-out ${barColor}`}
                  style={{
                    width: `${barsRevealed ? Math.min(100, Math.max(0, weeklyPct)) : 0}%`,
                  }}
                />
                {minHeadroomPercent > 0 && (
                  <div
                    class="absolute inset-y-0 left-0 bg-pine-love/70 transition-[width] duration-500 ease-in-out"
                    style={{
                      width: `${barsRevealed ? Math.min(weeklyPct, Math.max(0, minHeadroomPercent)) : 0}%`,
                    }}
                    title={`Dispatching stops below ${minHeadroomPercent}%`}
                    aria-hidden="true"
                  />
                )}
                {paceTickPos !== null && expectedWeeklyPct !== null && (
                  <span
                    class="group absolute -inset-y-2 z-10 flex -translate-x-1/2 cursor-help items-center px-1.5"
                    style={{ left: `${paceTickPos.toFixed(2)}%` }}
                    title={`7-day linear pace target: ${Math.round(expectedWeeklyPct)}% remaining`}
                  >
                    <span
                      class="block h-2 w-0.5 rounded-full bg-pine-text/60 transition-colors group-hover:bg-pine-text"
                      aria-hidden="true"
                    />
                    <span
                      role="tooltip"
                      class={`pointer-events-none absolute bottom-full mb-1.5 rounded-md border border-pine-highlight bg-pine-overlay/95 px-2 py-1 font-mono text-[11px] whitespace-nowrap text-pine-text opacity-0 shadow-md transition-opacity group-hover:opacity-100 ${
                        paceTickPos > 75
                          ? 'right-0'
                          : paceTickPos < 25
                            ? 'left-0'
                            : 'left-1/2 -translate-x-1/2'
                      }`}
                    >
                      7-day linear pace: {Math.round(expectedWeeklyPct)}% expected
                    </span>
                  </span>
                )}
              </div>
              <div class="mt-0.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-pine-subtle">
                <span class="flex flex-wrap items-center gap-1.5">
                  {paceLabel && <span>{paceLabel}</span>}
                  {paceLabel && projectionText && (
                    <span aria-hidden="true" class="text-pine-muted">
                      ·
                    </span>
                  )}
                  {projectionText && (
                    <span
                      class="whitespace-nowrap"
                      title={
                        projection
                          ? `Projected from a burn rate of ${burnPercentPerHour(projection).toFixed(1)}%/hour`
                          : undefined
                      }
                    >
                      {projectionText}
                    </span>
                  )}
                </span>
                <span class="flex flex-wrap items-center gap-1.5">
                  <span class="font-mono text-pine-text">{weeklyCountdown}</span>
                  {weeklyDateStr && (
                    <>
                      <span aria-hidden="true" class="text-pine-muted">
                        ·
                      </span>
                      <span class="font-mono whitespace-nowrap">{weeklyDateStr}</span>
                    </>
                  )}
                </span>
              </div>
            </div>

            {hasShortTermBar && shortTerm && shortTermPct !== null ? (
              <div class="mt-auto flex flex-col gap-1.5 border-t border-pine-highlight/30 pt-2">
                <div class="flex items-center justify-between gap-3">
                  <span class="text-xs tracking-wider text-pine-subtle uppercase">
                    5-Hour Rolling Limit
                  </span>
                  <span class="text-right text-lg font-semibold text-pine-text tabular-nums">
                    {shortTermPct}%
                  </span>
                </div>
                <div
                  role="progressbar"
                  aria-valuenow={Math.min(100, Math.max(0, shortTermPct))}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={`${pool.displayName || pool.poolId} 5-hour rolling limit remaining`}
                  class="h-1 overflow-hidden bg-pine-sunken"
                >
                  <div
                    class="h-full bg-pine-iris/75 transition-[width] duration-500 ease-in-out"
                    style={{
                      width: `${barsRevealed ? Math.min(100, Math.max(0, shortTermPct)) : 0}%`,
                    }}
                  />
                </div>
                <div class="mt-0.5 flex flex-wrap items-center justify-between gap-1 text-xs text-pine-subtle">
                  <span>Rolling window</span>
                  <span>
                    {resetWindowLabel(shortTerm.resetTime, now, 'Refreshes', shortTermPct)}
                  </span>
                </div>
              </div>
            ) : (
              <div class="mt-auto flex items-center justify-between border-t border-pine-highlight/30 pt-2.5 text-xs text-pine-subtle">
                <span>5-Hour Rolling Limit</span>
                <span class="font-mono whitespace-nowrap text-pine-text">
                  {shortTerm?.disabled ? 'Disabled upstream' : 'Uncapped'}
                </span>
              </div>
            )}
          </div>
        );
      })}
      {absentPoolGroups.map((poolGroup) => (
        <div
          key={`absent-${poolGroup}`}
          class="flex h-full flex-col justify-start gap-4 bg-pine-surface p-4 ring-1 ring-pine-highlight/70 sm:p-5"
        >
          <div class="flex min-h-17 flex-col">
            <div class="flex items-start justify-between gap-3">
              <h2 class="line-clamp-2 min-w-0 flex-1 text-base/snug font-semibold text-pine-subtle">
                {POOL_GROUP_SHORT_LABELS[poolGroup]} pool
              </h2>
              <span class="flex shrink-0 items-center gap-1.5 text-pine-subtle">
                <span class="size-[6px] rounded-full bg-current" aria-hidden="true" />
                <span class="font-mono text-xs tracking-wider whitespace-nowrap uppercase">
                  Not on plan
                </span>
              </span>
            </div>
            <p
              class="mt-0.5 truncate text-xs text-pine-subtle"
              title={absentModelsByPoolGroup.get(poolGroup)}
            >
              {absentModelsByPoolGroup.get(poolGroup) || 'No models catalogued'}
            </p>
          </div>
          <div class="flex flex-1 flex-col justify-center gap-1 border-t border-pine-highlight/40 pt-2">
            <p class="text-xs text-pine-subtle">No quota pool on this plan.</p>
            <p class="text-xs text-pine-muted">
              Its weekly and 5-hour limits appear when the plan includes it.
            </p>
          </div>
        </div>
      ))}
      {/* A short last row keeps the bordered container from framing bare space. */}
      {quotaGridPlaceholders(cellCount).map((slot) => (
        <div
          key={slot.key}
          aria-hidden="true"
          class={`${slot.className} items-center justify-center p-4 font-mono text-xs tracking-wider text-pine-subtle uppercase ring-1 ring-pine-highlight/70 sm:p-5`}
        >
          No pool
        </div>
      ))}
    </div>
  );
};
