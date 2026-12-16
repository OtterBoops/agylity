import { useEffect, useState } from 'preact/hooks';
import type { DispatchForecast, ForecastTierStatus } from '../types';
import { getDispatchForecast } from '../api';
import { readUiCache, FORECAST_CACHE_KEY, writeUiCache } from '../state/quotaStore';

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

export const VerdictBar = ({ syncKey = null }: { syncKey?: number | null }) => {
  const [forecast, setForecast] = useState<DispatchForecast | null>(() =>
    readUiCache<DispatchForecast>(FORECAST_CACHE_KEY)
  );
  const [failed, setFailed] = useState(false);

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
      ? 'Autopilot forecast unavailable'
      : 'Checking autopilot forecast...';

  const warnings = forecast?.warnings ?? [];
  const authRequired = warnings.some((warning) => /auth|re-auth/i.test(warning));
  const noRunners = warnings.includes('0 runners online');

  return (
    <div class="flex w-full flex-col gap-2 rounded-xl border border-pine-highlight bg-pine-surface px-4 py-2 text-xs md:min-h-9 md:flex-row md:items-center md:gap-3 md:py-1.5">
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
          <a href="/settings#runners" class="shrink-0 text-pine-gold hover:underline">
            0 runners
          </a>
        )}
      </div>

      <div class="flex shrink-0 flex-wrap items-center gap-1.5">
        {forecast &&
          TIERS.map(({ key, label }) => {
            const gate = forecast.gates[key];
            return (
              <span
                key={key}
                title={gate.reason}
                class="inline-flex items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-2 py-1 text-xs font-medium whitespace-nowrap text-pine-text"
              >
                <span class={`size-1.5 rounded-full ${TONE_DOT[gate.status]}`} aria-hidden="true" />
                {label}
              </span>
            );
          })}
        {forecast?.overageAllowed && (
          <span
            title="Overage is enabled: usage past 0% may draw paid credits"
            class="inline-flex items-center rounded-lg border border-pine-gold/40 bg-pine-gold/10 px-2 py-1 text-xs font-medium whitespace-nowrap text-pine-gold"
          >
            Overage ON
          </span>
        )}
        {warnings.length > 0 && (
          <span
            title={warnings.join('\n')}
            class="inline-flex items-center rounded-lg border border-pine-highlight bg-pine-overlay px-2 py-1 text-xs font-medium whitespace-nowrap text-pine-subtle"
          >
            {warnings.length} {warnings.length === 1 ? 'warning' : 'warnings'}
          </span>
        )}
      </div>
    </div>
  );
};
