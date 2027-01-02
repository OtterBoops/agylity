import http from 'node:http';
import { ConfigStore } from '../config/store.js';
import { AppDatabase } from '../storage/db.js';
import { type ResolvedConfig } from '../config/types.js';
import { SentryStateManager, type EarlyResetPool } from '../sentry/state.js';
import { QuotaEvaluator } from '../sentry/evaluator.js';
import { type QuotaAlert, type QuotaClient as IQuotaClient } from '../sentry/models.js';
import { type Notifier } from '../notify/types.js';
import { LogBuffer } from '../logs/buffer.js';
import { logger, DefaultLogger, type Logger, type LogLevel } from '../logs/logger.js';
import { Coordinator } from '../coordinator/index.js';
import { DynamicModelCatalog } from '../coordinator/catalog.js';
import { PR_POLL_INTERVAL_MS, pollTrackedPrs, type PrPollResult } from '../coordinator/prPoller.js';
import { sharedAgyUpdater, type AgyUpdaterLike } from '../agy/updater.js';
import {
  enqueueConfigSync,
  quotaRefreshWindowMs,
  type ConfigChangeEvent,
  type ConfigSyncDeps,
} from './configSync.js';
import { buildDaemonRuntime } from './runtime.js';
import { announceEarlyResetPools, runProbeCycle, type SentryWarnState } from './sentryCycle.js';
import { settleInFlight, settleWithin } from './settle.js';
import { clampTimerDelayMs } from '../shared/timers.js';

export { quotaRefreshWindowMs };

export interface AgylityDaemonOptions {
  configStore?: ConfigStore;
  config?: Partial<ResolvedConfig>;
  database?: AppDatabase;
  quotaClient?: IQuotaClient;
  sentryState?: SentryStateManager;
  sentryEvaluator?: QuotaEvaluator;
  notifier?: Notifier;
  coordinator?: Coordinator;
  dbPath?: string;
  autoCheckOnStart?: boolean;
  logBuffer?: LogBuffer;
  logger?: Logger;
  agyUpdater?: AgyUpdaterLike;
}

export class AgylityDaemon {
  public readonly configStore: ConfigStore;
  public readonly database: AppDatabase;
  public readonly quotaClient: IQuotaClient;
  public readonly sentryState: SentryStateManager;
  public readonly sentryEvaluator: QuotaEvaluator;
  public readonly notifier: Notifier;
  public readonly coordinator: Coordinator;
  public readonly modelCatalog: DynamicModelCatalog;
  public webServer?: http.Server;
  public readonly logBuffer?: LogBuffer;
  public readonly logger: Logger;
  public agyUpdater: AgyUpdaterLike = sharedAgyUpdater;

  public isRunning = false;
  public isSentryStopped = false;
  public isDbClosed = false;
  public isNotifierShutdown = false;

  private timer: NodeJS.Timeout | null = null;
  private agyUpdateTimer: NodeJS.Timeout | null = null;
  private githubBacklogSyncTimer: NodeJS.Timeout | null = null;
  private prPollTimer: NodeJS.Timeout | null = null;
  private probeInFlight = false;
  private agyUpdateInFlight = false;
  private probeInFlightPromise: Promise<QuotaAlert[]> | null = null;
  private agyUpdateInFlightPromise: Promise<boolean> | null = null;
  private githubBacklogSyncInFlightPromise: Promise<void> | null = null;
  private prPollInFlightPromise: Promise<PrPollResult> | null = null;
  private configSyncChain: Promise<void> = Promise.resolve();
  private webServerStartPromise: Promise<http.Server | undefined> | null = null;
  private shutdownPromise?: Promise<void>;
  private startPromise?: Promise<void>;
  private shutdownRequested = false;
  private readonly autoCheckOnStart: boolean;
  private readonly warnState: SentryWarnState = {
    warnedLowQuotaPools: new Map<string, string>(),
    poolsWithoutResetWindow: new Set<string>(),
    warnedAgyDrift: new Set<string>(),
    warnedAuthRequired: false,
  };

