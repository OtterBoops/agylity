import { useEffect, useState } from 'preact/hooks';
import { faChevronDown } from '@fortawesome/free-solid-svg-icons';
import type { DispatchForecast, ForecastTierStatus } from '../types';
import { getDispatchForecast } from '../api';
import { readUiCache, FORECAST_CACHE_KEY, writeUiCache } from '../state/quotaStore';
import { Icon } from './Icon';

const FORECAST_POLL_MS = 15_000;

const TONE_DOT: Record<ForecastTierStatus, string> = {
  ready: 'bg-pine-foam',
  holding: 'bg-pine-gold',
  blocked: 'bg-pine-love',
  off: 'bg-pine-muted',
};

const probeAge = (iso: string): string => {
  const elapsed = Date.now() - Date.parse(iso);
  if (!Number.isFinite(elapsed) || elapsed < 0) return 'unknown';
  const minutes = Math.floor(elapsed / 60_000);
  return minutes < 1 ? 'just now' : `${minutes}m ago`;
};

const TIERS: Array<{ key: keyof DispatchForecast['gates']; label: string }> = [
  { key: 'manual', label: 'Manual' },
  { key: 'backlog', label: 'Backlog' },
  { key: 'routines', label: 'Routines' },
];

type DetailKey = 'manual' | 'backlog' | 'routines' | 'overage' | 'warnings';

const CHIP_BASE =
  'inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden';

const chipClass = (open: boolean, tone = 'text-pine-subtle') =>
  `${CHIP_BASE} ${open ? 'bg-pine-overlay text-pine-text' : `${tone} hover:bg-pine-overlay/60 hover:text-pine-text`}`;

export const VerdictBar = ({ syncKey = null }: { syncKey?: number | null }) => {
  const [forecast, setForecast] = useState<DispatchForecast | null>(() =>
    readUiCache<DispatchForecast>(FORECAST_CACHE_KEY)
  );
  const [failed, setFailed] = useState(false);
  const [openDetail, setOpenDetail] = useState<DetailKey | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      getDispatchForecast()
        .then((next) => {
          if (cancelled) return;
          setForecast(next);
          writeUiCache(FORECAST_CACHE_KEY, next);
          setFailed(false);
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
  }, [syncKey]);

  const stale = failed && forecast !== null;
  const tone = stale ? 'off' : (forecast?.tone ?? 'off');
  const headline = forecast
    ? stale
      ? `Stale forecast from ${probeAge(forecast.evaluatedAt)} · poll failing`
      : forecast.headline
    : failed
      ? 'Swarm forecast unavailable'
      : 'Checking swarm forecast...';

  const warnings = forecast?.warnings ?? [];
  const authRequired = warnings.some((warning) => /auth|re-auth/i.test(warning));
  const noRunners = warnings.includes('0 runners online');

  const toggleDetail = (key: DetailKey) => setOpenDetail((prev) => (prev === key ? null : key));

  const detailId = 'verdict-detail';
  const activeTier = TIERS.find((tier) => tier.key === openDetail);
  const detail =
    openDetail === 'warnings' && warnings.length > 0
      ? { kind: 'warnings' as const }
      : openDetail === 'overage' && forecast?.overageAllowed
        ? {
            kind: 'text' as const,
            label: 'Overage',
            text: 'Usage past 0% may draw paid credits',
          }
        : activeTier && forecast
          ? {
              kind: 'text' as const,
              label: activeTier.label,
              text: forecast.gates[activeTier.key].reason,
            }
          : null;

  const chipChevron = (open: boolean) => (
    <Icon
      icon={faChevronDown}
      class={`size-2.5 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`}
    />
  );

  return (
    <div class="flex w-full flex-col gap-2 rounded-xl border border-pine-highlight bg-pine-surface px-4 py-2 text-xs md:py-1.5">
      <div class="flex flex-col gap-2 md:min-h-9 md:flex-row md:items-center md:gap-3">
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <span class={`size-[6px] shrink-0 rounded-full ${TONE_DOT[tone]}`} aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate text-pine-text" title={headline}>
            {headline}
          </span>
          {forecast && !stale && authRequired && (
            <a href="/logs" class="shrink-0 text-pine-love hover:underline">
              Auth required
            </a>
          )}
          {forecast && !stale && noRunners && (
            <a href="/settings/runners" class="shrink-0 text-pine-gold hover:underline">
              0 runners
            </a>
          )}
        </div>

        <div class="flex shrink-0 flex-wrap items-center gap-1.5">
          {forecast &&
            TIERS.map(({ key, label }) => {
              const gate = forecast.gates[key];
              const open = openDetail === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => toggleDetail(key)}
                  aria-expanded={open}
                  aria-controls={open ? detailId : undefined}
                  class={chipClass(open)}
                >
                  <span
                    class={`size-1.5 rounded-full ${TONE_DOT[gate.status]}`}
                    aria-hidden="true"
                  />
                  {label}
                  {chipChevron(open)}
                </button>
              );
            })}
          {forecast?.overageAllowed && (
            <button
              type="button"
              onClick={() => toggleDetail('overage')}
              aria-expanded={openDetail === 'overage'}
              aria-controls={openDetail === 'overage' ? detailId : undefined}
              class={chipClass(openDetail === 'overage', 'text-pine-gold')}
            >
              Overage ON
              {chipChevron(openDetail === 'overage')}
            </button>
          )}
          {warnings.length > 0 && (
            <button
              type="button"
              onClick={() => toggleDetail('warnings')}
              aria-expanded={openDetail === 'warnings'}
              aria-controls={openDetail === 'warnings' ? detailId : undefined}
              class={chipClass(openDetail === 'warnings')}
            >
              {warnings.length} {warnings.length === 1 ? 'warning' : 'warnings'}
              {chipChevron(openDetail === 'warnings')}
            </button>
          )}
        </div>
      </div>

      {detail && (
        <div
          id={detailId}
          role="status"
          class="border-t border-pine-highlight/60 pt-2 text-pine-subtle"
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
            <p class="flex flex-wrap gap-x-2 gap-y-1">
              <span class="font-medium text-pine-text">{detail.label}</span>
              <span>{detail.text}</span>
            </p>
          )}
        </div>
      )}
    </div>
  );
};
