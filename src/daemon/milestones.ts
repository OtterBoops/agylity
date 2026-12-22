import type { Logger } from '../logs/logger.js';
import type { DeliveryOutcome, Notifier } from '../notify/types.js';
import type { QuotaAlert, QuotaSnapshot } from '../sentry/models.js';
import type { EarlyResetPool, SentryStateManager } from '../sentry/state.js';
import type { QuotaEvaluator } from '../sentry/evaluator.js';

export interface MilestonePlan {
  alerts: QuotaAlert[];
  superseded?: Map<string, number[]> | Record<string, number[]>;
  earlyResets?: EarlyResetPool[];
  retiredPools?: string[];
  confirmedSnapshots?: QuotaSnapshot[];
}

export const evaluateMilestonePlan = (
  evaluator: QuotaEvaluator,
  state: SentryStateManager,
  snapshots: QuotaSnapshot[]
): MilestonePlan => {
  const planEvaluator = evaluator as unknown as {
    evaluateWithPlan?: (
      snapshots: QuotaSnapshot[],
      state: SentryStateManager
    ) => {
      alerts?: QuotaAlert[];
      supersededMilestones?: Map<string, number[]>;
      earlyResets?: EarlyResetPool[];
      retiredPools?: string[];
      confirmedSnapshots?: QuotaSnapshot[];
    };
  };
  if (typeof planEvaluator.evaluateWithPlan === 'function') {
    const plan = planEvaluator.evaluateWithPlan(snapshots, state);
    return {
      alerts: plan.alerts ?? [],
      superseded: plan.supersededMilestones,
      earlyResets: plan.earlyResets ?? [],
      retiredPools: plan.retiredPools ?? [],
      confirmedSnapshots: plan.confirmedSnapshots ?? snapshots,
    };
  }
  return { alerts: evaluator.evaluate(snapshots, state) };
};

export const deliverQuotaAlert = async (
  notifier: Notifier,
  logger: Logger,
  alert: QuotaAlert
): Promise<DeliveryOutcome> => {
  try {
    const outcome = await notifier.notifyQuotaAlert(alert);
    return outcome ?? { delivered: true, results: {} };
  } catch (err: any) {
    logger.warn(
      'Quota alert delivery failed for %s: %s',
      alert.pool.displayName || alert.pool.poolId,
      err?.message ?? err
    );
    return { delivered: false, results: {} };
  }
};

export const recordSupersededMilestones = (
  state: SentryStateManager,
  plan: MilestonePlan,
  poolId: string
): void => {
  const superseded = plan.superseded;
  if (!superseded) return;
  const list =
    superseded instanceof Map
      ? superseded.get(poolId)
      : (superseded as Record<string, number[] | undefined>)[poolId];
  if (list && list.length > 0) {
    state.recordSupersededMilestones(poolId, list);
  }
};

export const recordDeliveredMilestones = (
  state: SentryStateManager,
  plan: MilestonePlan,
  alert: QuotaAlert,
  outcome: DeliveryOutcome
): void => {
  const poolId = alert.pool.poolId;
  state.recordDeliveredAlert({
    poolId,
    resetTime: alert.pool.resetTime,
    milestoneHours: alert.milestoneHours,
    headroomPercent: alert.remainingPercentage,
    channels: outcome.results,
    firedAt: alert.triggeredAt,
  });
  recordSupersededMilestones(state, plan, poolId);
};