  constructor(
    configStore: ConfigStore,
    quotaClient: IQuotaClient,
    sentryState: SentryStateManager,
    sentryEvaluator: QuotaEvaluator,
    notifier: Notifier,
    autoCheckOnStart = true,
    logBuffer?: LogBuffer,
    loggerInstance?: Logger,
    coordinatorInstance?: Coordinator
  ) {
    this.configStore = configStore;
    this.database = configStore.getDatabase();
    this.quotaClient = quotaClient;
    this.sentryState = sentryState;
    this.sentryEvaluator = sentryEvaluator;
    this.notifier = notifier;
    this.autoCheckOnStart = autoCheckOnStart;
    this.logBuffer = logBuffer;
    this.logger = loggerInstance ?? logger.child('daemon');
    this.modelCatalog = new DynamicModelCatalog({
      logger: this.logger.child('catalog'),
      isUpdateInFlight: () => this.agyUpdateInFlight,
    });
    this.coordinator =
      coordinatorInstance ??
      new Coordinator({
        configStore,
        sentryState,
        notifier,
        modelCatalog: this.modelCatalog,
        logger: this.logger.child('coordinator'),
      });
    this.coordinator.setNotifier(notifier);
    // An injected coordinator arrives without a catalog, so the active one is handed over here.
    this.coordinator.setModelCatalog?.(this.modelCatalog);
    const initialConfig = configStore.resolveConfig();
    if (initialConfig.logLevel) {
      this.applyLogLevel(initialConfig.logLevel);
    }

    this.configStore.on('change', (event: ConfigChangeEvent) => {
      if (this.shutdownRequested) return;
      // Rapid saves must not interleave, so each sync runs after the previous one settles.
      this.configSyncChain = enqueueConfigSync(this.configSyncDeps(), this.configSyncChain, event);
    });
  }

  private configSyncDeps(): ConfigSyncDeps {
    return {
      logger: this.logger,
      applyLogLevel: (level) => this.applyLogLevel(level),
      notifier: this.notifier,
      quotaClient: this.quotaClient,
      sentryEvaluator: this.sentryEvaluator,
      hasSentryTimer: () => this.timer !== null,
      scheduleSentryTimer: (intervalSeconds) => this.scheduleSentryTimer(intervalSeconds),
      scheduleAgyUpdateTimer: (intervalHours) => this.scheduleAgyUpdateTimer(intervalHours),
      scheduleGithubBacklogSyncTimer: (intervalMinutes) =>
        this.scheduleGithubBacklogSyncTimer(intervalMinutes),
    };
  }

  public static async create(options: AgylityDaemonOptions = {}): Promise<AgylityDaemon> {
    const dbPath = options.dbPath ?? process.env.DATABASE_PATH ?? 'data/agylity.db';
    const runtime = await buildDaemonRuntime(options, { dbPath });

    const daemon = new AgylityDaemon(
      runtime.configStore,
      runtime.quotaClient,
      runtime.sentryState,
      runtime.sentryEvaluator,
      runtime.notifier,
      options.autoCheckOnStart ?? true,
      options.logBuffer,
      options.logger,
      runtime.coordinator
    );
    if (options.agyUpdater) {
      daemon.agyUpdater = options.agyUpdater;
    }
    return daemon;
  }

