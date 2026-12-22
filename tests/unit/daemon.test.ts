import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { createMemorySink, makeTempDir } from '../e2e/harness/index.js';
import { SentryStateManager, type EarlyResetPool } from '../../src/sentry/state.js';
import { ConnectRpcQuotaClient } from '../../src/sentry/client.js';
import { buildInfoNoticeEmbed } from '../../src/shared/embeds/index.js';
import type {
  QuotaAlert,
  DeliveryOutcome,
  DispatchStatusUpdate,
  InfoNotice,
  Notifier,
} from '../../src/notify/types.js';
import type { QuotaClient, QuotaSnapshot } from '../../src/sentry/models.js';
import { createLogger, logger, type Logger } from '../../src/logs/logger.js';
import { createDaemon, startDaemon, stopDaemon } from '../../src/index.js';
import { quotaRefreshWindowMs } from '../../src/daemon/daemon.js';

/** Console is logging now, so tests carry their own no-op notifier base. */
class NotifierStub implements Notifier {
  readonly channelName = 'stub';
  public initialized = false;
  async initialize(): Promise<void> {
    this.initialized = true;
  }
  async notifyQuotaAlert(_alert: QuotaAlert): Promise<DeliveryOutcome> {
    void _alert;
    return { delivered: true, results: {} };
  }
  async notifyDispatchStatus(_status: DispatchStatusUpdate): Promise<void> {
    void _status;
  }
  async notifyInfo(_notice: InfoNotice): Promise<DeliveryOutcome | void> {
    void _notice;
    return { delivered: true, results: {} };
  }
  async shutdown(): Promise<void> {}
}

