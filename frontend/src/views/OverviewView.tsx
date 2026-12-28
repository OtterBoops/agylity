import { useState } from 'preact/hooks';
import { faXmark } from '@fortawesome/free-solid-svg-icons';
import type { EarlyResetNotice, QuotaSnapshot, SentryAlertState } from '../types';
import { QuotaGrid } from '../components/QuotaGrid';
import { QuotaBurnChart } from '../components/QuotaBurnChart';
import { OverviewSummary } from '../components/OverviewSummary';
import { SetupChecklist } from '../components/SetupChecklist';
import { Icon } from '../components/Icon';
import { VerdictBar } from '../components/VerdictBar';
import { dismissEarlyReset } from '../api';
import { pushErrorToast } from '../state/toastStore';
import { formatWindow } from '../utils/time';
import { toPercentFloor } from '../../../src/shared/percent.ts';

interface OverviewViewProps {
  quota: QuotaSnapshot[];
  quotaUpdatedAt?: number | null;
  alerts: SentryAlertState | null;
  minHeadroomPercent?: number;
  error?: string | null;
  onRetry?: () => void;
  onAlertsChanged?: () => void;
  coordinatorEnabled?: boolean;
}

const formatPercent = (fraction: number): string =>
  `${toPercentFloor(Math.max(0, Math.min(1, fraction)))}%`;

const hoursBetween = (fromIso: string, toIso: string): number | null => {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return Math.max(0, (to - from) / (60 * 60 * 1000));
};

const EarlyResetBanner = ({
  notice,
  onDismissed,
}: {
  notice: EarlyResetNotice;
  onDismissed?: () => void;
}) => {
  const [dismissing, setDismissing] = useState(false);

  const handleDismiss = async () => {
    if (dismissing) return;
    setDismissing(true);
    try {
      const res = await dismissEarlyReset();
      if (res.dismissed !== true) {
        pushErrorToast('Could not dismiss notice', 'The coordinator did not dismiss the notice.');
        return;
      }
      onDismissed?.();
    } catch (err: any) {
      pushErrorToast('Could not dismiss notice', err?.message || 'The request failed.');
    } finally {
      setDismissing(false);
    }
  };

  return (
    <div role="status" class="rounded-xl border border-pine-iris/40 bg-pine-iris/10 px-4 py-3">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <span class="rounded-sm bg-pine-iris/20 px-2 py-0.5 font-mono text-xs font-bold tracking-wider whitespace-nowrap text-pine-iris uppercase">
              [NOTICE]
            </span>
            <span class="text-xs font-semibold text-pine-text">Quota reset ahead of schedule</span>
          </div>
          <ul class="mt-1.5 space-y-1 text-xs text-pine-text">
            {notice.pools.map((pool) => {
              const window = hoursBetween(notice.detectedAt, pool.previousResetTime);
              return (
                <li key={pool.poolId} class="flex flex-wrap items-baseline gap-1">
                  <span class="font-medium">{pool.displayName || pool.poolId}</span>
                  <span>
                    went from {formatPercent(pool.previousRemainingFraction)} to{' '}
                    {formatPercent(pool.remainingFraction)} remaining
                  </span>
                  {window !== null && (
                    <span class="text-pine-muted">
                      with {formatWindow(window)} left on the scheduled cycle
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
        <button
          type="button"
          onClick={handleDismiss}
          disabled={dismissing}
          aria-label="Dismiss early reset notice"
          class="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-pine-highlight text-pine-muted transition-colors hover:bg-pine-highlight/40 hover:text-pine-text disabled:cursor-default disabled:opacity-50"
        >
          <Icon icon={faXmark} class="size-3.5" />
        </button>
      </div>
    </div>
  );
};

export const OverviewView = ({
  quota,
  quotaUpdatedAt = null,
  alerts,
  minHeadroomPercent = 10,
  error = null,
  onRetry,
  onAlertsChanged,
  coordinatorEnabled = false,
}: OverviewViewProps) => {
  const hasCachedQuota = quota.length > 0;
  return (
    <div class="flex flex-col gap-4">
      <VerdictBar
        syncKey={quotaUpdatedAt}
        quota={quota}
        coordinatorEnabled={coordinatorEnabled}
        offlineError={error}
        lastUpdated={quotaUpdatedAt}
        onRetry={onRetry}
      />
      {alerts?.earlyResetNotice && alerts.earlyResetNotice.pools.length > 0 && (
        <EarlyResetBanner notice={alerts.earlyResetNotice} onDismissed={onAlertsChanged} />
      )}
      <SetupChecklist alerts={alerts} coordinatorEnabled={coordinatorEnabled} />
      {(hasCachedQuota || !error) && (
        <QuotaGrid
          quota={quota}
          minHeadroomPercent={minHeadroomPercent}
          error={null}
          lastUpdated={quotaUpdatedAt}
          onRetry={onRetry}
        />
      )}
      <QuotaBurnChart
        quota={quota}
        syncKey={quotaUpdatedAt}
        minHeadroomPercent={minHeadroomPercent}
        parentOffline={Boolean(error)}
      />
      <OverviewSummary
        quota={quota}
        alerts={alerts}
        minHeadroomPercent={minHeadroomPercent}
        coordinatorEnabled={coordinatorEnabled}
        offline={Boolean(error)}
      />
    </div>
  );
};