  public start(): Promise<void> {
    if (this.isRunning || this.shutdownPromise) {
      return Promise.resolve();
    }
    this.startPromise ??= this.performStart().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async performStart(): Promise<void> {
    const resolved = this.configStore.resolveConfig();

    await this.sentryState.load();
    if (this.shutdownRequested) {
      return;
    }
    this.logger.info('Sentry persistent state loaded.');

    await this.notifier.initialize();
    if (this.shutdownRequested) {
      await this.notifier.shutdown().catch(() => {});
      return;
    }
    this.logger.info('Active notification adapter initialized (%s).', this.notifier.channelName);

    if (!resolved.coordinatorEnabled) {
      this.logger.info(
        'Coordinator is disabled (coordinatorEnabled=false). Operating in pure Quota Sentry mode.'
      );
    } else {
      this.logger.info('Coordinator is enabled (coordinatorEnabled=true).');
    }

    if (resolved.webUiEnabled) {
      const { startWebServer, closeWebServer } = await import('../web/server.js');
      if (this.shutdownRequested) {
        await this.notifier.shutdown().catch(() => {});
        return;
      }
      const startPromise = startWebServer({
        configStore: this.configStore,
        quotaClient: this.quotaClient,
        sentryState: this.sentryState,
        logBuffer: this.logBuffer,
        notifier: this.notifier,
        coordinator: this.coordinator,
        modelCatalog: this.modelCatalog,
        agyUpdater: this.agyUpdater,
        refreshTrackedPrs: () => this.refreshTrackedPrs(),
        logger: this.logger.child('web'),
        port: resolved.webUiPort,
        host: resolved.webUiHost,
      });
      const trackedStart = startPromise.then(
        (started) => started.server,
        () => undefined
      );
      this.webServerStartPromise = trackedStart;
      let started: Awaited<typeof startPromise>;
      try {
        started = await startPromise;
      } catch (err: unknown) {
        if (this.webServerStartPromise === trackedStart) {
          this.webServerStartPromise = null;
        }
        // A bound port or a refused bind must not leave the notifier's gateway connection open.
        await this.notifier.shutdown().catch(() => {});
        throw err;
      }
      const { server, port, host } = started;
      if (this.webServerStartPromise === trackedStart) {
        this.webServerStartPromise = null;
      }
      if (this.shutdownRequested) {
        await closeWebServer(server).catch(() => {});
        if (this.webServer === server) {
          this.webServer = undefined;
        }
        await this.notifier.shutdown().catch(() => {});
        return;
      }
      this.webServer = server;
      this.logger.info('Web UI active on http://%s:%d', host, port);
    }

    if (resolved.webUiEnabled) {
      // Primed here so /api/health answers from cache instead of spawning on the request path.
      void this.agyUpdater.getVersion();
    }
    this.scheduleAgyUpdateTimer(resolved.agyUpdateIntervalHours);
    this.scheduleGithubBacklogSyncTimer(resolved.githubBacklogSyncIntervalMinutes);
    this.schedulePrPollTimer();

    if (this.autoCheckOnStart) {
      await this.checkQuota().catch((err) => {
        this.logger.warn('Initial quota evaluation warning: %s', err?.message ?? err);
      });
    }

    if (this.shutdownRequested) {
      return;
    }
    const startupConfig = this.configStore.resolveConfig();
    const intervalSeconds = Math.max(15, startupConfig.quotaCheckIntervalSeconds ?? 60);
    this.logger.info('Sentry recurring check scheduled every %d seconds.', intervalSeconds);
    this.scheduleSentryTimer(intervalSeconds);

    this.isRunning = true;
    this.isSentryStopped = false;
    this.isDbClosed = false;
    this.isNotifierShutdown = false;
  }

  public async checkQuota(): Promise<QuotaAlert[]> {
    // One probe at a time: the agy CLI probe must never read an install mid-update.
    if (this.probeInFlight || this.agyUpdateInFlight) {
      this.logger.debug('Skipping quota evaluation; a probe or agy update is already running');
      return [];
    }
    this.probeInFlight = true;
    const probe = this.probeQuota();
    this.probeInFlightPromise = probe;
    try {
      return await probe;
    } finally {
      this.probeInFlight = false;
      this.probeInFlightPromise = null;
    }
  }

  private async probeQuota(): Promise<QuotaAlert[]> {
    return await runProbeCycle({
      quotaClient: this.quotaClient,
      sentryState: this.sentryState,
      sentryEvaluator: this.sentryEvaluator,
      coordinator: this.coordinator,
      configStore: this.configStore,
      notifier: this.notifier,
      logger: this.logger,
      agyUpdater: this.agyUpdater,
      warnings: this.warnState,
      announceEarlyReset: (pools) => this.announceEarlyReset(pools),
    });
  }

  private applyLogLevel(level: LogLevel): void {
    const root = this.logger instanceof DefaultLogger ? this.logger.getRoot() : this.logger;
    root.setLevel(level);
  }

  private scheduleSentryTimer(intervalSeconds: number): void {
    // Shutdown clears timers early, so a scheduling call after the request must never re-arm one.
    if (this.shutdownRequested) return;
    if (this.timer) clearInterval(this.timer);
    const intervalMs = clampTimerDelayMs(intervalSeconds * 1000);
    this.timer = setInterval(() => {
      void this.checkQuota().catch((err) => {
        this.logger.warn('Scheduled quota evaluation warning: %s', err?.message ?? err);
      });
    }, intervalMs);
  }

  private scheduleAgyUpdateTimer(intervalHours: number): void {
    // Shutdown clears timers early, so a scheduling call after the request must never re-arm one.
    if (this.shutdownRequested) return;
    if (this.agyUpdateTimer) {
      clearInterval(this.agyUpdateTimer);
      this.agyUpdateTimer = null;
    }
    if (intervalHours <= 0) {
      this.logger.info('Periodic agy update disabled (agyUpdateIntervalHours=0)');
      return;
    }
    const intervalMs = clampTimerDelayMs(intervalHours * 3600 * 1000);
    this.agyUpdateTimer = setInterval(() => {
      void this.runScheduledAgyUpdate();
    }, intervalMs);
    this.agyUpdateTimer.unref();
    this.logger.info('Periodic agy update scheduled every %sh', intervalHours);
  }

  private scheduleGithubBacklogSyncTimer(intervalMinutes: number): void {
    // Shutdown clears timers early, so a scheduling call after the request must never re-arm one.
    if (this.shutdownRequested) return;
    if (this.githubBacklogSyncTimer) {
      clearInterval(this.githubBacklogSyncTimer);
      this.githubBacklogSyncTimer = null;
    }
    if (intervalMinutes <= 0) {
      this.logger.info(
        'Periodic GitHub backlog sync disabled (githubBacklogSyncIntervalMinutes=0)'
      );
      return;
    }
    const intervalMs = clampTimerDelayMs(intervalMinutes * 60 * 1000);
    this.githubBacklogSyncTimer = setInterval(() => {
      void this.runScheduledGithubBacklogSync();
    }, intervalMs);
    this.githubBacklogSyncTimer.unref();
    this.logger.info('Periodic GitHub backlog sync scheduled every %dm', intervalMinutes);
  }

  public async runScheduledGithubBacklogSync(): Promise<void> {
    if (this.shutdownRequested || this.githubBacklogSyncInFlightPromise) return;
    const sync = (async () => {
      try {
        const { syncGithubBacklog } = await import('../web/controllers/backlog.js');
        await syncGithubBacklog({
          configStore: this.configStore,
          coordinator: this.coordinator,
          logger: this.logger.child('backlog-sync'),
        });
      } catch (err: any) {
        this.logger.warn('Scheduled GitHub backlog sync failed: %s', err?.message ?? err);
      }
    })();
    this.githubBacklogSyncInFlightPromise = sync;
    try {
      await sync;
    } finally {
      if (this.githubBacklogSyncInFlightPromise === sync) {
        this.githubBacklogSyncInFlightPromise = null;
      }
    }
  }

  private schedulePrPollTimer(): void {
    if (this.shutdownRequested) return;
    if (this.prPollTimer) {
      clearInterval(this.prPollTimer);
      this.prPollTimer = null;
    }
    this.prPollTimer = setInterval(() => {
      void this.runScheduledPrPoll();
    }, PR_POLL_INTERVAL_MS);
    this.prPollTimer.unref();
  }

  public async runScheduledPrPoll(): Promise<void> {
    if (this.shutdownRequested || this.prPollInFlightPromise) return;
    await this.refreshTrackedPrs();
  }

  public async refreshTrackedPrs(): Promise<PrPollResult> {
    if (this.shutdownRequested) {
      return {
        skipped: true,
        pruned: 0,
        polled: 0,
        healed: 0,
        failedRepos: [],
      };
    }
    if (this.prPollInFlightPromise) {
      return await this.prPollInFlightPromise;
    }
    const poll = (async (): Promise<PrPollResult> => {
      try {
        return await pollTrackedPrs({
          configStore: this.configStore,
          coordinator: this.coordinator,
          logger: this.logger.child('pr-poller'),
        });
      } catch (err: any) {
        this.logger.warn('Scheduled PR poll failed: %s', err?.message ?? err);
        return {
          skipped: true,
          pruned: 0,
          polled: 0,
          healed: 0,
          failedRepos: [],
        };
      }
    })();
    this.prPollInFlightPromise = poll;
    try {
      return await poll;
    } finally {
      if (this.prPollInFlightPromise === poll) {
        this.prPollInFlightPromise = null;
      }
    }
  }

  /** Idle-only: a probe or an in-flight refresh already owns the binary, so this tick is skipped. */
  public async runScheduledAgyUpdate(): Promise<boolean> {
    if (this.probeInFlight || this.agyUpdateInFlight) {
      this.logger.debug('Skipping scheduled agy update; a probe or update is already running');
      return false;
    }
    this.agyUpdateInFlight = true;
    const update = this.runAgyUpdate();
    this.agyUpdateInFlightPromise = update;
    try {
      return await update;
    } finally {
      this.agyUpdateInFlight = false;
      this.agyUpdateInFlightPromise = null;
    }
  }

  private async runAgyUpdate(): Promise<boolean> {
    try {
      // Tear down any persistent `agy acp` probe before replacing the binary (releases Windows
      // file locks and ensures the next probe spawns the updated binary).
      await this.quotaClient.close?.();
      const result = await this.agyUpdater.update();
      return !result.error;
    } catch (err: any) {
      this.logger.warn('Scheduled agy update failed: %s', err?.message ?? err);
      return false;
    }
  }

  private async announceEarlyReset(pools: EarlyResetPool[]): Promise<void> {
    await announceEarlyResetPools(
      { logger: this.logger, sentryState: this.sentryState, notifier: this.notifier },
      pools
    );
  }

  public shutdown(): Promise<void> {
    this.shutdownPromise ??= this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    this.shutdownRequested = true;
    if (!this.isRunning && this.isDbClosed) {
      return;
    }

    this.logger.info('Initiating graceful daemon shutdown...');

    // Timers stop before any await: a queued sync must not be able to re-arm them.
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.agyUpdateTimer) {
      clearInterval(this.agyUpdateTimer);
      this.agyUpdateTimer = null;
    }
    if (this.githubBacklogSyncTimer) {
      clearInterval(this.githubBacklogSyncTimer);
      this.githubBacklogSyncTimer = null;
    }
    if (this.prPollTimer) {
      clearInterval(this.prPollTimer);
      this.prPollTimer = null;
    }
    this.isSentryStopped = true;

    // Stop accepting and drain HTTP requests first so late requests cannot re-spawn ACP probes or
    // invoke a shut-down notifier.
    let serverToClose = this.webServer;
    if (this.webServerStartPromise) {
      const pendingStart = this.webServerStartPromise;
      this.webServerStartPromise = null;
      try {
        const startedServer = await pendingStart;
        if (startedServer && !serverToClose) {
          serverToClose = startedServer;
        }
      } catch {}
    }
    serverToClose ??= this.webServer;

    if (serverToClose) {
      try {
        const { closeWebServer } = await import('../web/server.js');
        await closeWebServer(serverToClose);
        this.logger.info('Web server stopped cleanly.');
      } catch (err) {
        this.logger.error('Web server shutdown error:', err);
      }
      this.webServer = undefined;
    }

    // A queued config sync may still append work, so it drains under the shutdown deadline.
    await settleWithin(this.configSyncChain);

    // An in-flight probe still writes through the live connection.
    await settleInFlight([
      this.probeInFlightPromise,
      this.agyUpdateInFlightPromise,
      this.githubBacklogSyncInFlightPromise,
      this.prPollInFlightPromise,
    ]);

    try {
      await this.quotaClient.close?.();
    } catch (err) {
      this.logger.error('Quota client close error:', err);
    }

    if (!this.isNotifierShutdown) {
      try {
        await this.notifier.shutdown();
        this.logger.info('Notification adapter shut down cleanly.');
      } catch (err) {
        this.logger.error('Notification shutdown error:', err);
      }
      this.isNotifierShutdown = true;
    }

    if (!this.isDbClosed) {
      try {
        this.configStore.close();
        this.logger.info('Database connection closed cleanly.');
      } catch (err) {
        this.logger.error('Database close error:', err);
      }
      this.isDbClosed = true;
    }

    this.isRunning = false;
  }

  public async stop(): Promise<void> {
    return this.shutdown();
  }
}

export const createDaemon = async (options: AgylityDaemonOptions = {}): Promise<AgylityDaemon> =>
  AgylityDaemon.create(options);

export const startDaemon = async (options: AgylityDaemonOptions = {}): Promise<AgylityDaemon> => {
  const daemon = await AgylityDaemon.create(options);
  await daemon.start();
  return daemon;
};

export const stopDaemon = async (daemon: AgylityDaemon): Promise<void> => {
  await daemon.shutdown();
};