describe('Unit Tests: Daemon Lifecycle & Packaging (Milestone 6)', () => {
  describe('1. Subsystem Instantiation & Wiring', () => {
    it('applies explicit createDaemon() options to the config the subsystems read', async () => {
      const { dir, cleanup } = makeTempDir('daemon_init_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const daemon = await createDaemon({
        dbPath,
        statePath,
        autoCheckOnStart: false,
        config: {
          webUiEnabled: false,
          quotaCheckIntervalSeconds: 60,
        },
      });

      // The declared types already guarantee the wiring; what matters is that the explicit
      // options reached the store every subsystem resolves from.
      const resolved = daemon.configStore.resolveConfig();
      assert.equal(resolved.quotaCheckIntervalSeconds, 60);
      assert.equal(resolved.webUiEnabled, false);

      await daemon.shutdown();
      cleanup();
    });
  });

  describe('2. Startup Lifecycle & Quota Evaluation', () => {
    it('initializes notifier, loads state, and triggers initial quota check on start()', async () => {
      const { dir, cleanup } = makeTempDir('daemon_start_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const notifiedAlerts: QuotaAlert[] = [];
      class MockNotifier extends NotifierStub {
        override async notifyQuotaAlert(alert: QuotaAlert): Promise<DeliveryOutcome> {
          notifiedAlerts.push(alert);
          return { delivered: true, results: {} };
        }
      }

      const mockNotifier = new MockNotifier();

      // Mock quota client returning snapshot crossing 12h milestone with 60% headroom
      const now = Date.now();
      const mockClient = {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [
            {
              poolId: 'claude',
              poolGroup: 'claude' as const,
              displayName: 'Claude 3.5 Sonnet',
              remainingFraction: 0.6,
              resetTime: new Date(now + 10 * 3600 * 1000).toISOString(), // 10h remaining <= 12h milestone
              hoursUntilReset: 10,
              models: ['claude-3-5-sonnet'],
            },
          ];
        },
      };

      const daemon = await createDaemon({
        dbPath,
        statePath,
        quotaClient: mockClient,
        notifier: mockNotifier,
        autoCheckOnStart: true,
        config: {
          quotaMilestoneHours: [48, 24, 12],
          quotaAlertThresholdPercent: 25,
          webUiEnabled: false,
          poolGroupPolicies: {
            gemini: { alertsEnabled: true, dispatchEnabled: true },
            claude: { alertsEnabled: true, dispatchEnabled: false },
          },
        },
      });

      await daemon.start();
      assert.equal(daemon.isRunning, true);
      assert.equal(mockNotifier.initialized, true);
      assert.equal(notifiedAlerts.length, 1);
      assert.equal(notifiedAlerts[0]?.pool.poolId, 'claude');
      assert.equal(notifiedAlerts[0]?.milestoneHours, 12);

      await daemon.shutdown();
      cleanup();
    });

    it('handles quota client errors gracefully without crashing or throwing', async () => {
      const { dir, cleanup } = makeTempDir('daemon_err_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const failingClient = new ConnectRpcQuotaClient({
        fetchFn: async () => {
          throw new Error('Connect-RPC connection reset by peer');
        },
        enableCli: false,
        enableProcessDiscovery: false,
      });

      const daemon = await createDaemon({
        dbPath,
        statePath,
        quotaClient: failingClient,
        autoCheckOnStart: true,
      });

      // Starting with a failing quota probe should not throw
      await daemon.start();
      assert.equal(daemon.isRunning, true);

      // Verify probe state recorded as unreachable
      const state = daemon.sentryState.getState();
      assert.equal(state.lastProbeSource, 'unreachable');

      await daemon.shutdown();
      cleanup();
    });

    it('re-resolves quotaCheckIntervalSeconds after the startup quota check', async () => {
      const { dir, cleanup } = makeTempDir('daemon_start_interval_');
      let checks = 0;
      const refs: { daemon?: Awaited<ReturnType<typeof createDaemon>> } = {};
      const quotaClient = {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          checks += 1;
          refs.daemon!.configStore.setOverride('quotaCheckIntervalSeconds', 45);
          return [];
        },
      };

      const daemon = await createDaemon({
        dbPath: path.join(dir, 'test.db'),
        statePath: path.join(dir, 'state.json'),
        quotaClient,
        notifier: new NotifierStub(),
        autoCheckOnStart: true,
        logger: quietAgyLogger(),
        config: {
          webUiEnabled: false,
          quotaCheckIntervalSeconds: 120,
          agyUpdateIntervalHours: 0,
        },
      });
      refs.daemon = daemon;

      try {
        await daemon.start();
        assert.equal(checks, 1);
        assert.equal((daemon as any).timer._idleTimeout, 45_000);
      } finally {
        await daemon.shutdown();
        cleanup();
      }
    });
  });

  it('applies the configured logLevel to the root logger so unrelated namespaces inherit it', async () => {
    const { dir, cleanup } = makeTempDir('daemon_loglevel_');
    const dbPath = path.join(dir, 'test.db');
    const statePath = path.join(dir, 'state.json');

    const daemon = await createDaemon({
      dbPath,
      statePath,
      autoCheckOnStart: false,
      config: {
        webUiEnabled: false,
        logLevel: 'debug',
      },
    });

    // Subsystems (notify, coordinator) build loggers from the root singleton, not the daemon child.
    assert.equal(logger.child('notify:webhook').getLevel(), 'debug');
    assert.equal(daemon.logger.getLevel(), 'debug');

    await daemon.shutdown();
    cleanup();
  });

  describe('3. Decoupled Web UI Lifecycle Integration', () => {
    it('spawns web server when webUiEnabled is true and binds ephemeral port', async () => {
      const { dir, cleanup } = makeTempDir('daemon_web_on_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const daemon = await createDaemon({
        dbPath,
        statePath,
        autoCheckOnStart: false,
        config: {
          webUiEnabled: true,
          webUiPort: 0,
          webUiHost: '127.0.0.1',
        },
      });

      await daemon.start();
      assert.ok(daemon.webServer instanceof http.Server);
      const addr = daemon.webServer.address() as net.AddressInfo;
      assert.ok(addr.port > 0);

      await daemon.shutdown();
      assert.equal(daemon.webServer, undefined);
      cleanup();
    });

    it('leaves no initialized notifier behind when the web server cannot bind', async () => {
      const { dir, cleanup } = makeTempDir('daemon_web_fail_');
      const blocker = net.createServer();
      await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
      const takenPort = (blocker.address() as net.AddressInfo).port;

      const notifier = new NotifierStub();
      let shutdowns = 0;
      notifier.shutdown = async () => {
        shutdowns += 1;
        notifier.initialized = false;
      };

      const daemon = await createDaemon({
        dbPath: path.join(dir, 'test.db'),
        statePath: path.join(dir, 'state.json'),
        autoCheckOnStart: false,
        notifier,
        config: {
          webUiEnabled: true,
          webUiPort: takenPort,
          webUiHost: '127.0.0.1',
        },
      });

      try {
        await assert.rejects(() => daemon.start(), /EADDRINUSE/);
        assert.equal(notifier.initialized, false);
        assert.equal(shutdowns, 1);
      } finally {
        await daemon.shutdown().catch(() => {});
        await new Promise<void>((r) => blocker.close(() => r()));
        cleanup();
      }
    });

    it('leaves webServer undefined when webUiEnabled is false (Zero-Overhead)', async () => {
      const { dir, cleanup } = makeTempDir('daemon_web_off_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const daemon = await createDaemon({
        dbPath,
        statePath,
        autoCheckOnStart: false,
        config: {
          webUiEnabled: false,
        },
      });

      await daemon.start();
      assert.equal(daemon.webServer, undefined);

      await daemon.shutdown();
      cleanup();
    });
  });

  describe('4. Graceful Teardown & Idempotency', () => {
    it('shuts down all subsystems in strict graceful sequence', async () => {
      const { dir, cleanup } = makeTempDir('daemon_shutdown_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      let notifierShutdownCalled = false;
      class TrackedNotifier extends NotifierStub {
        override async shutdown(): Promise<void> {
          notifierShutdownCalled = true;
          await super.shutdown?.();
        }
      }

      const trackedNotifier = new TrackedNotifier();

      const daemon = await startDaemon({
        dbPath,
        statePath,
        notifier: trackedNotifier,
        autoCheckOnStart: false,
        config: {
          webUiEnabled: false,
          quotaCheckIntervalSeconds: 300,
        },
      });

      assert.equal(daemon.isRunning, true);

      // Execute shutdown
      await stopDaemon(daemon);

      assert.equal(daemon.isRunning, false);
      assert.equal(daemon.isSentryStopped, true);
      assert.equal(daemon.isNotifierShutdown, true);
      assert.equal(notifierShutdownCalled, true);
      assert.equal(daemon.isDbClosed, true);

      cleanup();
    });

    it('handles idempotent shutdown() without errors or double-close exceptions', async () => {
      const { dir, cleanup } = makeTempDir('daemon_idempotent_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const daemon = await startDaemon({
        dbPath,
        statePath,
        autoCheckOnStart: false,
        config: {
          webUiEnabled: false,
        },
      });

      // Call shutdown 3 times consecutively
      await daemon.shutdown();
      await daemon.shutdown();
      await daemon.shutdown();

      assert.equal(daemon.isRunning, false);
      assert.equal(daemon.isDbClosed, true);

      cleanup();
    });

    it('dynamically reschedules sentry timer when quotaCheckIntervalSeconds override changes', async () => {
      const { dir, cleanup } = makeTempDir('daemon_resched_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const daemon = await startDaemon({
        dbPath,
        statePath,
        autoCheckOnStart: false,
        config: {
          webUiEnabled: false,
          quotaCheckIntervalSeconds: 120,
        },
      });

      const memory = createMemorySink();
      const detach = logger.addSink(memory.sink);

      try {
        assert.equal(daemon.isRunning, true);

        // Mutate interval override to 45 seconds
        daemon.configStore.setOverride('quotaCheckIntervalSeconds', 45);
        await new Promise((r) => setTimeout(r, 50));

        assert.equal(daemon.configStore.resolveConfig().quotaCheckIntervalSeconds, 45);
        assert.ok(
          memory.records.some((record) =>
            record.formatted.includes('Rescheduling quota sentry timer to 45s interval')
          ),
          'a live interval override must re-arm the running sentry timer without a restart'
        );
      } finally {
        detach();
        await daemon.shutdown();
        cleanup();
      }
    });

    it('derives ConnectRpcQuotaClient minRefreshIntervalMs from quotaCheckIntervalSeconds', async () => {
      const { dir, cleanup } = makeTempDir('daemon_quota_refresh_window_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const daemon = await createDaemon({
        dbPath,
        statePath,
        autoCheckOnStart: false,
        logger: quietAgyLogger(),
        config: {
          webUiEnabled: false,
          quotaCheckIntervalSeconds: 120,
        },
      });

      try {
        assert.equal((daemon.quotaClient as any).minRefreshIntervalMs, quotaRefreshWindowMs(120));
        assert.equal((daemon.quotaClient as any).minRefreshIntervalMs, 118000);

        daemon.configStore.setOverride('quotaCheckIntervalSeconds', 60);
        await settle();

        assert.equal((daemon.quotaClient as any).minRefreshIntervalMs, quotaRefreshWindowMs(60));
        assert.equal((daemon.quotaClient as any).minRefreshIntervalMs, 58000);
      } finally {
        await daemon.shutdown();
        cleanup();
      }
    });
  });

  describe('Premature quota reset detection', () => {
    it('notifies once and records the notice when a used pool refills before its deadline', async () => {
      const { dir, cleanup } = makeTempDir('daemon_early_reset_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const now = Date.now();
      const resetTime = new Date(now + 100 * 3600 * 1000).toISOString();

      // Prior usage on the same deadline: 25% left with 100h still to go.
      const sentryState = new SentryStateManager(statePath);
      sentryState.setState({
        version: 1,
        lastProbeAt: new Date(now).toISOString(),
        lastProbeSource: 'connect_rpc',
        pools: {
          claude: {
            resetTime,
            remainingFraction: 0.25,
            firedMilestones: ['48h', '24h', '12h'],
            lastAlertSentAt: null,
          },
        },
      });

      const notices: InfoNotice[] = [];
      const alerts: QuotaAlert[] = [];
      class RecordingNotifier extends NotifierStub {
        override async notifyInfo(notice: InfoNotice): Promise<void> {
          notices.push(notice);
        }
        override async notifyQuotaAlert(alert: QuotaAlert): Promise<DeliveryOutcome> {
          alerts.push(alert);
          return { delivered: true, results: {} };
        }
      }

      const mockClient = {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [
            {
              poolId: 'claude',
              poolGroup: 'claude' as const,
              displayName: 'Claude Pool',
              remainingFraction: 0.98,
              resetTime,
              hoursUntilReset: 100,
              models: ['claude-3-5-sonnet'],
            },
          ];
        },
      };

      const daemon = await createDaemon({
        dbPath,
        statePath,
        quotaClient: mockClient,
        notifier: new RecordingNotifier(),
        sentryState,
        autoCheckOnStart: false,
        config: {
          quotaMilestoneHours: [48, 24, 12],
          quotaAlertThresholdPercent: 25,
          webUiEnabled: false,
          poolGroupPolicies: {
            gemini: { alertsEnabled: true, dispatchEnabled: true },
            claude: { alertsEnabled: true, dispatchEnabled: false },
          },
        },
      });

      try {
        await daemon.checkQuota();
        await daemon.checkQuota();
        assert.equal(notices.length, 0, 'an unconfirmed refill must not announce a reset');

        await daemon.checkQuota();

        assert.equal(alerts.length, 0);
        assert.equal(notices.length, 1);
        assert.equal(notices[0]?.title, 'Quota reset early');
        assert.match(notices[0]?.message ?? '', /Claude Pool/);

        const notice = daemon.sentryState.getState().earlyResetNotice;
        assert.ok(notice);
        assert.equal(daemon.sentryState.listAlertEvents().events.length, 1);
        assert.equal(notice.pools.length, 1);
        assert.equal(notice.pools[0]?.poolId, 'claude');
        assert.equal(notice.pools[0]?.displayName, 'Claude Pool');
        assert.equal(notice.pools[0]?.previousRemainingFraction, 0.25);
        assert.equal(notice.pools[0]?.remainingFraction, 0.98);
        assert.equal(notice.pools[0]?.previousResetTime, resetTime);
        assert.equal(notice.pools[0]?.resetTime, resetTime);
      } finally {
        await daemon.shutdown();
        cleanup();
      }
    });

    it('suppresses early-reset notices for a pool whose alerts are disabled by policy', async () => {
      const { dir, cleanup } = makeTempDir('daemon_early_reset_disabled_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const now = Date.now();
      const resetTime = new Date(now + 100 * 3600 * 1000).toISOString();

      const sentryState = new SentryStateManager(statePath);
      sentryState.setState({
        version: 1,
        lastProbeAt: new Date(now).toISOString(),
        lastProbeSource: 'connect_rpc',
        pools: {
          claude: {
            resetTime,
            remainingFraction: 0.25,
            firedMilestones: ['48h', '24h', '12h'],
            lastAlertSentAt: null,
          },
        },
      });

      const notices: InfoNotice[] = [];
      class RecordingNotifier extends NotifierStub {
        override async notifyInfo(notice: InfoNotice): Promise<void> {
          notices.push(notice);
        }
      }

      let remainingFraction = 1;
      const daemon = await createDaemon({
        dbPath,
        statePath,
        quotaClient: {
          async fetchQuota(): Promise<QuotaSnapshot[]> {
            return [
              {
                poolId: 'claude',
                poolGroup: 'claude' as const,
                displayName: 'Claude Pool',
                remainingFraction,
                resetTime,
                hoursUntilReset: 100,
                models: ['claude-3-5-sonnet'],
              },
            ];
          },
        },
        notifier: new RecordingNotifier(),
        sentryState,
        autoCheckOnStart: false,
        config: {
          quotaMilestoneHours: [48, 24, 12],
          quotaAlertThresholdPercent: 25,
          webUiEnabled: false,
          poolGroupPolicies: {
            gemini: { alertsEnabled: true, dispatchEnabled: true },
            claude: { alertsEnabled: false, dispatchEnabled: false },
          },
        },
      });

      const resetCalls: number[] = [];
      const coordinator = daemon.coordinator;
      const earlyResetHook = coordinator.onEarlyQuotaReset.bind(coordinator);
      coordinator.onEarlyQuotaReset = (pools) => {
        resetCalls.push(pools.length);
        earlyResetHook(pools);
      };

      try {
        await daemon.checkQuota();
        await daemon.checkQuota();
        await daemon.checkQuota();

        assert.equal(notices.length, 0, 'disabled pool alerts must silence early-reset notices');
        assert.equal(daemon.sentryState.getState().earlyResetNotice ?? null, null);
        assert.equal(daemon.sentryState.hasEarlyResetAlert('claude', resetTime), true);
        assert.equal(daemon.sentryState.listAlertEvents().events.length, 0);
        assert.deepEqual(resetCalls, [1]);

        // The marker keeps the dedupe across a later flap without ever entering alert history.
        remainingFraction = 0.43;
        await daemon.checkQuota();
        remainingFraction = 1;
        for (let i = 0; i < 4; i += 1) {
          await daemon.checkQuota();
        }
        assert.equal(notices.length, 0);
        assert.equal(daemon.sentryState.listAlertEvents().events.length, 0);
        assert.equal(daemon.sentryState.hasEarlyResetAlert('claude', resetTime), true);
        assert.deepEqual(resetCalls, [1]);
      } finally {
        await daemon.shutdown();
        cleanup();
      }
    });

    it('resolves early-reset pool aliases against the canonical pool policy', async () => {
      const { dir, cleanup } = makeTempDir('daemon_early_reset_alias_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');
      const poolId = '3p:p1';

      const now = Date.now();
      const resetTime = new Date(now + 100 * 3600 * 1000).toISOString();

      const sentryState = new SentryStateManager(statePath);
      sentryState.setState({
        version: 1,
        lastProbeAt: new Date(now).toISOString(),
        lastProbeSource: 'connect_rpc',
        pools: {
          [poolId]: {
            resetTime,
            remainingFraction: 0.25,
            firedMilestones: ['48h', '24h', '12h'],
            lastAlertSentAt: null,
          },
        },
      });

      const notices: InfoNotice[] = [];
      class RecordingNotifier extends NotifierStub {
        override async notifyInfo(notice: InfoNotice): Promise<void> {
          notices.push(notice);
        }
      }

      const daemon = await createDaemon({
        dbPath,
        statePath,
        quotaClient: {
          async fetchQuota(): Promise<QuotaSnapshot[]> {
            return [
              {
                poolId,
                poolGroup: 'claude' as const,
                displayName: 'Claude Pool',
                remainingFraction: 0.98,
                resetTime,
                hoursUntilReset: 100,
                models: ['claude-3-5-sonnet'],
              },
            ];
          },
        },
        notifier: new RecordingNotifier(),
        sentryState,
        autoCheckOnStart: false,
        config: {
          quotaMilestoneHours: [48, 24, 12],
          quotaAlertThresholdPercent: 25,
          webUiEnabled: false,
          poolGroupPolicies: {
            gemini: { alertsEnabled: true, dispatchEnabled: true },
            claude: { alertsEnabled: false, dispatchEnabled: false },
          },
        },
      });

      try {
        await daemon.checkQuota();
        await daemon.checkQuota();
        await daemon.checkQuota();

        assert.equal(
          notices.length,
          0,
          'legacy pool aliases must honour the policy of their group'
        );
        assert.equal(daemon.sentryState.hasEarlyResetAlert(poolId, resetTime), true);
        assert.equal(daemon.sentryState.listAlertEvents().events.length, 0);
      } finally {
        await daemon.shutdown();
        cleanup();
      }
    });

    it('keeps dispatch on the confirmed quota until the refill repeats', async () => {
      const { dir, cleanup } = makeTempDir('daemon_early_reset_held_');
      const statePath = path.join(dir, 'state.json');

      const now = Date.now();
      const resetTime = new Date(now + 100 * 3600 * 1000).toISOString();

      const sentryState = new SentryStateManager(statePath);
      sentryState.setState({
        version: 1,
        lastProbeAt: new Date(now).toISOString(),
        lastProbeSource: 'connect_rpc',
        pools: {
          claude: {
            resetTime,
            remainingFraction: 0.25,
            firedMilestones: ['48h', '24h', '12h'],
            lastAlertSentAt: null,
          },
        },
      });

      const notices: InfoNotice[] = [];
      class RecordingNotifier extends NotifierStub {
        override async notifyInfo(notice: InfoNotice): Promise<DeliveryOutcome> {
          notices.push(notice);
          return { delivered: true, results: { discord: { success: true } } };
        }
      }

      const spikedResetTime = new Date(now + 168 * 3600 * 1000).toISOString();
      const daemon = await createDaemon({
        dbPath: path.join(dir, 'test.db'),
        statePath,
        sentryState,
        quotaClient: {
          async fetchQuota(): Promise<QuotaSnapshot[]> {
            const weekly = {
              bucketId: '3p-weekly',
              displayName: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 0.98,
              resetTime: spikedResetTime,
              hoursUntilReset: 168,
            };
            return [
              {
                poolId: 'claude',
                poolGroup: 'claude' as const,
                displayName: 'Claude Pool',
                remainingFraction: 0.98,
                resetTime: spikedResetTime,
                hoursUntilReset: 168,
                models: ['claude-3-5-sonnet'],
                weekly,
                buckets: [weekly],
              },
            ];
          },
        },
        notifier: new RecordingNotifier(),
        autoCheckOnStart: false,
        config: {
          quotaMilestoneHours: [48, 24, 12],
          quotaAlertThresholdPercent: 25,
          webUiEnabled: false,
          poolGroupPolicies: {
            gemini: { alertsEnabled: true, dispatchEnabled: true },
            claude: { alertsEnabled: true, dispatchEnabled: false },
          },
        },
      });

      const coordinator = daemon.coordinator;
      const quotaUpdatedHook = coordinator.onQuotaUpdated.bind(coordinator);
      const dispatched: Array<{
        fraction: number;
        weeklyFraction: number | undefined;
        hoursUntilReset: number;
      }> = [];
      coordinator.onQuotaUpdated = (snapshots) => {
        const first = snapshots[0];
        dispatched.push({
          fraction: first?.remainingFraction ?? -1,
          weeklyFraction: first?.weekly?.remainingFraction,
          hoursUntilReset: first?.hoursUntilReset ?? -1,
        });
        quotaUpdatedHook(snapshots);
      };

      try {
        await daemon.checkQuota();
        await daemon.checkQuota();

        assert.deepEqual(
          dispatched.map((d) => [d.fraction, d.weeklyFraction]),
          [
            [0.25, 0.25],
            [0.25, 0.25],
          ]
        );
        assert.ok(dispatched[0]!.hoursUntilReset < 101);
        assert.ok(dispatched[1]!.hoursUntilReset < 101);
        assert.equal(sentryState.isMilestoneFired('claude', 48), true);
        assert.equal(notices.length, 0);

        await daemon.checkQuota();
        assert.equal(dispatched[2]?.fraction, 0.98);
        assert.equal(dispatched[2]?.weeklyFraction, 0.98);
        assert.equal(dispatched[2]?.hoursUntilReset, 168);
        assert.equal(notices.length, 1);
      } finally {
        await daemon.shutdown();
        sentryState.close();
        cleanup();
      }
    });

    it('emits one early-reset notice when upstream flaps back and forth on the same cycle', async () => {
      const { dir, cleanup } = makeTempDir('daemon_early_reset_flap_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const now = Date.now();
      const resetTime = new Date(now + 100 * 3600 * 1000).toISOString();

      const sentryState = new SentryStateManager(statePath);
      sentryState.setState({
        version: 1,
        lastProbeAt: new Date(now).toISOString(),
        lastProbeSource: 'connect_rpc',
        pools: {
          claude: {
            resetTime,
            remainingFraction: 0.43,
            firedMilestones: ['48h', '24h', '12h'],
            lastAlertSentAt: null,
          },
        },
      });

      let remainingFraction = 1;
      const notices: InfoNotice[] = [];
      class RecordingNotifier extends NotifierStub {
        override async notifyInfo(notice: InfoNotice): Promise<DeliveryOutcome> {
          notices.push(notice);
          return { delivered: true, results: { discord: { success: true } } };
        }
      }

      const daemon = await createDaemon({
        dbPath,
        statePath,
        sentryState,
        quotaClient: {
          async fetchQuota(): Promise<QuotaSnapshot[]> {
            return [
              {
                poolId: 'claude',
                poolGroup: 'claude' as const,
                displayName: 'Claude Pool',
                remainingFraction,
                resetTime,
                hoursUntilReset: 100,
                models: ['claude-3-5-sonnet'],
              },
            ];
          },
        },
        notifier: new RecordingNotifier(),
        autoCheckOnStart: false,
        config: {
          quotaMilestoneHours: [48, 24, 12],
          quotaAlertThresholdPercent: 25,
          webUiEnabled: false,
          poolGroupPolicies: {
            gemini: { alertsEnabled: true, dispatchEnabled: true },
            claude: { alertsEnabled: true, dispatchEnabled: false },
          },
        },
      });

      const hookCalls: EarlyResetPool[][] = [];
      const coordinator = daemon.coordinator;
      const earlyResetHook = coordinator.onEarlyQuotaReset.bind(coordinator);
      coordinator.onEarlyQuotaReset = (pools) => {
        hookCalls.push(pools);
        earlyResetHook(pools);
      };

      try {
        // 0.43 -> 1.0 -> 0.43 -> 1.0 on one deadline: the refill flaps, the cycle does not change.
        // Each refill needs three consecutive probes before it commits.
        for (const next of [1, 1, 1, 0.43, 1, 1, 1]) {
          remainingFraction = next;
          await daemon.checkQuota();
        }

        assert.equal(notices.length, 1);
        assert.equal(hookCalls.length, 1);

        const events = daemon.sentryState.listAlertEvents().events;
        assert.equal(events.length, 1);
        assert.equal(events[0]?.kind, 'early_reset');
        assert.equal(events[0]?.resetTime, resetTime);
        assert.equal(daemon.sentryState.getState().earlyResetNotice?.pools.length, 1);
      } finally {
        await daemon.shutdown();
        sentryState.close();
        cleanup();
      }
    });

    it('skips pools whose early-reset cycle alert was already recorded', async () => {
      const { dir, cleanup } = makeTempDir('daemon_early_reset_recorded_');
      const dbPath = path.join(dir, 'test.db');

      const now = Date.now();
      const resetTime = new Date(now + 100 * 3600 * 1000).toISOString();
      const previousResetTime = new Date(now + 40 * 3600 * 1000).toISOString();

      const notices: InfoNotice[] = [];
      class RecordingNotifier extends NotifierStub {
        override async notifyInfo(notice: InfoNotice): Promise<DeliveryOutcome> {
          notices.push(notice);
          return { delivered: true, results: { discord: { success: true } } };
        }
      }

      const daemon = await createDaemon({
        dbPath,
        statePath: path.join(dir, 'state.json'),
        notifier: new RecordingNotifier(),
        autoCheckOnStart: false,
        config: { webUiEnabled: false },
      });

      const recordedPool: EarlyResetPool = {
        poolId: 'claude',
        displayName: 'Claude Pool',
        previousRemainingFraction: 0.43,
        remainingFraction: 1,
        previousResetTime,
        resetTime,
      };
      const freshPool: EarlyResetPool = {
        poolId: 'gemini',
        displayName: 'Gemini Pool',
        previousRemainingFraction: 0.3,
        remainingFraction: 1,
        previousResetTime,
        resetTime,
      };
      const announce = (daemon as any).announceEarlyReset as (
        pools: EarlyResetPool[]
      ) => Promise<void>;

      try {
        await announce.call(daemon, [recordedPool]);
        assert.equal(notices.length, 1);
        assert.match(notices[0]?.message ?? '', /Claude Pool/);

        // Same cycle again: nothing new to announce, and the stored notice is left untouched.
        await announce.call(daemon, [recordedPool]);
        assert.equal(notices.length, 1);
        assert.equal(daemon.sentryState.listAlertEvents().events.length, 1);
        assert.deepEqual(daemon.sentryState.listAlertEvents().events[0]?.channels, {
          discord: { success: true },
        });

        // A batch carrying one already-recorded pool announces only the fresh one.
        await announce.call(daemon, [recordedPool, freshPool]);
        assert.equal(notices.length, 2);
        assert.match(notices[1]?.message ?? '', /Gemini Pool/);
        assert.doesNotMatch(notices[1]?.message ?? '', /Claude Pool/);
        assert.deepEqual(
          daemon.sentryState.getState().earlyResetNotice?.pools.map((pool) => pool.poolId),
          ['gemini']
        );
      } finally {
        await daemon.shutdown();
        cleanup();
      }
    });

    it('routes the early-reset notice to /overview and fires it before the quota update', async () => {
      const { dir, cleanup } = makeTempDir('daemon_early_reset_order_');
      const dbPath = path.join(dir, 'test.db');
      const statePath = path.join(dir, 'state.json');

      const now = Date.now();
      const resetTime = new Date(now + 100 * 3600 * 1000).toISOString();

      // Same refill shape as above: 25% left on a deadline 100h out, then 98% on the same deadline.
      const sentryState = new SentryStateManager(statePath);
      sentryState.setState({
        version: 1,
        lastProbeAt: new Date(now).toISOString(),
        lastProbeSource: 'connect_rpc',
        pools: {
          claude: {
            resetTime,
            remainingFraction: 0.25,
            firedMilestones: ['48h', '24h', '12h'],
            lastAlertSentAt: null,
          },
        },
      });

      const notices: InfoNotice[] = [];
      class RecordingNotifier extends NotifierStub {
        override async notifyInfo(notice: InfoNotice): Promise<DeliveryOutcome> {
          notices.push(notice);
          return { delivered: true, results: { discord: { success: true } } };
        }
      }

      const mockClient = {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [
            {
              poolId: 'claude',
              poolGroup: 'claude' as const,
              displayName: 'Claude Pool',
              remainingFraction: 0.98,
              resetTime,
              hoursUntilReset: 100,
              models: ['claude-3-5-sonnet'],
            },
          ];
        },
      };

      const daemon = await createDaemon({
        dbPath,
        statePath,
        quotaClient: mockClient,
        notifier: new RecordingNotifier(),
        sentryState,
        autoCheckOnStart: false,
        config: {
          quotaMilestoneHours: [48, 24, 12],
          quotaAlertThresholdPercent: 25,
          webUiEnabled: false,
          poolGroupPolicies: {
            gemini: { alertsEnabled: true, dispatchEnabled: true },
            claude: { alertsEnabled: true, dispatchEnabled: false },
          },
        },
      });

      try {
        // Pins the documented ordering: the early-reset hook must run BEFORE onQuotaUpdated swaps the
        // quota view, because the hook re-arms routines keyed on the reset time the new snapshot no longer carries.
        const callOrder: string[] = [];
        const coordinator = daemon.coordinator;
        const earlyResetHook = coordinator.onEarlyQuotaReset.bind(coordinator);
        const quotaUpdatedHook = coordinator.onQuotaUpdated.bind(coordinator);
        coordinator.onEarlyQuotaReset = (pools) => {
          callOrder.push('onEarlyQuotaReset');
          earlyResetHook(pools);
        };
        coordinator.onQuotaUpdated = (snapshots) => {
          callOrder.push('onQuotaUpdated');
          quotaUpdatedHook(snapshots);
        };

        await daemon.checkQuota();
        await daemon.checkQuota();
        callOrder.length = 0;

        await daemon.checkQuota();

        assert.equal(notices.length, 1);
        const notice = notices[0];
        assert.ok(notice);
        assert.equal(notice.path, '/overview');
        // The path is what routes the Discord/webhook embed to the dashboard overview.
        assert.equal(
          buildInfoNoticeEmbed(notice, { baseUrl: 'https://agylity.example.com' }).url,
          'https://agylity.example.com/overview'
        );
        assert.deepEqual(callOrder, ['onEarlyQuotaReset', 'onQuotaUpdated']);
      } finally {
        await daemon.shutdown();
        cleanup();
      }
    });
  });

  describe('Delivered-alert ledger', () => {
    const poolingSnapshot = (resetTime: string): QuotaSnapshot[] => [
      {
        poolId: 'claude',
        poolGroup: 'claude' as const,
        displayName: 'Claude Pool',
        remainingFraction: 0.6,
        resetTime,
        hoursUntilReset: 10,
        models: ['claude-3-5-sonnet'],
      },
    ];

    class ToggleNotifier extends NotifierStub {
      public delivered = true;
      public calls = 0;
      override async notifyQuotaAlert(): Promise<DeliveryOutcome> {
        this.calls++;
        return this.delivered
          ? { delivered: true, results: { console: { success: true } } }
          : { delivered: false, results: { console: { success: false, error: 'channel down' } } };
      }
    }

    it('records a delivered milestone in both alert_events and pool_milestones', async () => {
      const { dir, cleanup } = makeTempDir('daemon_ledger_ok_');
      const dbPath = path.join(dir, 'test.db');
      const notifier = new ToggleNotifier();
      const resetTime = new Date(Date.now() + 10 * 3600 * 1000).toISOString();

      const daemon = await createDaemon({
        dbPath,
        quotaClient: {
          async fetchQuota() {
            return poolingSnapshot(resetTime);
          },
        },
        notifier,
        autoCheckOnStart: false,
        config: {
          quotaMilestoneHours: [48, 24, 12],
          quotaAlertThresholdPercent: 25,
          webUiEnabled: false,
          poolGroupPolicies: {
            gemini: { alertsEnabled: true, dispatchEnabled: true },
            claude: { alertsEnabled: true, dispatchEnabled: false },
          },
        },
      });

      try {
        const alerts = await daemon.checkQuota();
        assert.equal(alerts.length, 1);
        assert.equal(daemon.sentryState.isMilestoneFired('claude', 12), true);

        const events = daemon.sentryState.listAlertEvents().events;
        assert.equal(events.length, 1);
        assert.equal(events[0]?.kind, 'milestone');
        assert.equal(events[0]?.milestoneHours, 12);
        assert.equal(events[0]?.resetTime, resetTime);
        assert.equal(events[0]?.headroomPercent, 60);
        assert.deepEqual(events[0]?.channels, { console: { success: true } });

        // The dedupe row is written by the same transaction as the event; the two superseded
        // windows are recorded like fired ones, exactly as the legacy state file did.
        const milestoneRows = daemon.database
          .getRawDb()
          .prepare('SELECT * FROM pool_milestones WHERE pool_id = ? ORDER BY milestone_hours ASC')
          .all('claude') as Array<Record<string, any>>;
        assert.deepEqual(
          milestoneRows.map((row) => Number(row.milestone_hours)),
          [12, 24, 48]
        );
        assert.equal(String(milestoneRows[0]?.reset_time), resetTime);
      } finally {
        await daemon.shutdown();
        cleanup();
      }
    });

    it('writes neither row for a failed delivery and re-fires it on the next probe', async () => {
      const { dir, cleanup } = makeTempDir('daemon_ledger_fail_');
      const dbPath = path.join(dir, 'test.db');
      const notifier = new ToggleNotifier();
      notifier.delivered = false;
      const resetTime = new Date(Date.now() + 10 * 3600 * 1000).toISOString();

      const daemon = await createDaemon({
        dbPath,
        quotaClient: {
          async fetchQuota() {
            return poolingSnapshot(resetTime);
          },
        },
        notifier,
        autoCheckOnStart: false,
        config: {
          quotaMilestoneHours: [48, 24, 12],
          quotaAlertThresholdPercent: 25,
          webUiEnabled: false,
          poolGroupPolicies: {
            gemini: { alertsEnabled: true, dispatchEnabled: true },
            claude: { alertsEnabled: true, dispatchEnabled: false },
          },
        },
      });

      try {
        const first = await daemon.checkQuota();
        assert.equal(first.length, 1);
        // Nothing recorded, so the milestone is still armed for the retry.
        assert.equal(daemon.sentryState.isMilestoneFired('claude', 12), false);
        assert.equal(daemon.sentryState.listAlertEvents().events.length, 0);
        assert.equal(
          (
            daemon.database
              .getRawDb()
              .prepare('SELECT COUNT(*) AS c FROM pool_milestones')
              .get() as { c?: number }
          ).c,
          0
        );

        notifier.delivered = true;
        const second = await daemon.checkQuota();
        assert.equal(second.length, 1, 'the undelivered milestone must fire again');
        assert.equal(second[0]?.milestoneHours, 12);
        assert.equal(daemon.sentryState.isMilestoneFired('claude', 12), true);
        assert.equal(daemon.sentryState.listAlertEvents().events.length, 1);

        // A third probe is a no-op: the delivered milestone is now deduplicated.
        const third = await daemon.checkQuota();
        assert.equal(third.length, 0);
        assert.equal(notifier.calls, 2);
      } finally {
        await daemon.shutdown();
        cleanup();
      }
    });

    it('records one early_reset event per pool, keyed on the previous deadline', async () => {
      const { dir, cleanup } = makeTempDir('daemon_ledger_early_');
      const dbPath = path.join(dir, 'test.db');
      const now = Date.now();
      const resetTime = new Date(now + 100 * 3600 * 1000).toISOString();

      const sentryState = new SentryStateManager(path.join(dir, 'state.json'));
      sentryState.setState({
        version: 1,
        lastProbeAt: new Date(now).toISOString(),
        lastProbeSource: 'connect_rpc',
        pools: {
          claude: {
            resetTime,
            remainingFraction: 0.25,
            firedMilestones: [],
            lastAlertSentAt: null,
          },
        },
      });

      const daemon = await createDaemon({
        dbPath,
        sentryState,
        quotaClient: {
          async fetchQuota() {
            return [
              {
                poolId: 'claude',
                poolGroup: 'claude' as const,
                displayName: 'Claude Pool',
                remainingFraction: 0.98,
                resetTime,
                hoursUntilReset: 100,
                models: ['claude-3-5-sonnet'],
              },
            ];
          },
        },
        notifier: new ToggleNotifier(),
        autoCheckOnStart: false,
        config: {
          quotaMilestoneHours: [48, 24, 12],
          quotaAlertThresholdPercent: 25,
          webUiEnabled: false,
          poolGroupPolicies: {
            gemini: { alertsEnabled: true, dispatchEnabled: true },
            claude: { alertsEnabled: true, dispatchEnabled: false },
          },
        },
      });

      try {
        await daemon.checkQuota();
        await daemon.checkQuota();
        assert.equal(daemon.sentryState.listAlertEvents().events.length, 0);

        await daemon.checkQuota();
        const events = daemon.sentryState.listAlertEvents().events;
        assert.equal(events.length, 1);
        assert.equal(events[0]?.kind, 'early_reset');
        assert.equal(events[0]?.milestoneHours, null);
        assert.equal(events[0]?.resetTime, resetTime);

        // A second observation of the same premature reset is the same event, and dismissing the
        // notice must not delete the history row.
        await daemon.checkQuota();
        assert.equal(daemon.sentryState.listAlertEvents().events.length, 1);
        daemon.sentryState.dismissEarlyResetNotice();
        assert.equal(daemon.sentryState.listAlertEvents().events.length, 1);
      } finally {
        await daemon.shutdown();
        sentryState.close();
        cleanup();
      }
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Periodic agy update (idle-only)                                            */
/* -------------------------------------------------------------------------- */

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const quietAgyLogger = (): Logger => createLogger({ minLevel: 'error', sinks: [() => {}] });

describe('Daemon: idle-only agy update', () => {
  it('skips the scheduled update while a quota probe is in flight', async () => {
    const { dir, cleanup } = makeTempDir('daemon_agy_probe_busy_');
    const probeStarted = deferred<void>();
    const probeGate = deferred<QuotaSnapshot[]>();
    const updates: string[] = [];

    const quotaClient = {
      async fetchQuota(): Promise<QuotaSnapshot[]> {
        probeStarted.resolve();
        return probeGate.promise;
      },
    };

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient,
      agyUpdater: {
        getVersion: async () => null,
        getCachedVersion: () => null,
        invalidate: () => {},
        update: async () => {
          updates.push('update');
          return { before: null, after: null, updated: false };
        },
      },
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false },
    });

    try {
      const probe = daemon.checkQuota();
      await probeStarted.promise;

      assert.equal(await daemon.runScheduledAgyUpdate(), false);
      assert.deepEqual(updates, [], 'a probe in flight must win over a scheduled refresh');

      probeGate.resolve([]);
      await probe;

      assert.equal(await daemon.runScheduledAgyUpdate(), true);
      assert.deepEqual(updates, ['update']);
    } finally {
      probeGate.resolve([]);
      await daemon.shutdown();
      cleanup();
    }
  });

  it('blocks a quota probe while the agy update runs', async () => {
    const { dir, cleanup } = makeTempDir('daemon_agy_update_busy_');
    const updateGate = deferred<void>();
    let quotaCalls = 0;

    const quotaClient = {
      async fetchQuota(): Promise<QuotaSnapshot[]> {
        quotaCalls++;
        return [];
      },
    };

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient,
      agyUpdater: {
        getVersion: async () => '0.1.0',
        getCachedVersion: () => '0.1.0',
        invalidate: () => {},
        update: async () => {
          await updateGate.promise;
          return { before: '0.1.0', after: '0.2.0', updated: true };
        },
      },
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false },
    });

    try {
      const updating = daemon.runScheduledAgyUpdate();
      assert.deepEqual(await daemon.checkQuota(), []);
      assert.equal(quotaCalls, 0, 'the CLI probe must not run against an install mid-update');
      assert.equal(await daemon.runScheduledAgyUpdate(), false, 'ticks must not stack');

      updateGate.resolve();
      assert.equal(await updating, true);

      await daemon.checkQuota();
      assert.equal(quotaCalls, 1);
    } finally {
      updateGate.resolve();
      await daemon.shutdown();
      cleanup();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Live settings overrides (written by the Web UI)                             */
/* -------------------------------------------------------------------------- */

const inertAgyUpdater = {
  getVersion: async () => null,
  getCachedVersion: () => null,
  invalidate: () => {},
  update: async () => ({ before: null, after: null, updated: false }),
};

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('Daemon: live settings overrides', () => {
  it('reschedules the agy update timer when the interval override changes', async () => {
    const { dir, cleanup } = makeTempDir('daemon_live_agy_interval_');
    const sink = createMemorySink();
    const logger = createLogger({ minLevel: 'debug', sinks: [sink.sink] });

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [];
        },
      },
      agyUpdater: inertAgyUpdater,
      autoCheckOnStart: false,
      logger,
      config: { webUiEnabled: false },
    });

    try {
      await daemon.start();
      sink.clear();

      daemon.configStore.setOverride('agyUpdateIntervalHours', 6);
      await settle();
      assert.ok(
        sink.records.some(
          (record) =>
            record.level === 'info' &&
            record.formatted.includes('Periodic agy update scheduled every 6h')
        ),
        'a saved interval must reschedule the running timer, not wait for a restart'
      );

      sink.clear();
      daemon.configStore.setOverride('agyUpdateIntervalHours', 0);
      await settle();
      assert.ok(
        sink.records.some((record) => record.formatted.includes('agy update disabled')),
        '0 must clear the timer'
      );
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('applies a logLevel override to the running logger without a restart', async () => {
    const { dir, cleanup } = makeTempDir('daemon_live_log_level_');
    const logger = createLogger({ minLevel: 'info', sinks: [() => {}] });

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [];
        },
      },
      agyUpdater: inertAgyUpdater,
      autoCheckOnStart: false,
      logger,
      config: { webUiEnabled: false },
    });

    try {
      await daemon.start();
      assert.equal(daemon.logger.getLevel(), 'info');

      daemon.configStore.setOverride('logLevel', 'debug');
      await settle();

      assert.equal(daemon.logger.getLevel(), 'debug');
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Timer clamping, config serialization and shutdown drain                     */
/* -------------------------------------------------------------------------- */

class GatedNotifier extends NotifierStub {
  public active = 0;
  public maxActive = 0;
  public applied: number[] = [];

  constructor(private readonly gate: Promise<void>) {
    super();
  }

  async updateConfig(config: any): Promise<void> {
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    await this.gate;
    this.applied.push(config.quotaCheckIntervalSeconds);
    this.active--;
  }
}

describe('Daemon: robustness under hostile timers and overlapping work', () => {
  it('clamps an oversized agy update interval so the timer never fires immediately', async () => {
    const { dir, cleanup } = makeTempDir('daemon_agy_clamp_');
    let updates = 0;

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [];
        },
      },
      agyUpdater: {
        ...inertAgyUpdater,
        update: async () => {
          updates++;
          return { before: null, after: null, updated: false };
        },
      },
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false },
    });

    try {
      await daemon.start();
      // 10,000h overflows setInterval's 2^31-1 ms ceiling, which Node turns into an instant tick.
      daemon.configStore.setOverride('agyUpdateIntervalHours', 10_000);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(updates, 0);
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('serializes rapid config syncs instead of interleaving them', async () => {
    const { dir, cleanup } = makeTempDir('daemon_config_serial_');
    const gate = deferred<void>();
    const notifier = new GatedNotifier(gate.promise);

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [];
        },
      },
      agyUpdater: inertAgyUpdater,
      notifier,
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false },
    });

    try {
      await daemon.start();
      daemon.configStore.setOverride('quotaCheckIntervalSeconds', 60);
      daemon.configStore.setOverride('quotaCheckIntervalSeconds', 90);
      await settle();

      // Two syncs must never run against the same notifier at once; the slower one would win.
      assert.equal(notifier.maxActive, 1);

      gate.resolve();
      await daemon.shutdown();
      assert.deepEqual(notifier.applied, [60, 90]);
    } finally {
      gate.resolve();
      await daemon.shutdown();
      cleanup();
    }
  });

  it('waits for an in-flight quota probe before closing the database', async () => {
    const { dir, cleanup } = makeTempDir('daemon_shutdown_probe_');
    const probeStarted = deferred<void>();
    const probeGate = deferred<QuotaSnapshot[]>();
    const snapshot: QuotaSnapshot = {
      poolId: 'claude',
      poolGroup: 'claude',
      displayName: 'Claude and GPT models',
      remainingFraction: 0.9,
      resetTime: new Date(Date.now() + 6 * 3600_000).toISOString(),
      hoursUntilReset: 6,
      models: ['Claude Sonnet'],
    };

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          probeStarted.resolve();
          return probeGate.promise;
        },
      },
      agyUpdater: inertAgyUpdater,
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false },
    });

    try {
      const probe = daemon.checkQuota();
      await probeStarted.promise;

      let shutdownSettled = false;
      const shutdown = daemon.shutdown().then(() => {
        shutdownSettled = true;
      });
      await settle();
      assert.equal(shutdownSettled, false, 'the connection must stay open while a probe writes');

      probeGate.resolve([snapshot]);
      await shutdown;
      assert.equal(shutdownSettled, true);
      // A write into a closed database would reject here.
      await probe;
      assert.equal(daemon.isDbClosed, true);
    } finally {
      probeGate.resolve([]);
      await daemon.shutdown();
      cleanup();
    }
  });

  it('ignores a config change that lands after shutdown was requested', async () => {
    const { dir, cleanup } = makeTempDir('daemon_shutdown_config_');
    let applied = 0;

    class CountingNotifier extends NotifierStub {
      async updateConfig(): Promise<void> {
        applied++;
      }
    }

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [];
        },
      },
      agyUpdater: inertAgyUpdater,
      notifier: new CountingNotifier(),
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false },
    });

    try {
      await daemon.start();
      applied = 0;

      // shutdown() runs its synchronous prologue before yielding, so this save lands mid-shutdown.
      const shutdown = daemon.shutdown();
      daemon.configStore.setOverride('logLevel', 'debug');
      await shutdown;

      assert.equal(applied, 0, 'a save during shutdown must not reach the notifier');
      assert.equal((daemon as any).timer, null, 'and must not re-arm the sentry timer');
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('bounds shutdown when a config sync hangs and still closes the database', async () => {
    const { dir, cleanup } = makeTempDir('daemon_shutdown_sync_hang_');
    const gate = deferred<void>();
    const notifier = new GatedNotifier(gate.promise);

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [];
        },
      },
      agyUpdater: inertAgyUpdater,
      notifier,
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false },
    });

    try {
      await daemon.start();
      daemon.configStore.setOverride('quotaCheckIntervalSeconds', 60);
      await settle();
      assert.equal(notifier.active, 1, 'the sync must be in flight before shutdown starts');

      const startedAt = Date.now();
      await daemon.shutdown();
      const elapsedMs = Date.now() - startedAt;

      assert.equal(daemon.isDbClosed, true);
      assert.ok(elapsedMs < 10_000, `shutdown must not wait on a hung sync (took ${elapsedMs}ms)`);
    } finally {
      gate.resolve();
      await daemon.shutdown();
      cleanup();
    }
  });

  it('clamps an oversized sentry interval so the timer never fires immediately', async () => {
    const { dir, cleanup } = makeTempDir('daemon_sentry_clamp_');
    let checks = 0;

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          checks++;
          return [];
        },
      },
      agyUpdater: inertAgyUpdater,
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false, quotaCheckIntervalSeconds: 3_000_000 },
    });

    try {
      await daemon.start();
      // 3,000,000s overflows setInterval's 2^31-1 ms ceiling, which Node turns into an instant tick.
      assert.equal((daemon as any).timer._idleTimeout, 2_147_483_647);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(checks, 0);
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });
});

