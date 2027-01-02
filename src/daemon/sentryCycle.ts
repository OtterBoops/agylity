import type { ConfigStore } from '../config/store.js';
import type { Coordinator } from '../coordinator/index.js';
import { poolGroupOfPoolId } from '../coordinator/models.js';
import type { AgyUpdaterLike } from '../agy/updater.js';
import type { Logger } from '../logs/logger.js';
import type { DeliveryOutcome, Notifier } from '../notify/types.js';
import { notificationKindEnabled } from '../shared/notificationKinds.js';
import type { QuotaAlert, QuotaClient as IQuotaClient, QuotaSnapshot } from '../sentry/models.js';
import type { EarlyResetPool, SentryStateManager } from '../sentry/state.js';
import type { QuotaEvaluator } from '../sentry/evaluator.js';
import {
  buildCreditDropNotice,
  buildEarlyResetNotice,
  formatActiveCreditDropTasks,
  formatPercent,
} from './notices.js';
import {
  deliverQuotaAlert,
  evaluateMilestonePlan,
  recordDeliveredMilestones,
  recordSupersededMilestones,
} from './milestones.js';

export interface SentryWarnState {
  readonly warnedLowQuotaPools: Map<string, string>;
  readonly poolsWithoutResetWindow: Set<string>;
  readonly warnedAgyDrift: Set<string>;
  warnedAuthRequired: boolean;
}

export interface SentryCycleDeps {
  quotaClient: IQuotaClient;
  sentryState: SentryStateManager;
  sentryEvaluator: QuotaEvaluator;
  coordinator: Coordinator;
  configStore: ConfigStore;
  notifier: Notifier;
  logger: Logger;
  agyUpdater: AgyUpdaterLike;
  warnings: SentryWarnState;
  announceEarlyReset: (pools: EarlyResetPool[]) => Promise<void>;
}

export interface EarlyResetDeps {
  logger: Logger;
  sentryState: SentryStateManager;
  notifier: Notifier;
}

