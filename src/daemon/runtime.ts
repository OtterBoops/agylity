import { ConfigStore } from '../config/store.js';
import { ConnectRpcQuotaClient } from '../sentry/client.js';
import { SentryStateManager } from '../sentry/state.js';
import { QuotaEvaluator } from '../sentry/evaluator.js';
import type { QuotaClient as IQuotaClient } from '../sentry/models.js';
import { createDaemonNotifier } from '../notify/factory.js';
import type { Notifier } from '../notify/types.js';
import { logger } from '../logs/logger.js';
import { Coordinator } from '../coordinator/index.js';
import { buildNotifierHooks } from './notifierHooks.js';
import { quotaRefreshWindowMs } from './configSync.js';
import type { AgylityDaemonOptions } from './daemon.js';

export interface DaemonRuntimePaths {
  dbPath: string;
  legacyStatePath: string;
}

export interface DaemonRuntime {
  configStore: ConfigStore;
  quotaClient: IQuotaClient;
  sentryState: SentryStateManager;
  sentryEvaluator: QuotaEvaluator;
  coordinator: Coordinator;
  notifier: Notifier;
}

export const buildDaemonRuntime = async (
  options: AgylityDaemonOptions,
  paths: DaemonRuntimePaths
): Promise<DaemonRuntime> => {
  const configStore =
    options.configStore ?? new ConfigStore(options.database ?? paths.dbPath, options.config);

  const resolved = configStore.resolveConfig();

  // Sentry state shares the coordinator's SQLite transaction, so a delivered alert and its
  // milestone dedupe row commit together; a pre-SQLite state.json imports once, ledger empty.
  const sentryState =
    options.sentryState ??
    new SentryStateManager({
      db: configStore.getDatabase(),
      legacyStatePath: paths.legacyStatePath,
    });

  const sentryEvaluator =
    options.sentryEvaluator ??
    new QuotaEvaluator({
      milestoneHours: resolved.quotaMilestoneHours,
      alertThresholdPercent: resolved.quotaAlertThresholdPercent,
    });

  const quotaClient =
    options.quotaClient ??
    new ConnectRpcQuotaClient({
      endpointUrl: resolved.antigravityEndpointUrl,
      csrfToken: resolved.antigravityCsrfToken,
      minRefreshIntervalMs: quotaRefreshWindowMs(resolved.quotaCheckIntervalSeconds),
      logger: options.logger ? options.logger.child('sentry') : logger.child('sentry'),
      overageEnabledProvider: () => configStore.resolveConfig().allowOverage,
    });

  const coordinator =
    options.coordinator ??
    new Coordinator({
      configStore,
      sentryState,
      logger: options.logger ? options.logger.child('coordinator') : logger.child('coordinator'),
    });

  const notifier =
    options.notifier ??
    (await createDaemonNotifier(
      resolved,
      buildNotifierHooks(configStore, quotaClient, coordinator),
      configStore.getDatabase().getMasterKey()
    ));

  // One warning per boot: a ping that can never render is a silent misconfiguration otherwise.
  const pingsPossible =
    resolved.notificationPingsEnabled !== false && resolved.notificationPingEvents.length > 0;
  const unresolvedPing =
    pingsPossible &&
    resolved.destinations.some((destination) => destination.enabled && destination.pingOwner);
  if (unresolvedPing && !resolved.discordOwnerUserId) {
    (options.logger ? options.logger.child('notify') : logger.child('notify')).warn(
      'A notification destination pings the owner but DISCORD_OWNER_USER_ID is unset; mentions are skipped until it is configured.'
    );
  }

  coordinator.setNotifier(notifier);

  return { configStore, quotaClient, sentryState, sentryEvaluator, coordinator, notifier };
};
