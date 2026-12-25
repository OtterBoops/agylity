import type { ResolvedConfig } from '../config/types.js';
import type { Logger, LogLevel } from '../logs/logger.js';
import type { Notifier } from '../notify/types.js';
import type { QuotaEvaluator } from '../sentry/evaluator.js';
import type { QuotaClient as IQuotaClient } from '../sentry/models.js';

// Two seconds inside the tick, so a timer that fires a millisecond early still finds its own probe
// in the cache instead of spawning a second `agy` for the same window.
export const quotaRefreshWindowMs = (intervalSeconds: number | undefined): number =>
  Math.max(3000, Math.max(15, intervalSeconds ?? 60) * 1000 - 2000);

export interface ConfigChangeEvent {
  key: string;
  resolvedConfig: ResolvedConfig;
}

export interface ConfigSyncDeps {
  logger: Logger;
  applyLogLevel: (level: LogLevel) => void;
  notifier: Notifier;
  quotaClient: IQuotaClient;
  sentryEvaluator: QuotaEvaluator;
  hasSentryTimer: () => boolean;
  scheduleSentryTimer: (intervalSeconds: number) => void;
  scheduleAgyUpdateTimer: (intervalHours: number) => void;
  scheduleGithubBacklogSyncTimer: (intervalMinutes: number) => void;
}

const syncComponent = async (
  logger: Logger,
  name: string,
  step: () => void | Promise<void>
): Promise<void> => {
  try {
    await step();
  } catch (err: any) {
    logger.error('Error syncing %s with updated configuration: %s', name, err?.message ?? err);
  }
};

export const enqueueConfigSync = (
  deps: ConfigSyncDeps,
  previous: Promise<void>,
  { key, resolvedConfig }: ConfigChangeEvent
): Promise<void> =>
  previous
    .then(async () => {
      deps.logger.info('Configuration update detected, syncing active components...');
      if (resolvedConfig.logLevel) {
        deps.applyLogLevel(resolvedConfig.logLevel);
      }
      await syncComponent(deps.logger, 'notification adapter', () =>
        deps.notifier.updateConfig?.(resolvedConfig)
      );
      await syncComponent(deps.logger, 'quota client', () =>
        deps.quotaClient.updateConfig?.({
          ...resolvedConfig,
          minRefreshIntervalMs: quotaRefreshWindowMs(resolvedConfig.quotaCheckIntervalSeconds),
        })
      );
      await syncComponent(deps.logger, 'sentry evaluator', () =>
        deps.sentryEvaluator.updateConfig?.({
          milestoneHours: resolvedConfig.quotaMilestoneHours,
          alertThresholdPercent: resolvedConfig.quotaAlertThresholdPercent,
        })
      );
      await syncComponent(deps.logger, 'sentry timer', () => {
        if (
          deps.hasSentryTimer() &&
          resolvedConfig.quotaCheckIntervalSeconds &&
          (key === 'quotaCheckIntervalSeconds' || key === '*')
        ) {
          const newIntervalSeconds = Math.max(15, resolvedConfig.quotaCheckIntervalSeconds);
          deps.logger.info('Rescheduling quota sentry timer to %ds interval', newIntervalSeconds);
          deps.scheduleSentryTimer(newIntervalSeconds);
        }
      });
      await syncComponent(deps.logger, 'agy update timer', () => {
        if (key === 'agyUpdateIntervalHours' || key === '*') {
          deps.scheduleAgyUpdateTimer(resolvedConfig.agyUpdateIntervalHours);
        }
      });
      await syncComponent(deps.logger, 'github backlog sync timer', () => {
        if (key === 'githubBacklogSyncIntervalMinutes' || key === '*') {
          deps.scheduleGithubBacklogSyncTimer(resolvedConfig.githubBacklogSyncIntervalMinutes);
        }
      });
    })
    .catch((err: any) => {
      deps.logger.error('Configuration sync failed: %s', err?.message ?? err);
    });