export const runProbeCycle = async (deps: SentryCycleDeps): Promise<QuotaAlert[]> => {
  const { quotaClient, sentryState, sentryEvaluator, coordinator, configStore, notifier, logger } =
    deps;
  const { agyUpdater, warnings, announceEarlyReset } = deps;
  let reaped = false;
  try {
    logger.debug('Running scheduled quota evaluation...');
    const snapshots = await quotaClient.fetchQuota();
    const probeSource =
      typeof quotaClient.getLastProbeSource === 'function'
        ? quotaClient.getLastProbeSource()
        : 'connect_rpc';
    const plan = evaluateMilestonePlan(sentryEvaluator, sentryState, snapshots);
    const policies = configStore.resolveConfig().poolGroupPolicies;
    const alerts = plan.alerts.filter(
      (alert) => policies[alert.pool.poolGroup]?.alertsEnabled !== false
    );
    for (const alert of plan.alerts) {
      if (policies[alert.pool.poolGroup]?.alertsEnabled !== false) continue;
      logger.debug(
        'Skipping milestone alert for %s (%sh): pool alerts disabled by policy',
        alert.pool.poolId,
        alert.milestoneHours
      );
      sentryState.recordMilestoneFired(alert.pool.poolId, alert.milestoneHours, alert.triggeredAt);
      recordSupersededMilestones(sentryState, plan, alert.pool.poolId);
    }
    // A refill still unconfirmed leaves the pool on its old cycle, so dispatch reads that.
    const confirmed = plan.confirmedSnapshots ?? snapshots;
    if (plan.earlyResets && plan.earlyResets.length > 0) {
      coordinator.onEarlyQuotaReset(plan.earlyResets);
    }
    if (plan.retiredPools && plan.retiredPools.length > 0) {
      logger.info(
        'Probe no longer reports %s; dropped from pool state and offline fallbacks',
        plan.retiredPools.join(', ')
      );
    }
    await agyUpdater.getVersion();
    warnOnAgyDrift(logger, agyUpdater, coordinator, warnings.warnedAgyDrift);
    coordinator.onQuotaUpdated(confirmed);
    reaped = true;

    await trackRemainingCredits(
      { sentryState, coordinator, configStore, notifier, logger },
      confirmed
    );

    for (const s of confirmed) {
      const poolKey = s.poolId || s.poolGroup;
      if (!s.resetTime) {
        if (!warnings.poolsWithoutResetWindow.has(poolKey)) {
          warnings.poolsWithoutResetWindow.add(poolKey);
          logger.info(
            '%s reports no reset time at %d%% remaining; milestones, pre-reset scheduling and burn kicks stay idle until its window opens',
            s.displayName || s.poolGroup,
            Math.round(s.remainingFraction * 100)
          );
        }
      } else if (warnings.poolsWithoutResetWindow.delete(poolKey)) {
        logger.info(
          '%s window open: resets %s (%s%% remaining)',
          s.displayName || s.poolGroup,
          s.resetTime,
          Math.round(s.remainingFraction * 100)
        );
      }

      const pct = Math.round(s.remainingFraction * 100);
      if (pct <= 10) {
        const resetKey = s.resetTime || 'no-reset';
        if (warnings.warnedLowQuotaPools.get(poolKey) !== resetKey) {
          warnings.warnedLowQuotaPools.set(poolKey, resetKey);
          if (pct === 0) {
            logger.info(
              '%s quota exhausted (0%% remaining); model pool is currently unusable until reset',
              s.displayName || s.poolGroup
            );
          } else {
            logger.info(
              '%s approaching minimum headroom floor (%d%% remaining)',
              s.displayName || s.poolGroup,
              pct
            );
          }
        }
      }
    }

    for (const alert of alerts) {
      logger.warn(
        'Milestone warning: %s reached %sh milestone with %d%% quota remaining',
        alert.pool.displayName || alert.pool.poolId,
        alert.milestoneHours,
        alert.remainingPercentage
      );
      const outcome = await deliverQuotaAlert(notifier, logger, alert);
      if (outcome.delivered || outcome.suppressed) {
        recordDeliveredMilestones(sentryState, plan, alert, outcome);
      } else {
        logger.warn(
          'Quota alert for %s (%sh milestone) could not be delivered; leaving milestone unrecorded for retry',
          alert.pool.displayName || alert.pool.poolId,
          alert.milestoneHours
        );
      }
    }

    if (plan.earlyResets && plan.earlyResets.length > 0) {
      const enabledEarlyResets: EarlyResetPool[] = [];
      for (const pool of plan.earlyResets) {
        const group = poolGroupOfPoolId(pool.poolId) as keyof typeof policies;
        if (policies[group]?.alertsEnabled === false) {
          logger.debug(
            'Skipping early-reset notice for %s: pool alerts disabled by policy',
            pool.poolId
          );
          // Keep the per-cycle dedupe marker without a notice, banner or alert history row.
          sentryState.recordCycleAlert({
            poolId: pool.poolId,
            resetTime: pool.previousResetTime,
            kind: 'early_reset',
            suppressed: true,
          });
          continue;
        }
        enabledEarlyResets.push(pool);
      }
      if (enabledEarlyResets.length > 0) {
        await announceEarlyReset(enabledEarlyResets);
      }
    }

    sentryState.updateProbe(probeSource);
    warnings.warnedAuthRequired = false;
    await sentryState.save();
    return alerts;
  } catch (err: any) {
    if (err?.code === 'AUTH_REQUIRED') {
      if (!warnings.warnedAuthRequired) {
        warnings.warnedAuthRequired = true;
        logger.warn('[Notice] Quota probe paused: %s', err.message);
        await notifyAuthRequired({ configStore, notifier, logger }, err);
      }
      sentryState.updateProbe('auth_required', undefined, {
        authRequired: true,
        authErrorMessage: err?.message,
      });
    } else {
      logger.warn('Quota probe failed; sentry marked unreachable: %s', err?.message ?? err);
      sentryState.updateProbe('unreachable');
    }
    try {
      await sentryState.save();
    } catch (saveErr: any) {
      logger.warn(
        'Could not persist sentry state after probe failure: %s',
        saveErr?.message ?? saveErr
      );
    }
    return [];
  } finally {
    try {
      if (!reaped) {
        coordinator.reapStaleClaims();
      }
    } catch (reapErr: any) {
      logger.warn('Stale claim reaper failed: %s', reapErr?.message ?? reapErr);
    }
  }
};

/** A runner on a different agy build can accept a different id set; say so once per mismatch. */
const warnOnAgyDrift = (
  logger: Logger,
  agyUpdater: AgyUpdaterLike,
  coordinator: Coordinator,
  warnedAgyDrift: Set<string>
): void => {
  const ours = agyUpdater.getCachedVersion();
  if (!ours) return;
  for (const runner of coordinator.listRunners()) {
    const theirs = runner.systemInfo?.agyVersion;
    if (!theirs || theirs === ours) continue;
    const key = `${runner.runnerId}@${theirs}`;
    if (warnedAgyDrift.has(key)) continue;
    warnedAgyDrift.add(key);
    logger.warn(
      'Runner %s reports agy %s while this coordinator runs %s; model availability can differ until they match',
      runner.name || runner.runnerId,
      theirs,
      ours
    );
  }
};