describe('Epoch-zero early-reset notices', () => {
  it('omits the notice reset window when the refill reports no new clock', async () => {
    const { dir, cleanup } = makeTempDir('daemon_early_reset_unset_');

    const notices: InfoNotice[] = [];
    class RecordingNotifier extends NotifierStub {
      override async notifyInfo(notice: InfoNotice): Promise<DeliveryOutcome> {
        notices.push(notice);
        return { delivered: true, results: { discord: { success: true } } };
      }
    }

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      notifier: new RecordingNotifier(),
      autoCheckOnStart: false,
      config: { webUiEnabled: false },
    });

    const now = Date.now();
    const previousResetTime = new Date(now + 40 * 3600 * 1000).toISOString();
    const unsetPool: EarlyResetPool = {
      poolId: 'claude',
      displayName: 'Claude Pool',
      previousRemainingFraction: 0.4,
      remainingFraction: 1,
      previousResetTime,
      resetTime: '',
    };
    const announce = (daemon as any).announceEarlyReset as (
      pools: EarlyResetPool[]
    ) => Promise<void>;

    try {
      await announce.call(daemon, [unsetPool]);

      assert.equal(notices.length, 1);
      // With no deadline to count down the notice must omit the field rather than send an empty one.
      assert.equal(notices[0]?.resetTime, undefined);
      assert.equal(notices[0]?.poolGroup, 'claude');

      const stored = daemon.sentryState.getState().earlyResetNotice;
      assert.deepEqual(
        stored?.pools.map((pool) => pool.poolId),
        ['claude']
      );
      assert.equal(stored?.pools[0]?.resetTime, '');

      // The alert is still recorded against the cycle that refilled early.
      assert.equal(daemon.sentryState.listAlertEvents().events[0]?.resetTime, previousResetTime);
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });
});

