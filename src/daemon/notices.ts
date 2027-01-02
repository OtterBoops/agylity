import { calculateHoursUntilReset } from '../sentry/models.js';
import type { EarlyResetPool } from '../sentry/state.js';
import type { InfoNotice } from '../notify/types.js';
import { isValidResetTime, normalizeResetTime } from '../shared/resetTime.js';

export const formatPercent = (fraction: number): string => `${Math.round(fraction * 100)}%`;

const formatWindow = (hours: number): string => {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  const totalHours = Math.round(hours);
  if (totalHours < 24) return `${totalHours}h`;
  return `${Math.floor(totalHours / 24)}d ${totalHours % 24}h`;
};

export const buildEarlyResetNotice = (pools: EarlyResetPool[], detectedAt: string): InfoNotice => {
  const detectedMs = Date.parse(detectedAt);
  const lines = pools.map((pool) => {
    const name = pool.displayName || pool.poolId;
    const remaining = `${formatPercent(pool.previousRemainingFraction)} -> ${formatPercent(
      pool.remainingFraction
    )} remaining`;
    // An unset prior clock means the pool had no deadline to beat.
    if (!isValidResetTime(pool.previousResetTime)) {
      return `${name}: ${remaining}, with no scheduled reset.`;
    }
    const window = formatWindow(calculateHoursUntilReset(pool.previousResetTime, detectedMs));
    return `${name}: ${remaining}, ${window} before its scheduled reset.`;
  });

  const single = pools.length === 1 ? pools[0] : null;
  const singleResetTime = single ? normalizeResetTime(single.resetTime) : '';
  const notice: InfoNotice = {
    kind: 'early_reset',
    title: 'Quota reset early',
    message: `${lines.join(' ')} Upstream replenished ${
      pools.length === 1 ? 'this pool' : 'these pools'
    } ahead of schedule.`,
    path: '/overview',
    poolGroup: single?.poolId,
    poolName: single?.displayName,
    timestamp: detectedAt,
  };
  if (singleResetTime) {
    notice.resetTime = singleResetTime;
    notice.hoursUntilReset = calculateHoursUntilReset(singleResetTime, detectedMs);
  }
  return notice;
};