export const announceEarlyResetPools = async (
  deps: EarlyResetDeps,
  pools: EarlyResetPool[]
): Promise<void> => {
  const { logger, sentryState, notifier } = deps;
  const detectedAtMs = Date.now();
  const detectedAt = new Date(detectedAtMs).toISOString();
  const fresh: EarlyResetPool[] = [];
  for (const pool of pools) {
    if (sentryState.hasEarlyResetAlert(pool.poolId, pool.previousResetTime, detectedAtMs)) {
      logger.debug(
        '%s already announced an early reset for the %s cycle within cooldown; skipping the notice',
        pool.displayName || pool.poolId,
        pool.previousResetTime
      );
      continue;
    }
    fresh.push(pool);
    logger.info(
      '%s reset ahead of schedule: %s -> %s remaining before the %s deadline',
      pool.displayName || pool.poolId,
      formatPercent(pool.previousRemainingFraction),
      formatPercent(pool.remainingFraction),
      pool.previousResetTime
    );
  }
  if (fresh.length === 0) return;

  const notice = sentryState.recordEarlyResetNotice(fresh, detectedAt);
  let outcome: DeliveryOutcome = { delivered: false, results: {} };
  try {
    outcome = (await notifier.notifyInfo(buildEarlyResetNotice(fresh, notice.detectedAt))) ?? {
      delivered: true,
      results: {},
    };
  } catch (err: any) {
    logger.warn('Early reset notice delivery failed: %s', err?.message ?? err);
  }

  const suppressedOnly = outcome.suppressed === true && !outcome.delivered;
  for (const pool of fresh) {
    if (outcome.delivered || outcome.suppressed) {
      sentryState.recordCycleAlert({
        poolId: pool.poolId,
        resetTime: pool.previousResetTime,
        kind: 'early_reset',
        headroomPercent: Math.round(pool.remainingFraction * 1000) / 10,
        channels: outcome.results,
        firedAt: notice.detectedAt,
        ...(suppressedOnly ? { suppressed: true } : {}),
      });
    } else {
      logger.warn(
        'Early reset notice for %s could not be delivered; leaving cycle alert unrecorded for retry',
        pool.displayName || pool.poolId
      );
    }
  }
};

// The latch behind warnedAuthRequired makes this one-shot: a probe that succeeds clears it.
const notifyAuthRequired = async (
  deps: { configStore: ConfigStore; notifier: Notifier; logger: Logger },
  err: any
): Promise<void> => {
  const kinds = deps.configStore.resolveConfig().notificationTypes;
  if (!notificationKindEnabled(kinds, 'auth_required')) return;
  try {
    await deps.notifier.notifyInfo({
      kind: 'auth_required',
      title: 'Antigravity CLI authentication required',
      message: err?.message ?? String(err),
    });
  } catch (notifyErr: any) {
    deps.logger.warn('Auth-required notice delivery failed: %s', notifyErr?.message ?? notifyErr);
  }
};

const trackRemainingCredits = async (
  deps: {
    sentryState: SentryStateManager;
    coordinator: Coordinator;
    configStore: ConfigStore;
    notifier: Notifier;
    logger: Logger;
  },
  snapshots: readonly QuotaSnapshot[]
): Promise<void> => {
  const current = snapshots.find(
    (snapshot) =>
      typeof snapshot.remainingCredits === 'number' && Number.isFinite(snapshot.remainingCredits)
  )?.remainingCredits;
  if (typeof current !== 'number') return;

  const previous = deps.sentryState.getLastRemainingCredits();
  if (previous === null) {
    deps.sentryState.setLastRemainingCredits(current);
    return;
  }

  if (current > previous) {
    deps.sentryState.setLastRemainingCredits(current);
    deps.logger.info('AI credits increased: %d -> %d (+%d)', previous, current, current - previous);
    return;
  }

  if (current < previous) {
    const delta = previous - current;
    const activeTasks = deps.coordinator.queue.listTasks({
      statuses: ['executing', 'claimed'],
      limit: 50,
    });
    const activeSummary =
      activeTasks.length > 0
        ? `active tasks: ${formatActiveCreditDropTasks(activeTasks)}`
        : 'no Agylity runner tasks were active';
    deps.logger.warn(
      'AI credits dropped: %d -> %d (-%d; %s)',
      previous,
      current,
      delta,
      activeSummary
    );
    deps.sentryState.setLastRemainingCredits(current);

    const kinds = deps.configStore.resolveConfig().notificationTypes;
    if (!notificationKindEnabled(kinds, 'credit_drop')) return;
    try {
      await deps.notifier.notifyInfo(
        buildCreditDropNotice({
          previous,
          current,
          activeTasks,
        })
      );
    } catch (notifyErr: any) {
      deps.logger.warn('Credit-drop notice delivery failed: %s', notifyErr?.message ?? notifyErr);
    }
  }
};