describe('Daemon: suppressed alerts and startup/shutdown races', () => {
  it('records milestones when quota_alert is suppressed so subsequent probes do not retry-spam', async () => {
    const { dir, cleanup } = makeTempDir('daemon_suppressed_quota_');
    const sink = createMemorySink();
    const testLogger = createLogger({ minLevel: 'debug', sinks: [sink.sink] });
    let alertCalls = 0;

    class SuppressedNotifier extends NotifierStub {
      override async notifyQuotaAlert(): Promise<DeliveryOutcome> {
        alertCalls += 1;
        return { delivered: false, suppressed: true, results: {} };
      }
    }

    const now = Date.now();
    const resetTime = new Date(now + 10 * 3600_000).toISOString();
    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      notifier: new SuppressedNotifier(),
      logger: testLogger,
      autoCheckOnStart: false,
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude',
              remainingFraction: 0.6,
              resetTime,
              hoursUntilReset: 10,
              models: ['Claude'],
            },
          ];
        },
      },
      config: {
        webUiEnabled: false,
        quotaMilestoneHours: [48, 24, 12],
        quotaAlertThresholdPercent: 25,
        poolGroupPolicies: {
          gemini: { alertsEnabled: true, dispatchEnabled: true },
          claude: { alertsEnabled: true, dispatchEnabled: false },
        },
      },
    });

    try {
      await daemon.start();
      const first = await daemon.checkQuota();
      assert.equal(first.length, 1);
      assert.equal(alertCalls, 1);
      assert.equal(daemon.sentryState.isMilestoneFired('claude', 12), true);

      const second = await daemon.checkQuota();
      assert.equal(second.length, 0);
      assert.equal(alertCalls, 1);

      const retryWarnings = sink.records.filter((record) =>
        record.formatted.includes('leaving milestone unrecorded for retry')
      );
      assert.equal(retryWarnings.length, 0);
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('serialises concurrent start() calls into a single startup', async () => {
    const { dir, cleanup } = makeTempDir('daemon_double_start_');
    let initCalls = 0;
    class CountingNotifier extends NotifierStub {
      override async initialize(): Promise<void> {
        initCalls += 1;
        this.initialized = true;
      }
    }
    const notifier = new CountingNotifier();
    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      notifier,
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false },
    });

    try {
      await Promise.all([daemon.start(), daemon.start()]);
      assert.equal(initCalls, 1, 'a concurrent start must not initialize the notifier twice');
      assert.equal(daemon.isRunning, true);
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('suppresses milestone alerts for a pool whose alerts are disabled by policy', async () => {
    const { dir, cleanup } = makeTempDir('daemon_pool_policy_');
    const notifiedAlerts: QuotaAlert[] = [];
    class RecordingNotifier extends NotifierStub {
      override async notifyQuotaAlert(alert: QuotaAlert): Promise<DeliveryOutcome> {
        notifiedAlerts.push(alert);
        return { delivered: true, results: {} };
      }
    }
    const now = Date.now();
    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      notifier: new RecordingNotifier(),
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude',
              remainingFraction: 0.6,
              resetTime: new Date(now + 10 * 3600 * 1000).toISOString(),
              hoursUntilReset: 10,
              models: ['Claude'],
            },
          ];
        },
      },
      config: {
        webUiEnabled: false,
        quotaMilestoneHours: [48, 24, 12],
        quotaAlertThresholdPercent: 25,
        poolGroupPolicies: {
          gemini: { alertsEnabled: true, dispatchEnabled: true },
          claude: { alertsEnabled: false, dispatchEnabled: false },
        },
      },
    });

    try {
      const alerts = await daemon.checkQuota();
      assert.equal(alerts.length, 0, 'a disabled pool must not deliver milestone alerts');
      assert.equal(notifiedAlerts.length, 0);
      assert.equal(daemon.sentryState.isMilestoneFired('claude', 12), true);

      const second = await daemon.checkQuota();
      assert.equal(second.length, 0);
      assert.equal(notifiedAlerts.length, 0);
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('skips notifier initialization when shutdown is requested during state load', async () => {
    const { dir, cleanup } = makeTempDir('daemon_shutdown_during_load_');
    const loadStarted = deferred<void>();
    const loadGate = deferred<void>();
    let initCalls = 0;

    class CountingInitNotifier extends NotifierStub {
      override async initialize(): Promise<void> {
        initCalls += 1;
        this.initialized = true;
      }
    }

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      notifier: new CountingInitNotifier(),
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false },
    });

    const originalLoad = daemon.sentryState.load.bind(daemon.sentryState);
    daemon.sentryState.load = async () => {
      loadStarted.resolve();
      await loadGate.promise;
      return originalLoad();
    };

    try {
      const startPromise = daemon.start();
      await loadStarted.promise;

      const shutdownPromise = daemon.shutdown();
      loadGate.resolve();
      await Promise.all([startPromise, shutdownPromise]);

      assert.equal(initCalls, 0);
      assert.equal(daemon.isRunning, false);
    } finally {
      loadGate.resolve();
      await daemon.shutdown();
      cleanup();
    }
  });

  it('awaits and closes an in-flight web server startup during shutdown before closing SQLite', async () => {
    const { dir, cleanup } = makeTempDir('daemon_shutdown_during_web_start_');
    const initDone = deferred<void>();

    class SignalingNotifier extends NotifierStub {
      override async initialize(): Promise<void> {
        this.initialized = true;
        initDone.resolve();
      }
    }

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      notifier: new SignalingNotifier(),
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: {
        webUiEnabled: true,
        webUiPort: 0,
        webUiHost: '127.0.0.1',
      },
    });

    try {
      const startPromise = daemon.start();
      await initDone.promise;
      // Trigger shutdown while start() is transitioning into / awaiting startWebServer().
      const shutdownPromise = daemon.shutdown();
      await Promise.all([startPromise, shutdownPromise]);

      assert.equal(daemon.webServer, undefined);
      assert.equal(daemon.isDbClosed, true);
      assert.equal(daemon.isRunning, false);
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('marks sentry unreachable without firing alerts when CLI /usage fails', async () => {
    const { dir, cleanup } = makeTempDir('daemon_cli_usage_fail_');
    const notifiedAlerts: QuotaAlert[] = [];
    class RecordingNotifier extends NotifierStub {
      override async notifyQuotaAlert(alert: QuotaAlert): Promise<DeliveryOutcome> {
        notifiedAlerts.push(alert);
        return { delivered: true, results: {} };
      }
    }
    const notifier = new RecordingNotifier();

    const failingClient: QuotaClient = {
      async fetchQuota() {
        throw new Error('CLI quota probe failed (transient /usage timeout)');
      },
    };

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: failingClient,
      notifier,
      autoCheckOnStart: false,
      logger: quietAgyLogger(),
      config: { webUiEnabled: false },
    });

    try {
      const alerts = await daemon.checkQuota();
      assert.equal(alerts.length, 0);
      assert.equal(notifiedAlerts.length, 0);
      const state = daemon.sentryState.getState();
      assert.equal(state.lastProbeSource, 'unreachable');
      assert.equal(state.pools.claude, undefined);
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('logs a warning when sentry state cannot be saved after a probe failure', async () => {
    const { dir, cleanup } = makeTempDir('daemon_save_fail_');
    const dbPath = path.join(dir, 'test.db');
    const statePath = path.join(dir, 'state.json');
    const sentryState = new SentryStateManager(statePath);
    sentryState.save = async () => {
      throw new Error('disk full');
    };
    const memory = createMemorySink();
    const failingClient: QuotaClient = {
      async fetchQuota() {
        throw new Error('probe exploded');
      },
      getLastProbeSource: () => 'connect_rpc',
    };
    const daemon = await createDaemon({
      dbPath,
      statePath,
      quotaClient: failingClient,
      sentryState,
      notifier: new NotifierStub(),
      autoCheckOnStart: false,
      logger: createLogger({ namespace: 'daemon-test', minLevel: 'debug', sinks: [memory.sink] }),
      config: { webUiEnabled: false },
    });

    try {
      await daemon.checkQuota();
      const warns = memory.records.filter((r) => r.level === 'warn').map((r) => r.formatted);
      assert.ok(
        warns.some((m) =>
          m.includes('Could not persist sentry state after probe failure: disk full')
        ),
        'expected the state-persistence warning\n' + warns.join('\n')
      );
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });
});

describe('CLI auth expiry notices', () => {
  const authError = () =>
    Object.assign(new Error('CLI session expired; run agy to sign in'), { code: 'AUTH_REQUIRED' });

  const healthySnapshot = (): QuotaSnapshot[] => [
    {
      poolId: 'claude',
      poolGroup: 'claude',
      displayName: 'Claude Pool',
      remainingFraction: 0.9,
      resetTime: new Date(Date.now() + 100 * 3600 * 1000).toISOString(),
      hoursUntilReset: 100,
      models: ['claude-3-5-sonnet'],
    },
  ];

  const buildDaemon = async (
    dir: string,
    notices: InfoNotice[],
    state: { fail: boolean; error?: Error },
    config: Record<string, unknown> = {}
  ): Promise<Awaited<ReturnType<typeof createDaemon>>> => {
    class RecordingNotifier extends NotifierStub {
      override async notifyInfo(notice: InfoNotice): Promise<DeliveryOutcome> {
        notices.push(notice);
        return { delivered: true, results: {} };
      }
    }

    return createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          if (state.fail) throw state.error ?? authError();
          return healthySnapshot();
        },
      },
      notifier: new RecordingNotifier(),
      autoCheckOnStart: false,
      config: { webUiEnabled: false, ...config },
    });
  };

  it('sends one auth_required notice per outage and re-arms after a successful probe', async () => {
    const { dir, cleanup } = makeTempDir('daemon_auth_notice_');
    const notices: InfoNotice[] = [];
    const state = { fail: true };
    const daemon = await buildDaemon(dir, notices, state);

    try {
      await daemon.checkQuota();
      await daemon.checkQuota();
      assert.equal(notices.length, 1, 'an ongoing outage must warn once');
      assert.equal(notices[0]!.kind, 'auth_required');
      assert.equal(notices[0]!.title, 'Antigravity CLI authentication required');
      assert.match(notices[0]!.message, /session expired/);

      state.fail = false;
      await daemon.checkQuota();
      assert.equal(notices.length, 1, 'a successful probe sends nothing');

      state.fail = true;
      await daemon.checkQuota();
      assert.equal(notices.length, 2, 'a fresh outage re-arms the one-shot notice');
      assert.equal(notices[1]!.kind, 'auth_required');
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('does not re-arm auth_required when a transient network error interrupts the outage', async () => {
    const { dir, cleanup } = makeTempDir('daemon_auth_notice_transient_');
    const notices: InfoNotice[] = [];
    const state: { fail: boolean; error?: Error } = { fail: true };
    const daemon = await buildDaemon(dir, notices, state);

    try {
      await daemon.checkQuota();
      assert.equal(notices.length, 1);

      state.error = new Error('fetch failed: ECONNREFUSED');
      await daemon.checkQuota();
      state.error = undefined;
      await daemon.checkQuota();

      assert.equal(notices.length, 1, 'the outage notice must fire once across the whole outage');
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('stays silent when auth_required is switched off', async () => {
    const { dir, cleanup } = makeTempDir('daemon_auth_notice_off_');
    const notices: InfoNotice[] = [];
    const daemon = await buildDaemon(
      dir,
      notices,
      { fail: true },
      {
        notificationTypes: { auth_required: false },
      }
    );

    try {
      await daemon.checkQuota();
      assert.equal(notices.length, 0);
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });
});

describe('Daemon: pools with no reset window', () => {
  const poolSnapshot = (resetTime: string, remainingFraction: number): QuotaSnapshot => ({
    poolId: 'claude',
    poolGroup: 'claude',
    displayName: 'Claude and GPT models',
    remainingFraction,
    resetTime,
    hoursUntilReset: resetTime ? 120 : 0,
    models: ['Claude Sonnet 5.5'],
  });

  it('announces a pool with no reset time once, then again when its window opens', async () => {
    const { dir, cleanup } = makeTempDir('daemon_no_reset_window_');
    const memory = createMemorySink();
    let snapshots: QuotaSnapshot[] = [poolSnapshot('', 1)];

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      quotaClient: {
        async fetchQuota(): Promise<QuotaSnapshot[]> {
          return snapshots;
        },
      },
      agyUpdater: inertAgyUpdater,
      notifier: new NotifierStub(),
      autoCheckOnStart: false,
      logger: createLogger({ namespace: 'daemon-test', minLevel: 'info', sinks: [memory.sink] }),
      config: { webUiEnabled: false },
    });

    const lines = (needle: string): string[] =>
      memory.records.filter((r) => r.formatted.includes(needle)).map((r) => r.formatted);

    try {
      await daemon.checkQuota();
      await daemon.checkQuota();
      assert.equal(
        lines('reports no reset time').length,
        1,
        'a pool without a deadline must be reported once, not on every probe\n' +
          lines('reports no reset time').join('\n')
      );

      memory.clear();
      snapshots = [poolSnapshot(new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString(), 0.9)];
      await daemon.checkQuota();
      assert.equal(lines('window open').length, 1, 'the deadline appearing must be reported');
      await daemon.checkQuota();
      assert.equal(lines('window open').length, 1, 'an unchanged window must not re-log');
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });
});

describe('Daemon: early-reset delivery outcomes', () => {
  const earlyResetPool = (): EarlyResetPool => {
    const now = Date.now();
    return {
      poolId: 'claude',
      displayName: 'Claude Pool',
      previousRemainingFraction: 0.4,
      remainingFraction: 1,
      previousResetTime: new Date(now + 40 * 3600 * 1000).toISOString(),
      resetTime: new Date(now + 100 * 3600 * 1000).toISOString(),
    };
  };

  it('leaves a failed early-reset delivery unrecorded and retries on the next announce', async () => {
    const { dir, cleanup } = makeTempDir('daemon_early_reset_failed_');
    const sink = createMemorySink();
    const testLogger = createLogger({
      namespace: 'daemon-test',
      minLevel: 'debug',
      sinks: [sink.sink],
    });
    let attempts = 0;
    const notices: InfoNotice[] = [];
    class FlakyNotifier extends NotifierStub {
      override async notifyInfo(notice: InfoNotice): Promise<DeliveryOutcome> {
        attempts += 1;
        notices.push(notice);
        return attempts === 1
          ? { delivered: false, results: { console: { success: false, error: 'down' } } }
          : { delivered: true, results: { console: { success: true } } };
      }
    }

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      notifier: new FlakyNotifier(),
      autoCheckOnStart: false,
      logger: testLogger,
      config: { webUiEnabled: false },
    });
    const pool = earlyResetPool();
    const announce = (daemon as any).announceEarlyReset as (
      pools: EarlyResetPool[]
    ) => Promise<void>;

    try {
      await announce.call(daemon, [pool]);
      assert.equal(notices.length, 1);
      assert.equal(
        daemon.sentryState.hasEarlyResetAlert(pool.poolId, pool.previousResetTime),
        false
      );
      assert.equal(daemon.sentryState.listAlertEvents().events.length, 0);
      const warns = sink.records.filter((r) => r.level === 'warn').map((r) => r.formatted);
      assert.ok(
        warns.some((m) => m.includes('leaving cycle alert unrecorded for retry')),
        'a failed delivery must log a warning\n' + warns.join('\n')
      );

      await announce.call(daemon, [pool]);
      assert.equal(notices.length, 2);
      assert.equal(
        daemon.sentryState.hasEarlyResetAlert(pool.poolId, pool.previousResetTime),
        true
      );
      assert.equal(daemon.sentryState.listAlertEvents().events.length, 1);
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });

  it('records a suppressed early-reset dedupe marker without an alert history row', async () => {
    const { dir, cleanup } = makeTempDir('daemon_early_reset_suppressed_');
    const notices: InfoNotice[] = [];
    class SuppressedNotifier extends NotifierStub {
      override async notifyInfo(notice: InfoNotice): Promise<DeliveryOutcome> {
        notices.push(notice);
        return {
          delivered: false,
          suppressed: true,
          results: { none: { success: false, suppressed: true } },
        };
      }
    }

    const daemon = await createDaemon({
      dbPath: path.join(dir, 'test.db'),
      statePath: path.join(dir, 'state.json'),
      notifier: new SuppressedNotifier(),
      autoCheckOnStart: false,
      config: { webUiEnabled: false },
    });
    const pool = earlyResetPool();
    const announce = (daemon as any).announceEarlyReset as (
      pools: EarlyResetPool[]
    ) => Promise<void>;

    try {
      await announce.call(daemon, [pool]);
      assert.equal(notices.length, 1);
      assert.equal(
        daemon.sentryState.hasEarlyResetAlert(pool.poolId, pool.previousResetTime),
        true
      );
      assert.equal(daemon.sentryState.listAlertEvents().events.length, 0);

      await announce.call(daemon, [pool]);
      assert.equal(notices.length, 1, 'the dedupe marker must skip a repeated announcement');
    } finally {
      await daemon.shutdown();
      cleanup();
    }
  });
});
