import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, readdirSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import {
  aggregateQuotaPools,
  aggregateUserQuotaSummary,
  calculateHoursUntilReset,
  computeBurnProjection,
  deriveOverageEnabled,
  isValidResetTime,
  normalizeResetTime,
  poolGroupForModelConfig,
  resetTimeMs,
  snapshotsFromSentryState,
  GetUserStatusResponseSchema,
  LanguageServerResponseSchema,
  RetrieveUserQuotaSummaryResponseSchema,
  QuotaInfoSchema,
  QuotaSnapshotSchema,
  type BurnSample,
  type LanguageServerModelConfig,
} from '../../src/sentry/models.js';
import { DeliveryChannelResultSchema } from '../../src/web/schemas/quota.js';
import { SentryStateManager, normalizeMilestoneKey } from '../../src/sentry/state.js';
import { QuotaEvaluator } from '../../src/sentry/evaluator.js';
import { AppDatabase } from '../../src/storage/db.js';
import { SentryStore } from '../../src/sentry/store.js';
import { createLogger, logger } from '../../src/logs/logger.js';
import { upgradePoolGroupId } from '../../src/shared/models.js';
import { makeTempDir, createMemorySink } from '../e2e/harness/index.js';
import {
  ConnectRpcQuotaClient,
  LanguageServerError,
  QUOTA_SUMMARY_RPC_PATH,
  USER_STATUS_RPC_PATH,
  isCliAuthFailure,
} from '../../src/sentry/client.js';
import {
  discoverWindowsLanguageServer,
  parseWindowsNetstatPorts,
  type ExecFileAsyncFn,
  defaultExecFileAsync,
} from '../../src/sentry/discovery.js';

const REFILL_PROBE_STEP_MS = 60_000;

/** A refill only commits on its third consecutive probe, so tests drive the same probe three times. */
const confirmRefill = (
  manager: SentryStateManager,
  poolId: string,
  remainingFraction: number,
  resetTime: string,
  startMs: number,
  probes = 3
): ReturnType<SentryStateManager['updatePoolQuota']> => {
  let update = manager.updatePoolQuota(poolId, remainingFraction, resetTime, startMs);
  for (let i = 1; i < probes; i += 1) {
    update = manager.updatePoolQuota(
      poolId,
      remainingFraction,
      resetTime,
      startMs + i * REFILL_PROBE_STEP_MS
    );
  }
  return update;
};

const cliUsageEnvelope = (remainingFraction: number): string =>
  JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Claude and GPT models',
            description: '',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: remainingFraction,
                reset_time: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
              },
            ],
          },
        ],
      },
    },
  });

const creditsEnvelopeFor = (credits: number): string =>
  JSON.stringify({ command: { data: { remaining_credits: credits } } });

// Local discovery differs by platform command name, so every probe returns this one payload.
const conflictingDiscoveryExec =
  (port: number, csrfToken: string): ExecFileAsyncFn =>
  async (_file: string, args: readonly string[]) => {
    if (args.includes('/credits')) {
      return { stdout: creditsEnvelopeFor(5), stderr: '' };
    }
    const pid = '4242';
    return {
      stdout: [
        `"language_server.exe","${pid}","Console","1","123,456 K"`,
        `  TCP    127.0.0.1:${port}        0.0.0.0:0              LISTENING       ${pid}`,
        `${pid} language_server --csrf_token ${csrfToken} --https_server_port ${port - 1}`,
        `PORTS:${port}`,
      ].join('\n'),
      stderr: '',
    };
  };

// ==========================================
// Test Fixtures: 13 Antigravity Models
// ==========================================

// Local mirror of the response shape; the models module only exports the schema.
type LanguageServerResponse = z.infer<typeof LanguageServerResponseSchema>;

const SAMPLE_RESET_TIME_CLAUDE = new Date(Date.now() + 20 * 3600 * 1000).toISOString();
const SAMPLE_RESET_TIME_ARGON = new Date(Date.now() + 100 * 3600 * 1000).toISOString();
const SAMPLE_RESET_TIME_FLASH = new Date(Date.now() + 2 * 3600 * 1000).toISOString();

const createMock13ModelsResponse = (): LanguageServerResponse => ({
  clientModelConfigs: [
    {
      label: 'Gemini 4 Argon (Medium)',
      modelId: 'gemini-4-argon-medium',
      quotaInfo: {
        remainingFraction: 0.1699,
        resetTime: SAMPLE_RESET_TIME_ARGON,
      },
    },
    {
      label: 'Gemini 4 Argon (High)',
      modelId: 'gemini-4-argon-high',
      quotaInfo: {
        remainingFraction: 0.1699,
        resetTime: SAMPLE_RESET_TIME_ARGON,
      },
    },
    {
      label: 'Gemini 4 Argon (Low)',
      modelId: 'gemini-4-argon-low',
      quotaInfo: {
        remainingFraction: 0.1699,
        resetTime: SAMPLE_RESET_TIME_ARGON,
      },
    },
    {
      label: 'Gemini 3.8 Flash (High)',
      modelId: 'gemini-3.8-flash-high',
      quotaInfo: {
        remainingFraction: 0.8084,
        resetTime: SAMPLE_RESET_TIME_FLASH,
      },
    },
    {
      label: 'Gemini 3.8 Flash (Medium)',
      modelId: 'gemini-3.8-flash-medium',
      quotaInfo: {
        remainingFraction: 0.8084,
        resetTime: SAMPLE_RESET_TIME_FLASH,
      },
    },
    {
      label: 'Gemini 3.8 Flash (Low)',
      modelId: 'gemini-3.8-flash-low',
      quotaInfo: {
        remainingFraction: 0.8084,
        resetTime: SAMPLE_RESET_TIME_FLASH,
      },
    },
    {
      label: 'Claude Opus 5.5 (Low)',
      modelId: 'claude-opus-5-5-low',
      quotaInfo: {
        remainingFraction: 0.4944,
        resetTime: SAMPLE_RESET_TIME_CLAUDE,
      },
    },
    {
      label: 'Claude Opus 5.5 (Medium)',
      modelId: 'claude-opus-5-5-medium',
      quotaInfo: {
        remainingFraction: 0.4944,
        resetTime: SAMPLE_RESET_TIME_CLAUDE,
      },
    },
    {
      label: 'Claude Opus 5.5 (High)',
      modelId: 'claude-opus-5-5-high',
      quotaInfo: {
        remainingFraction: 0.4944,
        resetTime: SAMPLE_RESET_TIME_CLAUDE,
      },
    },
    {
      label: 'Claude Sonnet 5.5 (Low)',
      modelId: 'claude-sonnet-5-5-low',
      quotaInfo: {
        remainingFraction: 0.4944,
        resetTime: SAMPLE_RESET_TIME_CLAUDE,
      },
    },
    {
      label: 'Claude Sonnet 5.5 (Medium)',
      modelId: 'claude-sonnet-5-5-medium',
      quotaInfo: {
        remainingFraction: 0.4944,
        resetTime: SAMPLE_RESET_TIME_CLAUDE,
      },
    },
    {
      label: 'Claude Sonnet 5.5 (High)',
      modelId: 'claude-sonnet-5-5-high',
      quotaInfo: {
        remainingFraction: 0.4944,
        resetTime: SAMPLE_RESET_TIME_CLAUDE,
      },
    },
    {
      label: 'GPT-OSS 120B (Medium)',
      modelId: 'gpt-oss-120b-medium',
      quotaInfo: {
        remainingFraction: 0.4944,
        resetTime: SAMPLE_RESET_TIME_CLAUDE,
      },
    },
  ],
  clientModelSorts: [
    {
      name: 'Recommended',
      groups: [
        {
          modelLabels: [
            'Gemini 4 Argon (Medium)',
            'Claude Sonnet 5.5 (Medium)',
            'Gemini 3.8 Flash (Medium)',
          ],
        },
      ],
    },
  ],
});

describe('Milestone 2: Quota Sentry & RPC Engine', () => {
  // ==========================================
  // 1. Models & Pool Aggregation
  // ==========================================
  describe('1. Models & Pool Aggregator', () => {
    it('validates QuotaInfoSchema bounds', () => {
      assert.doesNotThrow(() => {
        QuotaInfoSchema.parse({
          remainingFraction: 0.5,
          resetTime: new Date().toISOString(),
        });
      });

      // Bound errors
      assert.throws(() => {
        QuotaInfoSchema.parse({
          remainingFraction: 1.5,
          resetTime: new Date().toISOString(),
        });
      });
      assert.throws(() => {
        QuotaInfoSchema.parse({
          remainingFraction: -0.1,
          resetTime: new Date().toISOString(),
        });
      });
    });

    it('accurately resolves canonical pool groups', () => {
      assert.equal(
        poolGroupForModelConfig({ modelId: 'claude-sonnet-5-5-high' })?.poolGroup,
        'claude'
      );
      assert.equal(
        poolGroupForModelConfig({ modelId: 'claude-opus-5-5-low' })?.poolGroup,
        'claude'
      );
      assert.equal(
        poolGroupForModelConfig({ modelId: 'gpt-oss-120b-medium' })?.poolGroup,
        'claude'
      );
      assert.equal(
        poolGroupForModelConfig({ modelId: 'gemini-4-argon-medium' })?.poolGroup,
        'gemini'
      );
      assert.equal(
        poolGroupForModelConfig({ modelId: 'gemini-3.8-flash-high' })?.poolGroup,
        'gemini'
      );
      assert.equal(
        poolGroupForModelConfig({ modelId: 'gemini-4-hydrogen-high' })?.poolGroup,
        'gemini'
      );
      // The display name follows the group, not the codename that resolved it.
      assert.equal(
        poolGroupForModelConfig({ modelId: 'gemini-4-argon-medium' })?.displayName,
        'Gemini Models'
      );
      assert.equal(poolGroupForModelConfig({ modelId: 'unknown-model-xyz' }), null);
    });

    it('attributes new codenames to the merged Gemini group without a bare pro match', () => {
      // Hydrogen is a Gemini codename no canonical list mentioned when this shipped.
      assert.equal(
        poolGroupForModelConfig({ modelId: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' })
          ?.poolGroup,
        'gemini'
      );
      // The orchestrator routes bill Gemini whichever codename they carry.
      assert.equal(
        poolGroupForModelConfig({
          modelId: 'gemini-pro-orchestrator-argon',
          label: 'Orchestrator (Argon)',
        })?.poolGroup,
        'gemini'
      );
    });

    it('treats an empty quotaInfo placeholder as absent telemetry instead of failing the parse', () => {
      const resetTime = new Date(Date.now() + 3600 * 1000).toISOString();
      const parsed = LanguageServerResponseSchema.parse({
        clientModelConfigs: [
          { label: 'Gemini 4 Carbon', modelId: 'gemini-4-carbon-disabled', quotaInfo: {} },
          {
            label: 'Gemini 4 Argon (High)',
            modelId: 'gemini-4-argon-high',
            disabled: true,
            tagDescription: 'Requires an Ultra plan',
            quotaInfo: { remainingFraction: 0.5, resetTime },
          },
          {
            label: 'Gemini 4 Hydrogen (High)',
            modelId: 'gemini-4-hydrogen-high',
            quotaInfo: { remainingFraction: 0.9, resetTime },
          },
        ],
      });

      // The placeholder carries no telemetry, so it parses as absent rather than throwing.
      assert.equal(parsed.clientModelConfigs[0]?.quotaInfo, undefined);
      assert.equal(parsed.clientModelConfigs[1]?.disabled, true);
      assert.equal(parsed.clientModelConfigs[1]?.tagDescription, 'Requires an Ultra plan');

      // A disabled listing echoes the pool's balance but must not author a pool of its own.
      const pools = aggregateQuotaPools(parsed.clientModelConfigs);
      assert.deepEqual(
        pools.map((pool) => pool.poolGroup),
        ['gemini']
      );
      assert.deepEqual(pools[0]?.models, ['Gemini 4 Hydrogen (High)']);
    });

    it('bills Gemini 4 Carbon to the merged Gemini pool and drops its disabled listing', () => {
      assert.equal(poolGroupForModelConfig({ modelId: 'gemini-4-carbon' })?.poolGroup, 'gemini');
      assert.equal(
        poolGroupForModelConfig({ modelId: 'gemini-4-carbon-high' })?.poolGroup,
        'gemini'
      );
      assert.equal(poolGroupForModelConfig({ modelId: 'gemini-4-carbon-disabled' }), null);

      const resetTime = new Date(Date.now() + 3600 * 1000).toISOString();
      // A `{}` placeholder only exists on the wire, so the response schema is what must tolerate it.
      const parsed = LanguageServerResponseSchema.parse({
        clientModelConfigs: [
          {
            label: 'Gemini 4 Hydrogen',
            modelId: 'gemini-4-hydrogen-high',
            quotaInfo: { remainingFraction: 0.7, resetTime },
          },
          {
            label: 'Gemini 4 Carbon',
            modelId: 'gemini-4-carbon',
            quotaInfo: { remainingFraction: 0.7, resetTime },
          },
          { label: 'Gemini 4 Carbon', modelId: 'gemini-4-carbon-disabled', quotaInfo: {} },
        ],
      });

      const pools = aggregateQuotaPools(parsed.clientModelConfigs);
      assert.equal(pools.length, 1);
      assert.equal(pools[0]?.poolGroup, 'gemini');
      assert.deepEqual(pools[0]?.models, ['Gemini 4 Carbon', 'Gemini 4 Hydrogen']);
    });

    it('folds every orchestrator route and codename into the merged Gemini group', () => {
      assert.equal(
        poolGroupForModelConfig({ modelId: 'gemini-pro-orchestrator' })?.poolGroup,
        'gemini'
      );
      assert.equal(
        poolGroupForModelConfig({
          modelId: 'gemini-pro-orchestrator',
          label: 'Orchestrator (Carbon)',
        })?.poolGroup,
        'gemini'
      );
      assert.equal(
        poolGroupForModelConfig({
          modelId: 'gemini-pro-orchestrator-neon',
          label: 'Orchestrator (Neon)',
        })?.poolGroup,
        'gemini'
      );
      assert.equal(
        poolGroupForModelConfig({ modelId: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' })
          ?.poolGroup,
        'gemini'
      );
      // A cascade entry may carry only one of the two signals, so each must resolve on its own.
      assert.equal(poolGroupForModelConfig({ modelId: 'gemini-4-neon' })?.poolGroup, 'gemini');
      assert.equal(poolGroupForModelConfig({ label: 'Gemini 4 Neon' })?.poolGroup, 'gemini');
      assert.equal(
        poolGroupForModelConfig({
          modelId: 'gemini-pro-orchestrator-argon',
          label: 'Orchestrator (Argon)',
        })?.poolGroup,
        'gemini'
      );
      assert.equal(
        poolGroupForModelConfig({ modelId: 'orchestrator-g1-pro' })?.poolGroup,
        'gemini'
      );
      assert.equal(poolGroupForModelConfig({ modelId: 'orchestrator-argon' })?.poolGroup, 'gemini');
    });

    it('resolves every pre-merge pool group id as an alias of the merged one', () => {
      const resetTime = new Date(Date.now() + 3600 * 1000).toISOString();
      const snapshots = snapshotsFromSentryState({
        pools: {
          'gemini-flash': { resetTime, remainingFraction: 0.5 },
          'gemini-flash:gemini-pro': { resetTime, remainingFraction: 0.3 },
          'gemini-hydrogen:hydrogen-wtu': { resetTime, remainingFraction: 0.2 },
          'gemini-argon:argon-wtu': { resetTime, remainingFraction: 0.1 },
        },
      });

      assert.deepEqual(
        snapshots.map((snapshot) => snapshot.poolGroup),
        ['gemini', 'gemini', 'gemini', 'gemini']
      );
      // The suffixed pools keep their own identity; only the group prefix moved.
      assert.deepEqual(
        snapshots.map((snapshot) => snapshot.poolId),
        ['gemini', 'gemini:gemini-pro', 'gemini:hydrogen-wtu', 'gemini:argon-wtu']
      );
    });

    it('attributes an unknown codename to the merged Gemini pool whose telemetry it matches', () => {
      const resetTime = new Date(Date.now() + 3600 * 1000).toISOString();
      const configs: LanguageServerModelConfig[] = [
        {
          label: 'Gemini 4 Argon',
          modelId: 'gemini-4-argon-high',
          quotaInfo: { remainingFraction: 0.6, resetTime },
        },
        {
          label: 'Gemini 3.8 Flash',
          modelId: 'gemini-3.8-flash-high',
          quotaInfo: { remainingFraction: 0.4, resetTime },
        },
        {
          label: 'Claude Sonnet 5.5',
          modelId: 'claude-sonnet-5-5-high',
          quotaInfo: { remainingFraction: 0.2, resetTime },
        },
        {
          label: 'Q7 Nebula',
          modelId: 'q7-nebula-high',
          quotaInfo: { remainingFraction: 0.4, resetTime },
        },
      ];

      const pools = aggregateQuotaPools(configs);
      const geminiPool = pools.find((p) => p.poolGroup === 'gemini');
      assert.ok(geminiPool);
      // Same telemetry as the merged Gemini pool, so the unknown codename joins its model list.
      assert.ok(geminiPool.models.includes('Q7 Nebula'));
      assert.equal(geminiPool.models.length, 3);
      // And it must not leak into another pool.
      assert.ok(!pools.find((p) => p.poolGroup === 'claude')?.models.includes('Q7 Nebula'));
    });

    it('drops an unknown codename whose telemetry matches no pool or matches several', () => {
      const resetTime = new Date(Date.now() + 3600 * 1000).toISOString();
      const otherResetTime = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
      const configs: LanguageServerModelConfig[] = [
        {
          label: 'Gemini 4 Argon',
          modelId: 'gemini-4-argon-high',
          quotaInfo: { remainingFraction: 0.5, resetTime },
        },
        {
          label: 'Claude Sonnet 5.5',
          modelId: 'claude-sonnet-5-5-high',
          quotaInfo: { remainingFraction: 0.5, resetTime },
        },
        // Identical telemetry on both pool groups, so the match is ambiguous and unusable.
        {
          label: 'Q7 Nebula',
          modelId: 'q7-nebula-high',
          quotaInfo: { remainingFraction: 0.5, resetTime },
        },
        // Telemetry that matches no pool at all.
        {
          label: 'Q8 Pulsar',
          modelId: 'q8-pulsar-high',
          quotaInfo: { remainingFraction: 0.37, resetTime: otherResetTime },
        },
      ];

      const pools = aggregateQuotaPools(configs);
      assert.equal(pools.length, 2);
      for (const pool of pools) {
        assert.ok(!pool.models.includes('Q7 Nebula'));
        assert.ok(!pool.models.includes('Q8 Pulsar'));
      }
    });

    it('pools 13 raw models into the merged Gemini group and the Claude group', () => {
      const sample = createMock13ModelsResponse();
      const snapshots = aggregateQuotaPools(sample.clientModelConfigs);

      assert.equal(snapshots.length, 2);

      const claudePool = snapshots.find((s) => s.poolGroup === 'claude');
      const geminiPool = snapshots.find((s) => s.poolGroup === 'gemini');

      assert.ok(claudePool);
      assert.ok(geminiPool);

      assert.equal(claudePool.poolGroup, 'claude');
      assert.equal(claudePool.poolId, 'claude');
      assert.equal(claudePool.displayName, 'Claude and GPT models');
      assert.equal(claudePool.remainingFraction, 0.4944);
      assert.equal(claudePool.models.length, 7); // 3 sonnet + 3 opus + 1 gpt-oss

      assert.equal(geminiPool.poolGroup, 'gemini');
      assert.equal(geminiPool.poolId, 'gemini');
      assert.equal(geminiPool.displayName, 'Gemini Models');
      // Argon (0.1699) drains the merged group harder than Flash (0.8084); the soonest deadline wins.
      assert.equal(geminiPool.remainingFraction, 0.1699);
      assert.equal(geminiPool.resetTime, SAMPLE_RESET_TIME_FLASH);
      assert.equal(geminiPool.models.length, 6); // 3 argon + 3 flash variants
    });

    it('calculates hours until reset and formats human readable time', () => {
      const now = Date.now();
      const in2Hours = new Date(now + 2 * 3600 * 1000).toISOString();
      const inPast = new Date(now - 1000).toISOString();

      assert.equal(calculateHoursUntilReset(in2Hours, now), 2);
      assert.equal(calculateHoursUntilReset(inPast, now), 0);
      assert.equal(calculateHoursUntilReset('invalid-date', now), 0);
    });

    it('handles models with null or missing quotaInfo safely', () => {
      const mixedConfigs: LanguageServerModelConfig[] = [
        {
          label: 'Claude Sonnet 5.5',
          modelId: 'claude-sonnet-5-5-high',
          quotaInfo: null,
        },
        {
          label: 'Gemini 4 Argon',
          modelId: 'gemini-4-argon-medium',
          quotaInfo: {
            remainingFraction: 0.5,
            resetTime: new Date(Date.now() + 50000).toISOString(),
          },
        },
      ];

      const pools = aggregateQuotaPools(mixedConfigs);
      assert.equal(pools.length, 1);
      assert.equal(pools[0]?.poolGroup, 'gemini');
    });
  });

  // ==========================================
  // 2. Sentry State Manager
  // ==========================================
  describe('2. Sentry State Manager & Persistence', () => {
    const testDir = join(
      tmpdir(),
      'test_sentry_state_' + Date.now() + '_' + Math.random().toString(36).slice(2)
    );
    const stateFile = join(testDir, 'state.json');
    // The ledger lives beside the state path and holds the file open, so every handle is closed
    // before the temp directory is removed.
    const opened: SentryStateManager[] = [];
    const openState = (statePath: string = stateFile): SentryStateManager => {
      const manager = new SentryStateManager(statePath);
      opened.push(manager);
      return manager;
    };

    beforeEach(() => {
      if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
      mkdirSync(testDir, { recursive: true });
    });

    afterEach(() => {
      for (const manager of opened) manager.close();
      opened.length = 0;
      if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
    });

    it('initializes clean default state when no ledger exists', async () => {
      const manager = openState(stateFile);
      const state = await manager.load();
      assert.equal(state.version, 1);
      assert.equal(state.lastProbeSource, 'unreachable');
      assert.deepEqual(state.pools, {});
    });

    it('persists state through the SQLite ledger and reloads it', async () => {
      const manager = openState(stateFile);
      await manager.load();

      manager.updateProbe('connect_rpc', '2026-10-19T14:00:00Z');
      manager.updatePoolQuota('claude', 0.49, '2026-10-20T12:00:00Z');
      manager.recordMilestoneFired('claude', 24);

      await manager.save();
      assert.equal(existsSync(join(testDir, 'state.db')), true);

      // Verify second manager loads exact state
      const manager2 = openState(stateFile);
      const loaded = await manager2.load();

      assert.equal(loaded.lastProbeSource, 'connect_rpc');
      assert.equal(loaded.pools['claude']?.remainingFraction, 0.49);
      assert.deepEqual(loaded.pools['claude']?.firedMilestones, ['24h']);
      assert.equal(manager2.isMilestoneFired('claude', 24), true);
      assert.equal(manager2.isMilestoneFired('claude', '24h'), true);
      assert.equal(manager2.isMilestoneFired('claude', 12), false);
    });

    it('detects cycle rollover and clears fired milestones once the stored deadline has passed', async () => {
      const manager = openState(stateFile);
      await manager.load();
      const nowMs = Date.parse('2026-10-20T09:00:00Z');

      // Cycle 1
      manager.updatePoolQuota('claude', 0.5, '2026-10-20T10:00:00Z', nowMs);
      manager.recordMilestoneFired('claude', 24);
      manager.recordMilestoneFired('claude', 12);
      assert.equal(manager.isMilestoneFired('claude', 24), true);

      // Cycle 2: the stored deadline elapsed and the probe reports the next one
      const rolledOver = manager.updatePoolQuota(
        'claude',
        0.95,
        '2026-10-21T10:00:00Z',
        nowMs + 2 * 3600 * 1000
      );
      assert.equal(rolledOver.cycleRolled, true);
      assert.equal(rolledOver.earlyReset, null);
      assert.equal(manager.isMilestoneFired('claude', 24), false);
      assert.equal(manager.isMilestoneFired('claude', 12), false);
      assert.deepEqual(manager.getPoolState('claude')?.firedMilestones, []);
    });

    it('quarantines a corrupt pre-SQLite state file and initializes fresh state', async () => {
      // Write corrupted JSON to the legacy state path the ledger imports from.
      writeFileSync(stateFile, '{"version": 1, "pools": INVALID_JSON_SYNTAX', 'utf-8');

      const manager = openState(stateFile);
      const state = await manager.load();

      assert.equal(state.version, 1);
      assert.deepEqual(state.pools, {});

      // Verify corrupted file was quarantined
      const quarantined = readdirSync(testDir).filter((f) => f.includes('.corrupt.'));
      assert.equal(quarantined.length, 1);
    });

    it('imports a legacy state file keyed by the pre-merge pool groups', async () => {
      writeFileSync(
        stateFile,
        JSON.stringify({
          version: 1,
          lastProbeAt: '2026-11-01T00:00:00Z',
          lastProbeSource: 'connect_rpc',
          pools: {
            'gemini-flash': {
              resetTime: '2026-11-20T00:00:00Z',
              remainingFraction: 0.4,
              firedMilestones: ['24h'],
            },
            'gemini-flash:gemini-pro': {
              resetTime: '2026-11-20T00:00:00Z',
              remainingFraction: 0.2,
              firedMilestones: [],
            },
            'gemini-hydrogen': {
              resetTime: '2026-11-25T00:00:00Z',
              remainingFraction: 0.9,
              firedMilestones: [],
            },
          },
          earlyResetNotice: {
            detectedAt: '2026-11-01T00:00:00Z',
            pools: [
              {
                poolId: 'gemini-flash',
                previousRemainingFraction: 0.1,
                remainingFraction: 0.9,
                previousResetTime: '2026-10-30T00:00:00Z',
                resetTime: '2026-11-20T00:00:00Z',
              },
            ],
          },
        }),
        'utf-8'
      );

      const manager = openState(stateFile);
      const state = await manager.load();

      assert.deepEqual(Object.keys(state.pools).sort(), ['gemini', 'gemini:gemini-pro']);
      // Both legacy Gemini keys collapse onto one id, so the newer quota cycle decides which
      // state survives; the suffixed pool keeps its own id with only the prefix rewritten.
      assert.equal(state.pools['gemini']?.remainingFraction, 0.9);
      assert.equal(state.pools['gemini:gemini-pro']?.remainingFraction, 0.2);
      assert.equal(state.earlyResetNotice?.pools[0]?.poolId, 'gemini');
      // A state file that imported cleanly is history, not corruption.
      assert.deepEqual(
        readdirSync(testDir).filter((f) => f.includes('.corrupt.')),
        []
      );
    });

    it('clears the early-reset notice when every pool it names is retired', async () => {
      const manager = openState(stateFile);
      await manager.load();

      const resetTime = '2026-11-20T00:00:00Z';
      manager.updatePoolQuota('claude', 0.9, resetTime);
      manager.updatePoolQuota('gemini:hydrogen-wtu', 0.9, resetTime);
      manager.recordEarlyResetNotice([
        {
          poolId: 'claude',
          previousRemainingFraction: 0.1,
          remainingFraction: 0.9,
          previousResetTime: '2026-11-10T00:00:00Z',
          resetTime,
        },
        {
          poolId: 'gemini:hydrogen-wtu',
          previousRemainingFraction: 0.1,
          remainingFraction: 0.9,
          previousResetTime: '2026-11-10T00:00:00Z',
          resetTime,
        },
      ]);

      // The probe now reports the merged Gemini pool alone; the retired pools must not linger,
      // but one short probe is not enough to retire them.
      assert.deepEqual(manager.reconcilePools(['gemini']), []);
      assert.deepEqual(manager.reconcilePools(['gemini']), []);
      const removed = manager.reconcilePools(['gemini']).sort();
      assert.deepEqual(removed, ['claude', 'gemini:hydrogen-wtu']);
      // An empty notice is not a notice: it must be dropped, not rendered as a shell.
      assert.equal(manager.getEarlyResetNotice(), null);

      const reopened = openState(stateFile);
      await reopened.load();
      assert.equal(reopened.getEarlyResetNotice(), null);
    });

    it('leaves a valid state file alone when the read fails for a reason other than its content', async () => {
      // A directory at the state path makes the read throw EISDIR, not a parse or validation error.
      const dirAsStatePath = join(testDir, 'state-as-dir');
      mkdirSync(dirAsStatePath, { recursive: true });

      const manager = openState(dirAsStatePath);
      const state = await manager.load();

      assert.equal(state.version, 1);
      assert.deepEqual(state.pools, {});
      // Quarantining here would rename a file nothing is wrong with; nothing may be created.
      const quarantined = readdirSync(testDir).filter((f) => f.includes('.corrupt.'));
      assert.equal(quarantined.length, 0);
    });

    it('lists a corrupt alert ledger without throwing or losing the page', () => {
      const { dir, cleanup } = makeTempDir('sentry_alert_ledger_hostile_');
      const db = new AppDatabase(join(dir, 'ledger.db'));

      try {
        const insert = db.getRawDb().prepare(
          `INSERT INTO alert_events
               (pool_id, reset_time, kind, milestone_hours, headroom_percent, fired_at, channels_json)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
        );
        insert.run(
          'gemini',
          '2026-11-27T00:00:00Z',
          'milestone',
          12,
          30,
          '2026-11-26T10:00:00Z',
          'not json'
        );
        insert.run('claude', '', 'milestone', -3, -50, 'garbage-date', '[]');
        insert.run('gemini', '', 'early_reset', null, null, '0000', '{"discord":{"success":true}}');

        const manager = new SentryStateManager({ db });

        for (const options of [
          { limit: 50 },
          { limit: 2 },
          { limit: Number.NaN },
          { limit: -5 },
          { before: 'garbage|nope' },
          { before: '2026-11-26T10:00:00Z|1' },
        ]) {
          const page = manager.listAlertEvents(options);
          assert.ok(page.events.length <= 3, 'a page cannot exceed the ledger');
          assert.ok(page.nextBefore === null || typeof page.nextBefore === 'string');
          for (const event of page.events) {
            assert.ok(Number.isFinite(event.id));
            assert.equal(typeof event.firedAt, 'string');
            // A row whose channels_json is unreadable degrades to "nothing recorded", never a throw.
            assert.equal(typeof event.channels, 'object');
            assert.ok(event.channels !== null);
          }
        }

        // The unreadable JSON is the only row with a milestone at that instant, and it is still listed.
        const all = manager.listAlertEvents({ limit: 50 });
        assert.equal(all.events.length, 3);
        assert.deepEqual(all.events.find((event) => event.poolId === 'claude')?.channels, {});
      } finally {
        db.close();
        cleanup();
      }
    });

    it('normalizes milestone keys consistently', () => {
      assert.equal(normalizeMilestoneKey(24), '24h');
      assert.equal(normalizeMilestoneKey('24h'), '24h');
      assert.equal(normalizeMilestoneKey('12'), '12h');
      assert.equal(normalizeMilestoneKey(3.5), '3.5h');
    });

    it('reports a premature reset when a used pool refills mid-cycle', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 48 * 3600 * 1000).toISOString();

      manager.updatePoolQuota('claude', 0.4, resetTime, nowMs);
      const update = confirmRefill(manager, 'claude', 1, resetTime, nowMs + 60_000);

      assert.equal(update.cycleRolled, false);
      assert.ok(update.earlyReset);
      assert.equal(update.earlyReset?.poolId, 'claude');
      assert.equal(update.earlyReset?.previousRemainingFraction, 0.4);
      assert.equal(update.earlyReset?.remainingFraction, 1);
      assert.equal(update.earlyReset?.previousResetTime, resetTime);
      assert.equal(update.earlyReset?.resetTime, resetTime);
    });

    it('holds a single refill probe on the confirmed cycle instead of rewriting it', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 48 * 3600 * 1000).toISOString();
      const firedAt = new Date(nowMs).toISOString();

      manager.updatePoolQuota('claude', 0.4, resetTime, nowMs);
      manager.recordMilestoneFired('claude', 24, firedAt);
      const samplesBefore = manager.getPoolState('claude')?.samples?.length ?? 0;

      const held = manager.updatePoolQuota('claude', 1, resetTime, nowMs + 60_000);

      assert.equal(held.cycleRolled, false);
      assert.equal(held.earlyReset, null);
      assert.deepEqual(held.heldState, { remainingFraction: 0.4, resetTime });
      const pool = manager.getPoolState('claude');
      assert.equal(pool?.remainingFraction, 0.4);
      assert.equal(pool?.resetTime, resetTime);
      assert.deepEqual(pool?.firedMilestones, ['24h']);
      assert.equal(pool?.lastAlertSentAt, firedAt);
      assert.equal(pool?.samples?.length, samplesBefore);
    });

    it('discards a two-probe spike that snaps back, and starts the run over', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 48 * 3600 * 1000).toISOString();

      manager.updatePoolQuota('claude', 0.4, resetTime, nowMs);
      const samplesBefore = manager.getPoolState('claude')?.samples?.length ?? 0;

      assert.ok(manager.updatePoolQuota('claude', 1, resetTime, nowMs + 60_000).heldState);
      assert.ok(manager.updatePoolQuota('claude', 1, resetTime, nowMs + 120_000).heldState);

      const snapBack = manager.updatePoolQuota('claude', 0.39, resetTime, nowMs + 180_000);
      assert.equal(snapBack.earlyReset, null);
      assert.equal(snapBack.heldState, undefined);
      assert.equal(manager.getPoolState('claude')?.remainingFraction, 0.39);
      // The two held probes wrote nothing, so the drain is the only sample on record.
      assert.equal(manager.getPoolState('claude')?.samples?.length, samplesBefore + 1);

      // The counter restarted with the snap-back, so this spike is a first hit again.
      const restart = manager.updatePoolQuota('claude', 1, resetTime, nowMs + 240_000);
      assert.equal(restart.earlyReset, null);
      assert.ok(restart.heldState);
      assert.equal(manager.getPoolState('claude')?.remainingFraction, 0.39);
    });

    it('commits the refill on the third consecutive probe', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 48 * 3600 * 1000).toISOString();

      manager.updatePoolQuota('claude', 0.4, resetTime, nowMs);
      const first = manager.updatePoolQuota('claude', 1, resetTime, nowMs + 60_000);
      const second = manager.updatePoolQuota('claude', 1, resetTime, nowMs + 120_000);
      const third = manager.updatePoolQuota('claude', 1, resetTime, nowMs + 180_000);

      assert.equal(first.earlyReset, null);
      assert.equal(second.earlyReset, null);
      assert.ok(first.heldState);
      assert.ok(second.heldState);
      assert.ok(third.earlyReset);
      assert.equal(third.heldState, undefined);
      assert.equal(third.earlyReset?.previousRemainingFraction, 0.4);
      assert.equal(manager.getPoolState('claude')?.remainingFraction, 1);

      // The run is spent: a later drain and spike needs its own three probes.
      manager.updatePoolQuota('claude', 0.4, resetTime, nowMs + 240_000);
      const later = manager.updatePoolQuota('claude', 1, resetTime, nowMs + 300_000);
      assert.equal(later.earlyReset, null);
      assert.ok(later.heldState);
    });

    it('treats an exact five-point refill as an early reset', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 48 * 3600 * 1000).toISOString();

      manager.updatePoolQuota('claude', 0.2, resetTime, nowMs);
      const refill = confirmRefill(manager, 'claude', 0.25, resetTime, nowMs + 60_000);
      assert.ok(refill.earlyReset);
    });

    it('reports a premature reset once per cycle when upstream flaps back and forth', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 48 * 3600 * 1000).toISOString();

      manager.updatePoolQuota('claude', 0.43, resetTime, nowMs);
      const refill = confirmRefill(manager, 'claude', 1, resetTime, nowMs + 60_000);
      assert.ok(refill.earlyReset);

      const recorded = manager.recordCycleAlert({
        poolId: 'claude',
        resetTime,
        kind: 'early_reset',
        firedAt: new Date(nowMs + 180_000).toISOString(),
      });
      assert.equal(recorded, true);
      assert.equal(manager.hasEarlyResetAlert('claude', resetTime), true);

      // Drain and refill again inside the same cycle: the ledger row is the dedupe key.
      const drain = manager.updatePoolQuota('claude', 0.43, resetTime, nowMs + 240_000);
      assert.equal(drain.earlyReset, null);
      const flap = confirmRefill(manager, 'claude', 1, resetTime, nowMs + 300_000);
      assert.equal(flap.earlyReset, null);
      assert.equal(manager.getPoolState('claude')?.remainingFraction, 1);
      assert.equal(
        manager.recordCycleAlert({
          poolId: 'claude',
          resetTime,
          kind: 'early_reset',
        }),
        false
      );
    });

    it('clears the dead cycle behind a deduped early reset that reports an idle epoch', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 48 * 3600 * 1000).toISOString();
      const nextReset = new Date(nowMs + 60 * 3600 * 1000).toISOString();
      const firedAt = new Date(nowMs).toISOString();

      for (const [poolId, idleResetTime] of [
        ['claude', ''],
        ['gemini', '1970-01-01T00:00:00Z'],
      ] as const) {
        manager.updatePoolQuota(poolId, 0.5, resetTime, nowMs);
        manager.updatePoolQuota(poolId, 0.4, resetTime, nowMs + 20 * 60_000);
        manager.recordMilestoneFired(poolId, 24, firedAt);
        // The cycle's early reset has already been told, so the refill below is deduped.
        manager.recordCycleAlert({ poolId, resetTime, kind: 'early_reset' });
        assert.equal(manager.getPoolState(poolId)?.samples?.length, 2, poolId);

        const update = confirmRefill(manager, poolId, 1, idleResetTime, nowMs + 30 * 60_000);

        assert.equal(update.cycleRolled, false, poolId);
        assert.equal(update.earlyReset, null, poolId);

        const pool = manager.getPoolState(poolId);
        assert.equal(pool?.resetTime, '', poolId);
        assert.deepEqual(pool?.firedMilestones, [], poolId);
        assert.equal(pool?.lastAlertSentAt, null, poolId);
        assert.equal(pool?.remainingFraction, 1, poolId);
        assert.equal(pool?.samples?.length, 1, poolId);
        assert.equal(pool?.samples?.[0]?.resetTime, '', poolId);
        assert.equal(pool?.samples?.[0]?.remainingFraction, 1, poolId);
      }

      // The next cycle must start on its own samples, not the drained fractions of the dead one.
      manager.updatePoolQuota('claude', 0.95, nextReset, nowMs + 50 * 60_000);
      const carried = manager.getPoolState('claude')?.samples ?? [];
      assert.equal(
        carried.every((sample) => sample.resetTime === nextReset),
        true
      );
      assert.equal(
        carried.some((sample) => sample.remainingFraction <= 0.5),
        false
      );
    });

    it('reports a premature reset again once the cycle has moved past the recorded one', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const firstReset = new Date(nowMs + 48 * 3600 * 1000).toISOString();
      const secondReset = new Date(nowMs + 96 * 3600 * 1000).toISOString();

      manager.updatePoolQuota('claude', 0.2, firstReset, nowMs);
      manager.recordCycleAlert({ poolId: 'claude', resetTime: firstReset, kind: 'early_reset' });

      // The deadline rolls on its own, then the refill lands inside the new cycle.
      manager.updatePoolQuota('claude', 0.15, secondReset, nowMs + 60_000);
      const next = confirmRefill(manager, 'claude', 1, secondReset, nowMs + 120_000);

      assert.equal(next.earlyReset?.previousResetTime, secondReset);
      assert.equal(next.earlyReset?.resetTime, secondReset);
    });

    it('reports a premature reset when the refill also moves the reset deadline', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const firstReset = new Date(nowMs + 24 * 3600 * 1000).toISOString();
      const secondReset = new Date(nowMs + 7 * 24 * 3600 * 1000).toISOString();

      manager.updatePoolQuota('gemini', 0.2, firstReset, nowMs);
      const update = confirmRefill(manager, 'gemini', 1, secondReset, nowMs + 60_000);

      assert.equal(update.cycleRolled, false);
      assert.equal(update.earlyReset?.previousResetTime, firstReset);
      assert.equal(update.earlyReset?.resetTime, secondReset);
    });

    it('clears fired milestones and lastAlertSentAt when an early reset advances to a later deadline', async () => {
      const manager = openState(stateFile);
      await manager.load();
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const firstReset = new Date(nowMs + 24 * 3600 * 1000).toISOString();
      const secondReset = new Date(nowMs + 7 * 24 * 3600 * 1000).toISOString();
      const firedAt = new Date(nowMs).toISOString();

      manager.updatePoolQuota('claude', 0.2, firstReset, nowMs);
      manager.recordMilestoneFired('claude', 24, firedAt);
      manager.recordMilestoneFired('claude', 12, firedAt);
      assert.deepEqual(manager.getPoolState('claude')?.firedMilestones, ['24h', '12h']);
      assert.equal(manager.getPoolState('claude')?.lastAlertSentAt, firedAt);

      const update = confirmRefill(manager, 'claude', 1, secondReset, nowMs + 60_000);
      assert.equal(update.cycleRolled, false);
      assert.ok(update.earlyReset);
      assert.deepEqual(manager.getPoolState('claude')?.firedMilestones, []);
      assert.equal(manager.getPoolState('claude')?.lastAlertSentAt, null);
      assert.equal(manager.isMilestoneFired('claude', 24), false);

      // Verify the cleared ledger was persisted to SQLite, not only in memory.
      const reloaded = openState(stateFile);
      await reloaded.load();
      assert.deepEqual(reloaded.getPoolState('claude')?.firedMilestones, []);
      assert.equal(reloaded.getPoolState('claude')?.lastAlertSentAt, null);
    });

    it('ignores a never-used pool whose reset time merely floats forward', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');

      manager.updatePoolQuota('gemini', 1, new Date(nowMs + 3 * 3600 * 1000).toISOString(), nowMs);
      const update = manager.updatePoolQuota(
        'gemini',
        1,
        new Date(nowMs + 4 * 3600 * 1000).toISOString(),
        nowMs + 60_000
      );

      assert.equal(update.cycleRolled, false);
      assert.equal(update.earlyReset, null);
      assert.equal(manager.getEarlyResetNotice(), null);
    });

    it('ignores a refill inside the five-minute guard before the scheduled reset', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 4 * 60_000).toISOString();

      manager.updatePoolQuota('claude', 0.1, resetTime, nowMs);
      const update = manager.updatePoolQuota('claude', 1, resetTime, nowMs + 30_000);

      assert.equal(update.earlyReset, null);
    });

    it('ignores a gain below five percentage points', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 24 * 3600 * 1000).toISOString();

      manager.updatePoolQuota('claude', 0.5, resetTime, nowMs);
      const update = manager.updatePoolQuota('claude', 0.54, resetTime, nowMs + 60_000);

      assert.equal(update.earlyReset, null);
    });

    it('keeps only the newest early reset notice and persists it until dismissed', async () => {
      const manager = openState(stateFile);
      await manager.load();

      manager.recordEarlyResetNotice(
        [
          {
            poolId: 'claude',
            previousRemainingFraction: 0.3,
            remainingFraction: 1,
            previousResetTime: '2026-11-16T12:00:00.000Z',
            resetTime: '2026-11-16T12:00:00.000Z',
          },
        ],
        '2026-11-14T12:00:00.000Z'
      );
      manager.recordEarlyResetNotice(
        [
          {
            poolId: 'gemini',
            previousRemainingFraction: 0.1,
            remainingFraction: 0.95,
            previousResetTime: '2026-11-17T12:00:00.000Z',
            resetTime: '2026-11-17T12:00:00.000Z',
          },
        ],
        '2026-11-14T13:00:00.000Z'
      );

      const notice = manager.getEarlyResetNotice();
      assert.equal(notice?.detectedAt, '2026-11-14T13:00:00.000Z');
      assert.deepEqual(
        notice?.pools.map((p) => p.poolId),
        ['gemini']
      );

      await manager.save();

      const reloaded = openState(stateFile);
      await reloaded.load();
      assert.equal(reloaded.getEarlyResetNotice()?.pools[0]?.poolId, 'gemini');

      assert.equal(reloaded.dismissEarlyResetNotice(), true);
      assert.equal(reloaded.getEarlyResetNotice(), null);
      assert.equal(reloaded.dismissEarlyResetNotice(), false);
    });

    it('keeps the fired milestones when the same reset instant is re-rendered differently', async () => {
      const manager = openState(stateFile);
      await manager.load();
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = '2026-11-20T22:00:00Z';

      manager.updatePoolQuota('claude', 0.5, resetTime, nowMs);
      manager.recordMilestoneFired('claude', 24);

      // Same instant, different rendering: this is not a new cycle.
      const sameInstant = manager.updatePoolQuota(
        'claude',
        0.5,
        '2026-11-20T22:00:00.000Z',
        nowMs + 60_000
      );
      assert.equal(sameInstant.cycleRolled, false);
      assert.equal(manager.isMilestoneFired('claude', 24), true);
      assert.deepEqual(manager.getPoolState('claude')?.firedMilestones, ['24h']);

      // A deadline that moves earlier is a new cycle and re-arms the milestones.
      const newCycle = manager.updatePoolQuota(
        'claude',
        0.5,
        new Date(Date.parse(resetTime) - 60_000).toISOString(),
        nowMs + 120_000
      );
      assert.equal(newCycle.cycleRolled, true);
      assert.equal(manager.isMilestoneFired('claude', 24), false);
      assert.deepEqual(manager.getPoolState('claude')?.firedMilestones, []);
    });

    it('keeps the stored deadline and fired milestones when a probe loses the reset time', async () => {
      const manager = openState(stateFile);
      await manager.load();

      manager.updatePoolQuota('claude', 0.5, '2026-11-20T22:00:00Z');
      manager.recordMilestoneFired('claude', 24);

      const lost = manager.updatePoolQuota('claude', 0.5, '');
      assert.equal(lost.cycleRolled, false);
      assert.equal(manager.getPoolState('claude')?.resetTime, '2026-11-20T22:00:00.000Z');
      assert.equal(manager.isMilestoneFired('claude', 24), true);
    });

    it('adopts a later deadline as the same cycle so the ladder and burn history survive', () => {
      const manager = openState(stateFile);
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const storedReset = new Date(nowMs + 48 * 3600 * 1000).toISOString();
      const laterReset = new Date(Date.parse(storedReset) + 1000).toISOString();
      const firedAt = new Date(nowMs).toISOString();

      manager.updatePoolQuota('claude', 0.6, storedReset, nowMs);
      manager.recordMilestoneFired('claude', 24, firedAt);

      const update = manager.updatePoolQuota('claude', 0.55, laterReset, nowMs + 11 * 60_000);
      const pool = manager.getPoolState('claude');

      assert.equal(update.cycleRolled, false);
      assert.equal(update.earlyReset, null);
      assert.equal(pool?.resetTime, laterReset);
      assert.deepEqual(pool?.firedMilestones, ['24h']);
      assert.equal(pool?.lastAlertSentAt, firedAt);
      assert.equal(pool?.samples?.length, 2);
      assert.equal(
        pool?.samples?.every((sample) => sample.resetTime === laterReset),
        true
      );
    });

    it('does not resurrect a dismissed notice, because a dismissal is already committed', async () => {
      const manager = openState(stateFile);
      await manager.load();
      manager.recordEarlyResetNotice(
        [
          {
            poolId: 'claude',
            previousRemainingFraction: 0.3,
            remainingFraction: 1,
            previousResetTime: '2026-11-16T12:00:00.000Z',
            resetTime: '2026-11-16T12:00:00.000Z',
          },
        ],
        '2026-11-14T12:00:00.000Z'
      );

      manager.dismissEarlyResetNotice();
      await manager.save();

      const reloaded = openState(stateFile);
      await reloaded.load();
      assert.equal(reloaded.getEarlyResetNotice(), null);
    });

    it('keeps the newest state when two mutations land back to back', async () => {
      const manager = openState(stateFile);
      await manager.load();

      manager.updateProbe('cli', '2026-11-14T00:00:00.000Z');
      const first = manager.save();
      manager.updateProbe('connect_rpc', '2026-11-14T00:01:00.000Z');
      const second = manager.save();
      // `save()` is a compatibility no-op: the mutations were already durable.
      await Promise.all([first, second]);

      const reloaded = openState(stateFile);
      await reloaded.load();
      assert.equal(reloaded.getState().lastProbeSource, 'connect_rpc');
    });

    it('records a delivered alert in both alert_events and pool_milestones', () => {
      const manager = openState(stateFile);
      const resetTime = '2026-11-21T22:00:00.000Z';

      manager.updatePoolQuota('claude', 0.4, resetTime);
      manager.recordDeliveredAlert({
        poolId: 'claude',
        resetTime,
        milestoneHours: 24,
        headroomPercent: 40,
        channels: { console: { success: true } },
        firedAt: '2026-11-20T22:00:00.000Z',
      });

      const page = manager.listAlertEvents();
      assert.equal(page.events.length, 1);
      assert.equal(page.events[0]?.kind, 'milestone');
      assert.equal(page.events[0]?.milestoneHours, 24);
      assert.equal(page.events[0]?.headroomPercent, 40);
      assert.deepEqual(page.events[0]?.channels, { console: { success: true } });
      assert.equal(
        DeliveryChannelResultSchema.parse({ success: false, suppressed: true }).suppressed,
        true
      );
      assert.equal(manager.isMilestoneFired('claude', 24), true);

      // A second identical delivery is deduped by the unique key in both tables.
      manager.recordDeliveredAlert({
        poolId: 'claude',
        resetTime,
        milestoneHours: 24,
        headroomPercent: 40,
      });
      assert.equal(manager.listAlertEvents().events.length, 1);

      // And the milestone row survives a reload, which is what stops a re-alert after a restart.
      const reloaded = openState(stateFile);
      assert.equal(reloaded.isMilestoneFired('claude', 24), true);
      assert.equal(reloaded.listAlertEvents().events.length, 1);
    });

    it('keeps a suppressed early-reset dedupe marker outside alert history', () => {
      const manager = openState(stateFile);
      const resetTime = '2026-11-21T22:00:00.000Z';

      const recorded = manager.recordCycleAlert({
        poolId: 'claude',
        resetTime,
        kind: 'early_reset',
        suppressed: true,
      });
      assert.equal(recorded, true);
      assert.equal(manager.hasEarlyResetAlert('claude', resetTime), true);
      assert.equal(manager.listAlertEvents().events.length, 0);

      const duplicate = manager.recordCycleAlert({
        poolId: 'claude',
        resetTime,
        kind: 'early_reset',
        suppressed: true,
      });
      assert.equal(duplicate, false);

      const reloaded = openState();
      assert.equal(reloaded.hasEarlyResetAlert('claude', resetTime), true);
      assert.equal(reloaded.listAlertEvents().events.length, 0);

      assert.equal(reloaded.clearAlertEvents(), 0);
      assert.equal(reloaded.hasEarlyResetAlert('claude', resetTime), true);
    });

    it('keeps an early-reset event after its notice is dismissed', () => {
      const manager = openState(stateFile);
      const previousResetTime = '2026-11-16T12:00:00.000Z';

      manager.updatePoolQuota('claude', 0.4, previousResetTime);
      manager.recordEarlyResetNotice(
        [
          {
            poolId: 'claude',
            previousRemainingFraction: 0.4,
            remainingFraction: 1,
            previousResetTime,
            resetTime: previousResetTime,
          },
        ],
        '2026-11-14T12:00:00.000Z'
      );
      manager.recordCycleAlert({
        poolId: 'claude',
        resetTime: previousResetTime,
        kind: 'early_reset',
        headroomPercent: 100,
        firedAt: '2026-11-14T12:00:00.000Z',
      });
      // The same premature reset observed twice is one event: `milestone_hours` is NULL here, and
      // the partial unique index is what makes that dedupe hold.
      manager.recordCycleAlert({
        poolId: 'claude',
        resetTime: previousResetTime,
        kind: 'early_reset',
        headroomPercent: 100,
        firedAt: '2026-11-14T12:05:00.000Z',
      });

      assert.equal(manager.dismissEarlyResetNotice(), true);
      assert.equal(manager.getEarlyResetNotice(), null);

      const events = manager.listAlertEvents().events;
      assert.equal(events.length, 1);
      assert.equal(events[0]?.kind, 'early_reset');
      assert.equal(events[0]?.milestoneHours, null);
      assert.equal(events[0]?.resetTime, previousResetTime);
    });

    it('paginates alert history newest-first with a keyset cursor', () => {
      const manager = openState(stateFile);
      const resetTime = '2026-11-21T22:00:00.000Z';

      for (let i = 0; i < 5; i++) {
        manager.recordDeliveredAlert({
          poolId: i % 2 === 0 ? 'claude' : 'gemini',
          resetTime,
          milestoneHours: 24 - i,
          headroomPercent: 40 + i,
          firedAt: `2026-11-20T2${i}:00:00.000Z`,
        });
      }

      const firstPage = manager.listAlertEvents({ limit: 2 });
      assert.equal(firstPage.events.length, 2);
      assert.equal(firstPage.events[0]?.milestoneHours, 20);
      assert.ok(firstPage.nextBefore);

      const exact = manager.listAlertEvents({ limit: 5 });
      assert.equal(exact.events.length, 5);
      assert.equal(exact.nextBefore, null, 'a page that fills the limit exactly has no next page');

      const secondPage = manager.listAlertEvents({ limit: 2, before: firstPage.nextBefore });
      assert.equal(secondPage.events.length, 2);
      assert.equal(secondPage.events[0]?.milestoneHours, 22);

      const lastPage = manager.listAlertEvents({ limit: 2, before: secondPage.nextBefore });
      assert.equal(lastPage.events.length, 1);
      assert.equal(lastPage.nextBefore, null);

      // A pool filter narrows the same ledger without disturbing the order.
      const filtered = manager.listAlertEvents({ poolId: 'claude' });
      assert.deepEqual(
        filtered.events.map((event) => event.poolId),
        ['claude', 'claude', 'claude']
      );

      // Clearing alert history hides existing rows while preserving cycle deduplication.
      manager.recordCycleAlert({
        poolId: 'gemini',
        resetTime: '2026-04-12T10:00:00Z',
        kind: 'early_reset',
        headroomPercent: 100,
        firedAt: '2026-04-12T06:00:00Z',
      });
      const cleared = manager.clearAlertEvents();
      assert.equal(cleared, 6);
      assert.equal(manager.listAlertEvents().events.length, 0);
      assert.equal(manager.hasEarlyResetAlert('gemini', '2026-04-12T10:00:00Z'), true);
    });
  });

  // ==========================================
  // 3. Quota Evaluator Math & Late-Wake Anti-Spam
  // ==========================================
  describe('3. Quota Evaluator Math & Late-Wake Reconciliation', () => {
    it('collapses a pre-merge Claude pool id onto the group it was merged into', () => {
      assert.equal(upgradePoolGroupId('sonnet'), 'claude');
      assert.equal(upgradePoolGroupId('3p:p1'), 'claude:p1');

      const snapshots = snapshotsFromSentryState(
        {
          pools: {
            sonnet: { resetTime: '2026-11-26T09:00:00.000Z', remainingFraction: 0.8 },
            claude: { resetTime: '2026-11-26T09:00:00.000Z', remainingFraction: 0.2 },
          },
        },
        Date.parse('2026-11-26T00:00:00Z')
      );
      assert.deepEqual(
        [...new Set(snapshots.map((snapshot) => snapshot.poolId))],
        ['claude'],
        'one account must not be reported as two Claude pools'
      );
      assert.equal(snapshots.length, 1, 'duplicate legacy keys must collapse to one snapshot');
    });

    it('does not resurrect a milestone a cycle roll retired', () => {
      const { dir, cleanup } = makeTempDir('sentry_cycle_roll_');
      const dbPath = join(dir, 'state.db');
      const first = new SentryStateManager({ db: new AppDatabase(dbPath) });
      const now = Date.parse('2026-11-25T00:00:00Z');
      const reset = new Date(now + 20 * 3600 * 1000).toISOString();

      first.updatePoolQuota('claude', 0.5, reset, now);
      first.recordMilestoneFired('claude', '24h', new Date(now).toISOString());
      assert.deepEqual(first.getPoolState('claude')?.firedMilestones, ['24h']);

      // The deadline jitters forward (same cycle), then back onto the instant the ledger already knows.
      const jittered = new Date(now + 20 * 3600 * 1000 + 1000).toISOString();
      first.updatePoolQuota('claude', 0.5, jittered, now + 1000);
      const rolled = first.updatePoolQuota('claude', 0.5, reset, now + 2000);
      assert.equal(rolled?.cycleRolled, true);
      assert.deepEqual(first.getPoolState('claude')?.firedMilestones, []);

      // A restart must not read the retired milestone back out of the ledger.
      const second = new SentryStateManager({ db: new AppDatabase(dbPath) });
      assert.deepEqual(second.getPoolState('claude')?.firedMilestones, []);
      cleanup();
    });

    it('compares the raw fraction against the threshold, not its rounded display value', () => {
      const evaluator = new QuotaEvaluator({
        milestoneHours: [24, 12, 3],
        alertThresholdPercent: 25,
      });

      const now = Date.parse('2026-11-14T12:00:00Z');
      const makeSnapshot = (remainingFraction: number) => ({
        poolId: 'claude',
        poolGroup: 'claude' as const,
        displayName: 'Claude 5.5 / Opus',
        remainingFraction,
        resetTime: new Date(now + 23 * 3600 * 1000).toISOString(), // inside the 24h milestone
        hoursUntilReset: 23,
        models: ['Claude Sonnet 5.5'],
      });

      // 24.95% rounds to 25.0 for display but is still below a 25% floor.
      assert.equal(evaluator.evaluatePool(makeSnapshot(0.2495), [], now).alert, null);

      const atFloor = evaluator.evaluatePool(makeSnapshot(0.25), [], now);
      assert.ok(atFloor.alert);
      assert.equal(atFloor.alert.milestoneHours, 24);
    });

    it('counts an exact percent threshold even when the binary product drifts below it', () => {
      const evaluator = new QuotaEvaluator({ milestoneHours: [24], alertThresholdPercent: 29 });
      const now = Date.parse('2026-11-14T12:00:00Z');
      const result = evaluator.evaluatePool(
        {
          poolId: 'claude',
          poolGroup: 'claude' as const,
          displayName: 'Claude 5.5 / Opus',
          remainingFraction: 0.29,
          resetTime: new Date(now + 23 * 3600 * 1000).toISOString(),
          hoursUntilReset: 23,
          models: ['Claude Sonnet 5.5'],
        },
        [],
        now
      );
      assert.ok(result.alert);
      assert.equal(result.alert.milestoneHours, 24);
    });

    it('never resolves an empty window list, so milestones cannot be silenced', () => {
      const constructed = new QuotaEvaluator({ milestoneHours: [] });
      assert.deepEqual(constructed.milestoneHours, [48, 24, 12]);

      const updated = new QuotaEvaluator({ milestoneHours: [36, 18, 6] });
      updated.updateConfig({ milestoneHours: [] });
      assert.deepEqual(updated.milestoneHours, [36, 18, 6]);
    });

    it('suppresses alert when reset deadline has already passed', () => {
      const evaluator = new QuotaEvaluator({
        milestoneHours: [24, 12, 3],
        alertThresholdPercent: 25,
      });

      const now = Date.now();
      const snapshot = {
        poolId: 'claude',
        poolGroup: 'claude' as const,
        displayName: 'Claude 5.5 / Opus',
        remainingFraction: 0.5,
        resetTime: new Date(now - 1000).toISOString(), // Past
        hoursUntilReset: 0,
        models: ['Claude Sonnet 5.5'],
      };

      const result = evaluator.evaluatePool(snapshot, [], now);
      assert.equal(result.alert, null);
    });

    it('progressively triggers 24h, 12h, and 3h milestones in order', () => {
      const evaluator = new QuotaEvaluator({
        milestoneHours: [24, 12, 3],
        alertThresholdPercent: 25,
      });

      const resetTime = new Date('2026-10-20T12:00:00Z').getTime();
      const makeSnapshot = (now: number) => ({
        poolId: 'claude',
        poolGroup: 'claude' as const,
        displayName: 'Claude 5.5 / Opus',
        remainingFraction: 0.5,
        resetTime: new Date(resetTime).toISOString(),
        hoursUntilReset: (resetTime - now) / 3600000,
        models: ['Claude Sonnet 5.5'],
      });

      const fired: (number | string)[] = [];

      // Step 1: 23 hours remaining -> fires 24h
      const now1 = resetTime - 23 * 3600 * 1000;
      const r1 = evaluator.evaluatePool(makeSnapshot(now1), fired, now1);
      assert.ok(r1.alert);
      assert.equal(r1.alert.milestoneHours, 24);
      fired.push(r1.alert.milestoneHours);

      // Step 2: 15 hours remaining -> 24h already fired, 12h not reached yet
      const now2 = resetTime - 15 * 3600 * 1000;
      const r2 = evaluator.evaluatePool(makeSnapshot(now2), fired, now2);
      assert.equal(r2.alert, null);

      // Step 3: 11 hours remaining -> fires 12h
      const now3 = resetTime - 11 * 3600 * 1000;
      const r3 = evaluator.evaluatePool(makeSnapshot(now3), fired, now3);
      assert.ok(r3.alert);
      assert.equal(r3.alert.milestoneHours, 12);
      fired.push(r3.alert.milestoneHours);

      // Step 4: 2.5 hours remaining -> fires 3h
      const now4 = resetTime - 2.5 * 3600 * 1000;
      const r4 = evaluator.evaluatePool(makeSnapshot(now4), fired, now4);
      assert.ok(r4.alert);
      assert.equal(r4.alert.milestoneHours, 3);
      fired.push(r4.alert.milestoneHours);

      // Step 5: 1 hour remaining -> all milestones fired
      const now5 = resetTime - 1 * 3600 * 1000;
      const r5 = evaluator.evaluatePool(makeSnapshot(now5), fired, now5);
      assert.equal(r5.alert, null);
    });

    it('late-wake anti-spam: triggers ONLY most urgent milestone and supersedes larger windows', () => {
      const evaluator = new QuotaEvaluator({
        milestoneHours: [24, 12, 3],
        alertThresholdPercent: 25,
      });

      const resetTime = new Date('2026-10-20T12:00:00Z').getTime();

      // Daemon wakes at 2 hours remaining (crossing 24h, 12h, and 3h simultaneously)
      const now = resetTime - 2 * 3600 * 1000;
      const snapshot = {
        poolId: 'claude',
        poolGroup: 'claude' as const,
        displayName: 'Claude 5.5 / Opus',
        remainingFraction: 0.6,
        resetTime: new Date(resetTime).toISOString(),
        hoursUntilReset: 2,
        models: ['Claude Sonnet 5.5'],
      };

      const result = evaluator.evaluatePool(snapshot, [], now);

      assert.ok(result.alert);
      // Most urgent is 3
      assert.equal(result.alert.milestoneHours, 3);
      // Superseded are 24 and 12
      const superseded = result.supersededMilestones.toSorted();
      assert.deepEqual(superseded, [12, 24]);
    });

    it('evaluates snapshots and integrates with SentryStateManager seamlessly', () => {
      // Never the default `data/state.json`: a test must not write into the repository.
      const { dir, cleanup } = makeTempDir('sentry_evaluator_');
      const stateManager = new SentryStateManager({
        db: new AppDatabase(join(dir, 'evaluator.db')),
      });
      const evaluator = new QuotaEvaluator({
        milestoneHours: [24, 12, 3],
        alertThresholdPercent: 25,
      });

      const resetTime = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
      const snapshots = [
        {
          poolId: 'claude',
          poolGroup: 'claude' as const,
          displayName: 'Claude 5.5 / Opus',
          remainingFraction: 0.5,
          resetTime,
          hoursUntilReset: 2,
          models: ['Claude Sonnet 5.5'],
        },
      ];

      try {
        // First run: fires 3h milestone, supersedes 24 and 12
        const alerts = evaluator.evaluate(snapshots, stateManager);
        assert.equal(alerts.length, 1);
        assert.equal(alerts[0]?.milestoneHours, 3);

        assert.equal(stateManager.isMilestoneFired('claude', 3), true);
        assert.equal(stateManager.isMilestoneFired('claude', 12), true);
        assert.equal(stateManager.isMilestoneFired('claude', 24), true);

        // Second run immediately after: zero new alerts
        const alerts2 = evaluator.evaluate(snapshots, stateManager);
        assert.equal(alerts2.length, 0);
      } finally {
        stateManager.close();
        cleanup();
      }
    });
  });

  // ==========================================
  // 4. Connect-RPC Quota Client & Fallbacks
  // ==========================================
  describe('4. CLI Quota Probe & Connect-RPC Client', () => {
    let mockServer: Server;
    let mockPort: number;
    let lastReceivedHeaders: Record<string, string | string[] | undefined> = {};
    let lastReceivedBody = '';
    let mockResponseStatus = 200;
    let mockResponseBody: unknown = createMock13ModelsResponse();

    beforeEach(async () => {
      mockResponseStatus = 200;
      mockResponseBody = createMock13ModelsResponse();

      await new Promise<void>((resolve) => {
        mockServer = createServer((req, res) => {
          lastReceivedHeaders = req.headers;
          let body = '';
          req.on('data', (chunk) => {
            body += chunk;
          });
          req.on('end', () => {
            lastReceivedBody = body;

            if (req.method !== 'POST') {
              res.statusCode = 405;
              res.end('Method Not Allowed');
              return;
            }

            if (req.headers['x-codeium-csrf-token'] !== 'valid-test-token') {
              res.statusCode = 401;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ code: 'unauthenticated', message: 'invalid CSRF token' }));
              return;
            }

            if (!req.headers['content-type']?.includes('application/json')) {
              res.statusCode = 415;
              res.end('Unsupported Media Type');
              return;
            }

            res.statusCode = mockResponseStatus;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(mockResponseBody));
          });
        });

        mockServer.listen(0, '127.0.0.1', () => {
          const addr = mockServer.address() as { port: number };
          mockPort = addr.port;
          resolve();
        });
      });
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => {
        mockServer.close(() => resolve());
      });
    });

    it('queries Connect-RPC endpoint with proper headers and empty body', async () => {
      const client = new ConnectRpcQuotaClient({
        port: mockPort,
        csrfToken: 'valid-test-token',
        enableCli: false,
        enableProcessDiscovery: false,
      });

      const snapshots = await client.fetchQuota();

      assert.equal(snapshots.length, 2);
      assert.equal(lastReceivedHeaders['x-codeium-csrf-token'], 'valid-test-token');
      assert.equal(lastReceivedHeaders['content-type'], 'application/json');
      assert.equal(lastReceivedBody, '{}');
    });

    it('falls back to secondary port when primary port is unreachable', async () => {
      // Primary port unreachable (unused port 59999), secondary port is mockPort
      const client = new ConnectRpcQuotaClient({
        port: 59999,
        fallbackPorts: [59999, mockPort],
        csrfToken: 'valid-test-token',
        enableCli: false,
        enableProcessDiscovery: false,
        timeoutMs: 1000,
      });

      const snapshots = await client.fetchQuota();
      assert.equal(snapshots.length, 2);
    });

    it('fails closed when the CLI can only report models, not quota', async () => {
      // Mock execFileFn simulating successful CLI output
      const mockExecFile = async () => {
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'models',
              data: {
                models: [
                  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
                  { id: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)' },
                  { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
                ],
              },
            },
          }),
          stderr: '',
        };
      };

      const client = new ConnectRpcQuotaClient({
        port: 59999, // unreachable
        fallbackPorts: [59999],
        csrfToken: 'invalid',
        enableCli: true,
        enableProcessDiscovery: false,
        timeoutMs: 500,
        execFileFn: mockExecFile,
      });

      // Detected pools are reported as unknown rather than invented at 100% headroom,
      // so the probe reports failure and dispatch stays locked.
      await assert.rejects(async () => {
        await client.fetchQuota();
      });
    });

    it('throws LanguageServerError with code LANGUAGE_SERVER_UNAVAILABLE when all options fail', async () => {
      const mockFailingExec = async () => {
        throw new Error('agy CLI executable not found in PATH');
      };

      const client = new ConnectRpcQuotaClient({
        port: 59999,
        fallbackPorts: [59999],
        csrfToken: 'invalid',
        enableCli: true,
        enableProcessDiscovery: false,
        timeoutMs: 500,
        execFileFn: mockFailingExec,
      });

      await assert.rejects(
        async () => {
          await client.fetchQuota();
        },
        (err: unknown) => {
          assert.ok(err instanceof LanguageServerError);
          assert.equal(err.code, 'LANGUAGE_SERVER_UNAVAILABLE');
          return true;
        }
      );
    });

    it('fails loud when agy /usage returns no quota groups instead of recycling stale cache', async () => {
      const mockExecFile = async () => ({
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'models',
            data: { models: [{ id: 'claude-sonnet-5-5-high' }] },
          },
        }),
        stderr: '',
      });

      const client = new ConnectRpcQuotaClient({
        port: 59999,
        fallbackPorts: [59999],
        enableCli: true,
        enableProcessDiscovery: false,
        timeoutMs: 500,
        execFileFn: mockExecFile,
      });

      await assert.rejects(
        () => client.fetchQuota(),
        (err: unknown) => {
          assert.ok(err instanceof LanguageServerError);
          assert.equal(err.code, 'LANGUAGE_SERVER_UNAVAILABLE');
          return true;
        }
      );
    });

    it('coalesces concurrent fetchQuota calls into a single CLI probe', async () => {
      let usageProbeCount = 0;
      const mockExecFile = async (_file: string, args: readonly string[]) => {
        if (!args.includes('/usage')) {
          return {
            stdout: JSON.stringify({ command: { data: { remaining_credits: 42 } } }),
            stderr: '',
          };
        }

        usageProbeCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    description: '',
                    buckets: [
                      {
                        id: 'gemini-weekly',
                        name: 'Weekly Limit Remaining',
                        window: 'weekly',
                        remaining_fraction: 0.73,
                        reset_time: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString(),
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      };

      const client = new ConnectRpcQuotaClient({
        enableCli: true,
        enableProcessDiscovery: false,
        execFileFn: mockExecFile,
      });

      const [first, second, third] = await Promise.all([
        client.fetchQuota(),
        client.fetchQuota(),
        client.fetchQuota(),
      ]);

      assert.deepEqual(first, second);
      assert.deepEqual(first, third);
      assert.equal(first.length, 1);
      assert.equal(first[0]?.remainingFraction, 0.73);
      assert.equal(usageProbeCount, 1);
    });

    it('successfully queries RetrieveUserQuotaSummary Connect-RPC endpoint with weekly eval target', async () => {
      const nowMs = Date.now();
      const mockQuotaSummary = {
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  displayName: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remainingFraction: 0.73,
                  resetTime: new Date(nowMs + 120 * 3600 * 1000).toISOString(),
                },
                {
                  bucketId: 'gemini-5h',
                  displayName: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingFraction: 0.99,
                  resetTime: new Date(nowMs + 3.3 * 3600 * 1000).toISOString(),
                },
              ],
            },
            {
              displayName: 'Claude and GPT models',
              buckets: [
                {
                  bucketId: '3p-weekly',
                  displayName: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remainingFraction: 0.49,
                  resetTime: new Date(nowMs + 27 * 3600 * 1000).toISOString(),
                },
                {
                  bucketId: '3p-5h',
                  displayName: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingFraction: 1.0,
                  resetTime: new Date(nowMs + 5 * 3600 * 1000).toISOString(),
                },
              ],
            },
            {
              displayName: 'Gemini 4 Argon',
              buckets: [
                {
                  bucketId: 'gemini-argon-wtu-weekly',
                  displayName: 'Gemini 4 Argon Weekly Limit',
                  window: 'weekly',
                  remainingFraction: 0.28,
                  resetTime: new Date(nowMs + 165 * 3600 * 1000).toISOString(),
                },
              ],
            },
          ],
        },
      };

      const server = createServer((req, res) => {
        if (req.url === QUOTA_SUMMARY_RPC_PATH && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(mockQuotaSummary));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as any).port;

      try {
        const client = new ConnectRpcQuotaClient({
          endpointUrl: `http://127.0.0.1:${port}`,
          csrfToken: 'test-token',
          timeoutMs: 1000,
          enableCli: false,
        });

        const snapshots = await client.fetchQuota();
        assert.equal(snapshots.length, 3);

        // Claude: weekly is 0.49, 5h is 1.0
        const claude = snapshots.find((s) => s.poolGroup === 'claude');
        assert.ok(claude);
        assert.equal(claude.remainingFraction, 0.49); // Weekly is the primary eval target
        assert.equal(claude.weekly?.remainingFraction, 0.49);
        assert.equal(claude.shortTerm?.remainingFraction, 1.0);
        assert.equal(claude.shortTerm?.window, '5h');

        // The weekly Gemini group keeps the bare pool id: weekly 0.73, 5h 0.99.
        const geminiWeekly = snapshots.find((s) => s.poolId === 'gemini');
        assert.ok(geminiWeekly);
        assert.equal(geminiWeekly.poolGroup, 'gemini');
        assert.equal(geminiWeekly.displayName, 'Gemini Models');
        assert.equal(geminiWeekly.remainingFraction, 0.73);
        assert.equal(geminiWeekly.shortTerm?.remainingFraction, 0.99);

        // The Argon WTU group folds into the same pool group under its own pool id: weekly 0.28,
        // no 5h limit.
        const argon = snapshots.find((s) => s.poolId === 'gemini:gemini-4-argon');
        assert.ok(argon);
        assert.equal(argon.poolGroup, 'gemini');
        assert.equal(argon.displayName, 'Gemini 4 Argon');
        assert.equal(argon.remainingFraction, 0.28); // Weekly is the primary eval target
        assert.equal(argon.shortTerm, undefined);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('gives a second group for one pool group its own pool id and name', () => {
      const summary = RetrieveUserQuotaSummaryResponseSchema.parse({
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  displayName: 'Weekly Limit',
                  remainingFraction: 0.8,
                  resetTime: '2026-11-20T22:00:00.000Z',
                },
              ],
            },
            {
              displayName: 'Gemini Pro',
              buckets: [
                {
                  bucketId: 'gemini-pro-weekly',
                  displayName: 'Weekly Limit',
                  remainingFraction: 0.4,
                  resetTime: '2026-11-21T22:00:00.000Z',
                },
              ],
            },
          ],
        },
      });

      const snapshots = aggregateUserQuotaSummary(summary);
      assert.equal(snapshots.length, 2);
      // Sharing a pool id would flip the stored deadline between the two on every poll.
      assert.deepEqual(
        snapshots.map((s) => s.poolId),
        ['gemini', 'gemini:gemini-pro']
      );
      assert.deepEqual(
        snapshots.map((s) => s.displayName),
        ['Gemini Models', 'Gemini Pro']
      );
      assert.equal(snapshots[1]?.poolGroup, 'gemini');

      // The cached state path must still resolve a qualified id back to its group.
      const cached = snapshotsFromSentryState({
        pools: {
          'gemini-hydrogen:gemini-pro': {
            resetTime: '2026-11-21T22:00:00.000Z',
            remainingFraction: 0.4,
            firedMilestones: [],
          },
        },
      });
      assert.equal(cached.length, 1);
      assert.equal(cached[0]?.poolGroup, 'gemini');
      assert.equal(cached[0]?.poolId, 'gemini:gemini-pro');
    });

    it('ignores a disabled weekly bucket when choosing the primary window', () => {
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 48 * 3600 * 1000).toISOString();
      const summary = RetrieveUserQuotaSummaryResponseSchema.parse({
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  displayName: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remainingFraction: 0.01,
                  resetTime,
                  disabled: true,
                },
                {
                  bucketId: 'gemini-5h',
                  displayName: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingFraction: 0.8,
                  resetTime,
                },
              ],
            },
          ],
        },
      });

      const [snapshot] = aggregateUserQuotaSummary(summary, nowMs);

      assert.ok(snapshot);
      assert.equal(snapshot.remainingFraction, 0.8);
      assert.equal(snapshot.weekly, undefined);
      assert.equal(snapshot.shortTerm?.bucketId, 'gemini-5h');
    });

    it('never publishes a short-term window as weekly and takes the widest deadline', () => {
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const fiveHourReset = new Date(nowMs + 3 * 3600 * 1000).toISOString();
      const dailyReset = new Date(nowMs + 300 * 3600 * 1000).toISOString();
      const summary = RetrieveUserQuotaSummaryResponseSchema.parse({
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-5h',
                  displayName: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingFraction: 0.3,
                  resetTime: fiveHourReset,
                },
                {
                  bucketId: 'gemini-daily',
                  displayName: 'Daily Limit Remaining',
                  window: 'daily',
                  remainingFraction: 0.7,
                  resetTime: dailyReset,
                },
              ],
            },
          ],
        },
      });

      const [snapshot] = aggregateUserQuotaSummary(summary, nowMs);

      assert.ok(snapshot);
      assert.equal(snapshot.weekly, undefined);
      assert.equal(snapshot.shortTerm?.bucketId, 'gemini-5h');
      assert.equal(snapshot.remainingFraction, 0.7);
      assert.equal(snapshot.resetTime, dailyReset);
      assert.equal(snapshot.hoursUntilReset, 300);
    });

    it('matches a weekly window regardless of case', () => {
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const resetTime = new Date(nowMs + 120 * 3600 * 1000).toISOString();
      const summary = RetrieveUserQuotaSummaryResponseSchema.parse({
        response: {
          groups: [
            {
              displayName: 'Claude and GPT models',
              buckets: [
                {
                  bucketId: '3p-5h',
                  displayName: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingFraction: 0.9,
                  resetTime: new Date(nowMs + 3 * 3600 * 1000).toISOString(),
                },
                {
                  bucketId: '3p-window',
                  displayName: 'Limit Remaining',
                  window: 'WEEKLY',
                  remainingFraction: 0.5,
                  resetTime,
                },
              ],
            },
          ],
        },
      });

      const [snapshot] = aggregateUserQuotaSummary(summary, nowMs);

      assert.ok(snapshot);
      assert.equal(snapshot.weekly?.bucketId, '3p-window');
      assert.equal(snapshot.resetTime, resetTime);
      assert.equal(snapshot.hoursUntilReset, 120);
    });

    it('leaves a bucket without its own deadline unscheduled instead of lending it another window', () => {
      const nowMs = Date.parse('2026-11-14T12:00:00Z');
      const weeklyReset = new Date(nowMs + 264 * 3600 * 1000).toISOString();
      const summary = RetrieveUserQuotaSummaryResponseSchema.parse({
        response: {
          groups: [
            {
              displayName: 'Claude and GPT models',
              buckets: [
                {
                  bucketId: '3p-5h',
                  displayName: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingFraction: 0.9,
                },
                {
                  bucketId: '3p-weekly',
                  displayName: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remainingFraction: 0.5,
                  resetTime: weeklyReset,
                },
              ],
            },
          ],
        },
      });

      const [snapshot] = aggregateUserQuotaSummary(summary, nowMs);

      assert.ok(snapshot);
      assert.equal(snapshot.weekly?.hoursUntilReset, 264);
      assert.equal(snapshot.shortTerm?.resetTime, '');
      assert.equal(snapshot.shortTerm?.hoursUntilReset, null);
      assert.equal(snapshot.buckets?.[0]?.resetTime, '');
      assert.equal(snapshot.buckets?.[0]?.hoursUntilReset, null);
    });

    it('parses overageInfo and sets overageEnabled flag accurately', () => {
      // 1. Overage enabled via camelCase overageInfo
      const summaryWithOverage = {
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  displayName: 'Weekly Limit',
                  remainingFraction: 0.85,
                  resetTime: new Date().toISOString(),
                },
              ],
            },
          ],
          overageInfo: {
            enabled: true,
          },
        },
      };

      const parsedWithOverage = RetrieveUserQuotaSummaryResponseSchema.parse(summaryWithOverage);
      const snapshotsWithOverage = aggregateUserQuotaSummary(parsedWithOverage);
      assert.equal(snapshotsWithOverage[0]?.overageEnabled, true);

      // 2. Overage disabled via snake_case overage_info
      const summaryCapped = {
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  displayName: 'Weekly Limit',
                  remainingFraction: 0.85,
                  resetTime: new Date().toISOString(),
                },
              ],
            },
          ],
          overage_info: {
            enabled: false,
          },
        },
      };

      const parsedCapped = RetrieveUserQuotaSummaryResponseSchema.parse(summaryCapped);
      const snapshotsCapped = aggregateUserQuotaSummary(parsedCapped);
      assert.equal(snapshotsCapped[0]?.overageEnabled, false);

      // 3. No overage signal at all: unknown, distinct from disabled
      const summaryOmitted = {
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  displayName: 'Weekly Limit',
                  remainingFraction: 0.85,
                  resetTime: new Date().toISOString(),
                },
              ],
            },
          ],
        },
      };

      const parsedOmitted = RetrieveUserQuotaSummaryResponseSchema.parse(summaryOmitted);
      const snapshotsOmitted = aggregateUserQuotaSummary(parsedOmitted);
      assert.equal(snapshotsOmitted[0]?.overageEnabled, undefined);
    });

    it('ignores Google\'s stale "Models within this group" description for pool models', () => {
      const parsed = RetrieveUserQuotaSummaryResponseSchema.parse({
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              description: 'Models within this group: Gemini Flash, Gemini Pro',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  displayName: 'Weekly Limit',
                  remainingFraction: 0.73,
                  resetTime: new Date(Date.now() + 120 * 3600 * 1000).toISOString(),
                },
              ],
            },
            {
              displayName: 'Claude and GPT models',
              description: 'Models within this group: Gemini Flash, Gemini Pro',
              buckets: [
                {
                  bucketId: '3p-weekly',
                  displayName: 'Weekly Limit',
                  remainingFraction: 0.49,
                  resetTime: new Date(Date.now() + 27 * 3600 * 1000).toISOString(),
                },
              ],
            },
          ],
        },
      });

      const snapshots = aggregateUserQuotaSummary(parsed);
      const gemini = snapshots.find((s) => s.poolGroup === 'gemini');
      const claude = snapshots.find((s) => s.poolGroup === 'claude');

      assert.ok(gemini);
      assert.ok(claude);
      // The stale description names only two models; the merged group carries its full default set.
      assert.deepEqual(gemini.models, [
        'Gemini Helium',
        'Gemini 4 Hydrogen',
        'Gemini 4 Neon',
        'Gemini 4 Carbon',
        'Gemini 4 Argon',
        'Gemini 3.8 Flash',
      ]);
      assert.deepEqual(claude.models, ['Claude Opus', 'Claude Sonnet', 'GPT-OSS']);
    });

    it('falls back to clean canonical model labels when synthesizing from sentry state', () => {
      const snapshots = snapshotsFromSentryState({
        pools: {
          'gemini-hydrogen': {
            resetTime: new Date(Date.now() + 3600 * 1000).toISOString(),
            remainingFraction: 0.8,
          },
          claude: {
            resetTime: new Date(Date.now() + 3600 * 1000).toISOString(),
            remainingFraction: 0.4,
          },
        },
      });

      assert.equal(snapshots.length, 2);
      const byPoolGroup = new Map(snapshots.map((snapshot) => [snapshot.poolGroup, snapshot]));
      // A legacy Gemini key still resolves to the merged group and borrows its default models.
      assert.equal(byPoolGroup.get('gemini')?.poolId, 'gemini');
      assert.deepEqual(byPoolGroup.get('gemini')?.models, [
        'Gemini Helium',
        'Gemini 4 Hydrogen',
        'Gemini 4 Neon',
        'Gemini 4 Carbon',
        'Gemini 4 Argon',
        'Gemini 3.8 Flash',
      ]);
      assert.deepEqual(byPoolGroup.get('claude')?.models, [
        'Claude Opus',
        'Claude Sonnet',
        'GPT-OSS',
      ]);
    });

    it('skips prototype-named pool keys instead of synthesizing an inherited pool', () => {
      const state = {
        version: 1,
        lastProbeAt: '2026-11-14T12:00:00.000Z',
        lastProbeSource: 'connect_rpc',
        pools: {
          constructor: {
            resetTime: new Date(Date.now() + 3600 * 1000).toISOString(),
            remainingFraction: 0.9,
            firedMilestones: [],
          },
        },
      };

      // `constructor` is an inherited member of a plain object, not a pool alias.
      const snapshots = snapshotsFromSentryState(state);
      assert.deepEqual(snapshots, []);
    });

    it('derives overageEnabled from GetUserStatus and keeps unknown distinct from disabled', () => {
      // Real GetUserStatus shape: paid flex credits + canBuyMoreCredits => overage enabled
      const enabled = GetUserStatusResponseSchema.parse({
        userStatus: {
          planStatus: {
            planInfo: {
              teamsTier: 'TEAMS_TIER_PRO',
              planName: 'Pro',
              monthlyPromptCredits: 50000,
              monthlyFlowCredits: 150000,
              monthlyFlexCreditPurchaseAmount: 25000,
              canBuyMoreCredits: true,
            },
          },
        },
      });
      assert.equal(deriveOverageEnabled(enabled), true);

      const flexOnly = GetUserStatusResponseSchema.parse({
        userStatus: {
          planStatus: {
            planInfo: { monthlyFlexCreditPurchaseAmount: 0, canBuyMoreCredits: false },
          },
        },
      });
      assert.equal(deriveOverageEnabled(flexOnly), false);

      const noSignal = GetUserStatusResponseSchema.parse({ userStatus: { planStatus: {} } });
      assert.equal(deriveOverageEnabled(noSignal), undefined);
      assert.equal(deriveOverageEnabled(undefined), undefined);
    });

    it('non-blocking background credits probe queries without blocking fetchQuota and caches balance', async () => {
      let capturedCmd = '';
      let capturedArgs: readonly string[] = [];
      let capturedOptions: Record<string, unknown> = {};

      const mockExecFile = async (
        file: string,
        args: readonly string[],
        options: Record<string, unknown>
      ) => {
        capturedCmd = file;
        capturedArgs = args;
        capturedOptions = options;
        return {
          stdout: JSON.stringify({
            command: {
              name: 'credits',
              data: { remaining_credits: 717 },
            },
          }),
          stderr: '',
        };
      };

      const nowMs = Date.now();
      const testQuotaSummary = {
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  displayName: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remainingFraction: 0.73,
                  resetTime: new Date(nowMs + 120 * 3600 * 1000).toISOString(),
                },
              ],
            },
          ],
        },
      };

      const server = createServer((req, res) => {
        if (req.url === QUOTA_SUMMARY_RPC_PATH && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(testQuotaSummary));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as any).port;

      try {
        const client = new ConnectRpcQuotaClient({
          endpointUrl: `http://127.0.0.1:${port}`,
          csrfToken: 'test-token',
          timeoutMs: 1000,
          enableCli: false,
          execFileFn: mockExecFile,
        });

        // 1. fetchQuota returns immediately without blocking
        const snapshots = await client.fetchQuota();
        assert.equal(snapshots.length, 1);

        // 2. Await the background refresh probe directly
        const credits = await client.triggerCreditsRefreshInBackground(true);
        assert.equal(credits, 717);
        assert.equal(await client.getRemainingCredits(), 717);

        // 3. Verify execution hygiene: direct binary execution with windowsHide to prevent terminal windows from popping up
        assert.equal(capturedCmd, 'agy');
        assert.deepEqual(capturedArgs, ['--output-format', 'json', '-p', '/credits']);
        assert.equal(capturedOptions.windowsHide, true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('CLI auth failure triggers actionable message and engages 5-minute circuit breaker to stop retry loops', async () => {
      let execCount = 0;
      const mockExecFile: ExecFileAsyncFn = async () => {
        execCount++;
        throw new Error(
          'Command failed: agy --output-format json models\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.'
        );
      };

      const client = new ConnectRpcQuotaClient({
        port: 59998,
        fallbackPorts: [59998],
        enableCli: true,
        enableProcessDiscovery: false,
        timeoutMs: 200,
        execFileFn: mockExecFile,
      });

      // 1. Initial attempt fails with AUTH_REQUIRED and actionable text
      await assert.rejects(
        () => client.fetchQuota(),
        (err: any) => {
          assert.equal(err.code, 'AUTH_REQUIRED');
          assert.ok(err.message.includes('Antigravity CLI is not authenticated'));
          return true;
        }
      );
      assert.equal(execCount, 1, 'Executed agy once on initial failure');

      // 2. Second attempt within cooldown window is blocked by circuit breaker without executing agy
      await assert.rejects(
        () => client.fetchQuota(),
        (err: any) => {
          assert.equal(err.code, 'AUTH_REQUIRED');
          return true;
        }
      );
      assert.equal(execCount, 1, 'Circuit breaker prevented repeated CLI execution');

      // 3. Forcing refresh bypasses the circuit breaker
      await assert.rejects(
        () => client.fetchQuota(true),
        (err: any) => {
          assert.equal(err.code, 'AUTH_REQUIRED');
          return true;
        }
      );
      assert.equal(execCount, 2, 'Forced refresh executed CLI again');
    });

    it('reads overageEnabled from the GetUserStatus plan signal', async () => {
      const nowMs = Date.now();
      const quotaSummary = {
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-weekly',
                  displayName: 'Weekly Limit',
                  remainingFraction: 0.85,
                  resetTime: new Date(nowMs + 120 * 3600 * 1000).toISOString(),
                },
              ],
            },
          ],
        },
      };
      const userStatus = {
        userStatus: {
          planStatus: {
            planInfo: {
              teamsTier: 'TEAMS_TIER_PRO',
              planName: 'Pro',
              monthlyPromptCredits: 50000,
              monthlyFlowCredits: 150000,
              monthlyFlexCreditPurchaseAmount: 25000,
              canBuyMoreCredits: true,
            },
          },
        },
      };

      let serveUserStatus = true;
      const server = createServer((req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405);
          res.end();
          return;
        }
        if (!serveUserStatus && req.url === USER_STATUS_RPC_PATH) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(req.url === USER_STATUS_RPC_PATH ? userStatus : quotaSummary));
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as any).port;

      const mockExecFile = async () => ({
        stdout: JSON.stringify({ command: { name: 'credits', data: { remaining_credits: 675 } } }),
        stderr: '',
      });

      try {
        const client = new ConnectRpcQuotaClient({
          endpointUrl: `http://127.0.0.1:${port}`,
          csrfToken: 'test-token',
          timeoutMs: 1000,
          enableCli: false,
          execFileFn: mockExecFile,
        });

        const snapshots = await client.fetchQuota();
        assert.equal(snapshots.length, 1);
        assert.equal(snapshots[0]?.overageEnabled, true);

        // Absent plan signal: the flag stays undefined instead of being guessed.
        serveUserStatus = false;
        const withoutStatus = new ConnectRpcQuotaClient({
          endpointUrl: `http://127.0.0.1:${port}`,
          csrfToken: 'test-token',
          timeoutMs: 1000,
          enableCli: false,
          execFileFn: mockExecFile,
        });
        const bareSnapshots = await withoutStatus.fetchQuota();
        assert.equal(bareSnapshots.length, 1);
        assert.equal(bareSnapshots[0]?.overageEnabled, undefined);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('uses agy CLI /usage as the primary probe when no explicit RPC endpoint is configured', async () => {
      let fetchCalls = 0;
      const mockFetch = (async () => {
        fetchCalls += 1;
        throw new Error('RPC should not be probed when CLI succeeds');
      }) as unknown as typeof fetch;

      const mockExecFile = async (_file: string, args: readonly string[]) => {
        if (args.includes('/usage')) {
          return {
            stdout: JSON.stringify({
              status: 'SUCCESS',
              command: {
                name: 'usage',
                data: {
                  groups: [
                    {
                      name: 'Claude and GPT models',
                      buckets: [
                        {
                          id: '3p-weekly',
                          name: 'Weekly Limit Remaining',
                          window: 'weekly',
                          remaining_fraction: 1,
                          reset_time: '1970-01-01T00:00:00Z',
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            stderr: '',
          };
        }
        return { stdout: '{}', stderr: '' };
      };

      const client = new ConnectRpcQuotaClient({
        enableCli: true,
        enableProcessDiscovery: false,
        fetchFn: mockFetch,
        execFileFn: mockExecFile,
      });

      const snapshots = await client.fetchQuota();
      assert.equal(fetchCalls, 0);
      assert.equal(client.getLastProbeSource(), 'cli');
      assert.equal(snapshots.length, 1);
      assert.equal(snapshots[0]?.poolId, 'claude');
      assert.equal(snapshots[0]?.resetTime, '');
    });

    it('probes for the CSRF token even when ports were already discovered', async () => {
      const mockExec = async (file: string) => {
        if (file === 'tasklist') {
          return { stdout: '"language_server.exe","1234","Console","1","123,456 K"', stderr: '' };
        }
        if (file === 'netstat') {
          return {
            stdout: [
              '  Proto  Local Address          Foreign Address        State           PID',
              '  TCP    127.0.0.1:60643        0.0.0.0:0              LISTENING       1234',
            ].join('\r\n'),
            stderr: '',
          };
        }
        if (file === 'powershell.exe') {
          return {
            stdout:
              'CMD:C:\\tools\\language_server.exe --csrf_token abc123secret --https_server_port 60642\nPORTS:60642',
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      };

      const discovered = await discoverWindowsLanguageServer(mockExec);
      assert.ok(discovered);
      assert.equal(discovered.csrfToken, 'abc123secret');
      assert.ok(discovered.ports?.includes(60643));
    });
  });

  // ==========================================
  // 5. Process Discovery
  // ==========================================
  describe('5. Process Discovery', () => {
    it('matches the language_server PID as an exact netstat column, not a substring', () => {
      const netstat = [
        '  Proto  Local Address          Foreign Address        State           PID',
        '  TCP    127.0.0.1:51234        0.0.0.0:0              LISTENING       9999',
        '  TCP    127.0.0.1:60643        0.0.0.0:0              LISTENING       1234',
        '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       1234',
        '  TCP    [::1]:60644            0.0.0.0:0              LISTENING       1234',
      ].join('\r\n');

      // pid 1234 appears inside the first row's port (51234) but that row belongs to pid 9999
      assert.deepEqual(parseWindowsNetstatPorts(netstat, '1234'), [60643, 60644]);
    });
  });

  // ==========================================
  // 6. Burn-Rate Sampling & Projection
  // ==========================================
  describe('6. Burn-Rate Sampling & Projection', () => {
    const testDir = join(
      tmpdir(),
      'test_sentry_burn_' + Date.now() + '_' + Math.random().toString(36).slice(2)
    );
    const stateFile = join(testDir, 'state.json');

    const NOW_MS = Date.parse('2026-11-14T12:00:00Z');
    const MINUTE_MS = 60_000;
    const cycleReset = new Date(NOW_MS + 2 * 3600 * 1000).toISOString();
    const nextCycleReset = new Date(NOW_MS + 7 * 24 * 3600 * 1000).toISOString();

    const sampleAt = (
      minutesAgo: number,
      remainingFraction: number,
      resetTime: string = cycleReset
    ): BurnSample => ({
      at: new Date(NOW_MS - minutesAgo * MINUTE_MS).toISOString(),
      remainingFraction,
      resetTime,
    });

    // The ledger holds its file open, so it is closed before the temp directory goes away.
    const opened: SentryStateManager[] = [];
    const openState = (statePath: string = stateFile): SentryStateManager => {
      const manager = new SentryStateManager(statePath);
      opened.push(manager);
      return manager;
    };

    beforeEach(() => {
      if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
      mkdirSync(testDir, { recursive: true });
    });

    afterEach(() => {
      for (const manager of opened) manager.close();
      opened.length = 0;
      if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
    });

    it('appends a sample once ten minutes have passed', () => {
      const manager = openState();

      manager.updatePoolQuota('claude', 0.8, cycleReset, NOW_MS);
      manager.updatePoolQuota('claude', 0.795, cycleReset, NOW_MS + 59_000);
      assert.equal(manager.getPoolState('claude')?.samples?.length, 1);

      manager.updatePoolQuota('claude', 0.78, cycleReset, NOW_MS + 10 * MINUTE_MS);
      const samples = manager.getPoolState('claude')?.samples ?? [];
      assert.equal(samples.length, 2);
      assert.equal(samples[1]?.at, new Date(NOW_MS + 10 * MINUTE_MS).toISOString());
      assert.equal(samples[1]?.remainingFraction, 0.78);
      assert.equal(samples[1]?.resetTime, cycleReset);
    });

    it('ignores a rapid observation whose drain is below the noise floor', () => {
      const manager = openState();

      manager.updatePoolQuota('claude', 0.8, cycleReset, NOW_MS);
      manager.updatePoolQuota('claude', 0.795, cycleReset, NOW_MS + 30_000);

      const samples = manager.getPoolState('claude')?.samples ?? [];
      assert.equal(samples.length, 1);
      assert.equal(samples[0]?.remainingFraction, 0.8);
    });

    it('records a recent observation once the drain reaches a whole percent', () => {
      const manager = openState();

      manager.updatePoolQuota('claude', 0.9, cycleReset, NOW_MS);
      manager.updatePoolQuota('claude', 0.88, cycleReset, NOW_MS + 30_000);

      const samples = manager.getPoolState('claude')?.samples ?? [];
      assert.equal(samples.length, 2);
      assert.equal(samples[1]?.remainingFraction, 0.88);
    });

    it('clears the history when an early refill lands on a later deadline', () => {
      const manager = openState();

      manager.updatePoolQuota('claude', 0.5, cycleReset, NOW_MS);
      manager.updatePoolQuota('claude', 0.45, cycleReset, NOW_MS + 20 * MINUTE_MS);
      assert.equal(manager.getPoolState('claude')?.samples?.length, 2);

      const rolled = confirmRefill(manager, 'claude', 1, nextCycleReset, NOW_MS + 21 * MINUTE_MS);
      assert.equal(rolled.cycleRolled, false);

      const samples = manager.getPoolState('claude')?.samples ?? [];
      assert.equal(samples.length, 1);
      assert.equal(samples[0]?.remainingFraction, 1);
      assert.equal(samples[0]?.resetTime, nextCycleReset);
    });

    it('clears the history when an early refill restarts the balance', () => {
      const manager = openState();

      manager.updatePoolQuota('claude', 0.4, cycleReset, NOW_MS);
      manager.updatePoolQuota('claude', 0.35, cycleReset, NOW_MS + 20 * MINUTE_MS);
      const update = confirmRefill(manager, 'claude', 1, cycleReset, NOW_MS + 21 * MINUTE_MS);

      assert.ok(update.earlyReset);
      const samples = manager.getPoolState('claude')?.samples ?? [];
      assert.equal(samples.length, 1);
      assert.equal(samples[0]?.remainingFraction, 1);
    });

    it('keeps only the newest twenty-four samples', () => {
      const manager = openState();
      let nowMs = NOW_MS;

      for (let i = 0; i < 30; i++) {
        manager.updatePoolQuota('claude', 1 - i * 0.02, cycleReset, nowMs);
        nowMs += 11 * MINUTE_MS;
      }

      const samples = manager.getPoolState('claude')?.samples ?? [];
      assert.equal(samples.length, 24);
      assert.equal(samples[0]?.remainingFraction, 1 - 6 * 0.02);
      assert.equal(samples[23]?.remainingFraction, 1 - 29 * 0.02);
    });

    it('round-trips samples and still loads a state file written before them', async () => {
      const manager = openState();
      manager.updatePoolQuota('claude', 0.8, cycleReset, NOW_MS);
      manager.updatePoolQuota('claude', 0.7, cycleReset, NOW_MS + 30 * MINUTE_MS);
      await manager.save();

      const reloaded = openState();
      await reloaded.load();
      assert.equal(reloaded.getPoolState('claude')?.samples?.length, 2);

      const legacyFile = join(testDir, 'legacy.json');
      writeFileSync(
        legacyFile,
        JSON.stringify({
          version: 1,
          lastProbeAt: new Date(NOW_MS).toISOString(),
          lastProbeSource: 'connect_rpc',
          pools: { claude: { resetTime: cycleReset, remainingFraction: 0.5, firedMilestones: [] } },
        }),
        'utf-8'
      );

      const legacy = openState(legacyFile);
      const loaded = await legacy.load();
      assert.deepEqual(loaded.pools, {
        claude: { resetTime: cycleReset, remainingFraction: 0.5, firedMilestones: [] },
      });
    });

    it('projects nothing from fewer than two samples in the current cycle', () => {
      assert.equal(
        computeBurnProjection({ samples: [], resetTime: cycleReset, nowMs: NOW_MS }),
        undefined
      );
      assert.equal(
        computeBurnProjection({
          samples: [sampleAt(30, 0.8)],
          resetTime: cycleReset,
          nowMs: NOW_MS,
        }),
        undefined
      );
      // Samples from the previous cycle describe a balance the current one no longer has.
      assert.equal(
        computeBurnProjection({
          samples: [sampleAt(120, 0.9, nextCycleReset), sampleAt(30, 0.6, nextCycleReset)],
          resetTime: cycleReset,
          nowMs: NOW_MS,
        }),
        undefined
      );
    });

    it('projects nothing when the samples span under five minutes', () => {
      assert.equal(
        computeBurnProjection({
          samples: [sampleAt(4, 0.8), sampleAt(0, 0.7)],
          resetTime: cycleReset,
          nowMs: NOW_MS,
        }),
        undefined
      );
      // Five minutes is the inclusive boundary of a usable window.
      assert.ok(
        computeBurnProjection({
          samples: [sampleAt(5, 0.8), sampleAt(0, 0.7)],
          resetTime: cycleReset,
          nowMs: NOW_MS,
        })
      );
    });

    it('projects nothing for a flat or refilling pool', () => {
      assert.equal(
        computeBurnProjection({
          samples: [sampleAt(60, 0.8), sampleAt(0, 0.8)],
          resetTime: cycleReset,
          nowMs: NOW_MS,
        }),
        undefined
      );
      assert.equal(
        computeBurnProjection({
          samples: [sampleAt(60, 0.5), sampleAt(0, 0.9)],
          resetTime: cycleReset,
          nowMs: NOW_MS,
        }),
        undefined
      );
    });

    it('derives a linear burn rate and the projected headroom at reset', () => {
      const projection = computeBurnProjection({
        samples: [sampleAt(60, 0.8), sampleAt(0, 0.72)],
        resetTime: cycleReset,
        nowMs: NOW_MS,
      });

      assert.ok(projection);
      assert.ok(Math.abs(projection.burnRatePerHour - 0.08) < 1e-9);
      // 0.72 - 0.08/h x 2h remaining
      assert.equal(projection.projectedRemainingAtResetPercent, 56);
      // (0.72 - 0.10 floor) / 0.08 per hour = 7.75h of headroom left
      assert.ok(projection.hoursUntilFloor !== null);
      assert.ok(Math.abs(projection.hoursUntilFloor - 7.75) < 1e-6);
    });

    it('clamps a projection that would run past zero before the reset', () => {
      const farReset = new Date(NOW_MS + 48 * 3600 * 1000).toISOString();
      const projection = computeBurnProjection({
        samples: [sampleAt(60, 0.9, farReset), sampleAt(0, 0.8, farReset)],
        resetTime: farReset,
        nowMs: NOW_MS,
      });

      assert.ok(projection);
      assert.equal(projection.projectedRemainingAtResetPercent, 0);
      assert.ok(projection.hoursUntilFloor !== null);
    });

    it('reports no hours to floor once the pool sits at it', () => {
      const projection = computeBurnProjection({
        samples: [sampleAt(60, 0.2), sampleAt(0, 0.05)],
        resetTime: cycleReset,
        nowMs: NOW_MS,
      });

      assert.ok(projection);
      assert.equal(projection.hoursUntilFloor, null);
      assert.equal(projection.projectedRemainingAtResetPercent, 0);
    });

    it('excludes stale samples older than the 4-hour lookback window', () => {
      // A stale spike 5 hours ago must not dilute or exaggerate the recent 1-hour burn rate.
      const projection = computeBurnProjection({
        samples: [sampleAt(300, 0.99), sampleAt(60, 0.8), sampleAt(0, 0.72)],
        resetTime: cycleReset,
        nowMs: NOW_MS,
      });

      assert.ok(projection);
      assert.ok(Math.abs(projection.burnRatePerHour - 0.08) < 1e-9);
    });

    it('attaches a burn projection only to pools carrying enough samples', () => {
      const snapshots = snapshotsFromSentryState(
        {
          pools: {
            claude: {
              resetTime: cycleReset,
              remainingFraction: 0.72,
              firedMilestones: [],
              samples: [sampleAt(60, 0.8), sampleAt(0, 0.72)],
            },
            gemini: {
              resetTime: nextCycleReset,
              remainingFraction: 0.9,
              firedMilestones: [],
            },
            'gemini:argon-wtu': {
              resetTime: nextCycleReset,
              remainingFraction: 0.5,
              firedMilestones: [],
              samples: [sampleAt(30, 0.5, nextCycleReset)],
            },
          },
        },
        NOW_MS
      );

      // Both Gemini pools share one group, so the pool id is what tells them apart.
      assert.equal(snapshots.length, 3);
      const byPoolId = new Map(snapshots.map((snapshot) => [snapshot.poolId, snapshot]));
      assert.equal(byPoolId.get('claude')?.burnProjection?.projectedRemainingAtResetPercent, 56);
      assert.equal(byPoolId.get('gemini')?.poolGroup, 'gemini');
      assert.equal(byPoolId.get('gemini')?.burnProjection, undefined);
      // A single sample is history, but not a rate.
      assert.equal(byPoolId.get('gemini:argon-wtu')?.burnProjection, undefined);

      // The emitted snapshot must survive the API payload schema.
      const parsed = QuotaSnapshotSchema.parse(byPoolId.get('claude'));
      assert.equal(parsed.burnProjection?.projectedRemainingAtResetPercent, 56);
    });
  });
});

describe('Process execution (defaultExecFileAsync)', () => {
  it('kills a command that overruns its timeout instead of leaving it running', async () => {
    const marker = join(
      tmpdir(),
      `agylity-kill-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    const script =
      `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'survived'), 3000);` +
      `setTimeout(() => {}, 6000);`;

    await assert.rejects(
      defaultExecFileAsync(process.execPath, ['-e', script], { timeout: 250 }),
      (err: any) => err?.killed === true && err?.code === 'ETIMEDOUT'
    );

    // The child is gone, so the write it had scheduled for later never happens. The wait has to
    // outlast the kill's own latency (a spawned taskkill on Windows) while still ending before a
    // survivor's write, or a slow kill reads as a survivor.
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert.equal(existsSync(marker), false);
  });

  it('applies the output cap to stderr as well as stdout', async () => {
    const script = `process.stderr.write('x'.repeat(300000)); process.stdout.write('ok');`;

    await assert.rejects(
      defaultExecFileAsync(process.execPath, ['-e', script], { timeout: 20000, maxBuffer: 1024 }),
      (err: any) => {
        assert.equal(err?.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
        assert.ok(err.stderr.length <= 1024, `stderr was ${err.stderr.length} bytes`);
        return true;
      }
    );
  });

  it('resolves stdout and rejects a non-zero exit with the captured streams', async () => {
    const ok = await defaultExecFileAsync(process.execPath, ['-e', "console.log('hello')"]);
    assert.equal(ok.stdout.trim(), 'hello');

    await assert.rejects(
      defaultExecFileAsync(process.execPath, ['-e', "console.error('boom'); process.exit(3)"]),
      (err: any) => {
        assert.equal(err.code, 3);
        assert.match(err.stderr, /boom/);
        return true;
      }
    );
  });

  it('omits command arguments from non-zero exit error messages', async () => {
    const secretArg = 'AUTHORIZATION: basic dG9rZW4tc2VjcmV0';
    await assert.rejects(
      defaultExecFileAsync(process.execPath, ['-e', 'process.exit(2)', '--', secretArg]),
      (err: any) => {
        assert.equal(err.code, 2);
        assert.equal(err.message, `Command failed: ${process.execPath} (exit 2)`);
        assert.equal(err.message.includes(secretArg), false);
        return true;
      }
    );
  });
});

describe('Epoch-zero reset windows', () => {
  // Upstream's placeholder for an idle pool whose window has not started.
  const EPOCH_ZERO = '1970-01-01T00:00:00Z';
  const NOW_MS = Date.parse('2026-11-14T12:00:00Z');

  it('treats empty, unparseable, and epoch-zero clocks as unset', () => {
    assert.equal(resetTimeMs(EPOCH_ZERO), null);
    assert.equal(resetTimeMs('1970-01-01T00:00:00.000Z'), null);
    assert.equal(resetTimeMs('1969-12-31T23:59:59Z'), null);
    assert.equal(resetTimeMs(''), null);
    assert.equal(resetTimeMs(undefined), null);
    assert.equal(resetTimeMs(null), null);
    assert.equal(resetTimeMs('not-a-date'), null);

    assert.equal(isValidResetTime(EPOCH_ZERO), false);
    assert.equal(isValidResetTime(''), false);
    assert.equal(isValidResetTime('2026-11-20T22:00:00Z'), true);

    // Normalizing is the one spelling of unset, so no epoch placeholder is ever stored.
    assert.equal(normalizeResetTime(EPOCH_ZERO), '');
    assert.equal(normalizeResetTime(''), '');
    assert.equal(normalizeResetTime(null), '');
    assert.equal(normalizeResetTime('2026-11-20T22:00:00Z'), '2026-11-20T22:00:00.000Z');
  });

  it('reports no hours to reset for the epoch placeholder', () => {
    assert.equal(calculateHoursUntilReset(EPOCH_ZERO), 0);
  });

  it('aggregates an epoch-zero quota summary into an unset window', () => {
    const summary = RetrieveUserQuotaSummaryResponseSchema.parse({
      response: {
        groups: [
          {
            displayName: 'Claude and GPT models',
            buckets: [
              {
                bucketId: '3p-weekly',
                displayName: 'Weekly Limit Remaining',
                window: 'weekly',
                remainingFraction: 1,
                resetTime: EPOCH_ZERO,
              },
            ],
          },
        ],
      },
    });

    const snapshots = aggregateUserQuotaSummary(summary, NOW_MS);
    assert.equal(snapshots.length, 1);
    const snapshot = snapshots[0]!;
    assert.equal(snapshot.poolId, 'claude');
    assert.equal(snapshot.resetTime, '');
    // The snapshot field is non-nullable, so only the bucket can say "no deadline".
    assert.equal(snapshot.hoursUntilReset, 0);
    assert.equal(snapshot.weekly?.resetTime, '');
    assert.equal(snapshot.weekly?.hoursUntilReset, null);
    assert.equal(snapshot.buckets?.[0]?.hoursUntilReset, null);

    // The emitted snapshot still satisfies the API payload schema.
    assert.equal(QuotaSnapshotSchema.parse(snapshot).resetTime, '');
  });

  it('aggregates a Language Server epoch-zero clock into an unset pool', () => {
    const pools = aggregateQuotaPools(
      [
        {
          label: 'Gemini 4 Argon',
          modelId: 'gemini-4-argon-medium',
          quotaInfo: { remainingFraction: 1, resetTime: EPOCH_ZERO },
        },
      ],
      NOW_MS
    );

    assert.equal(pools.length, 1);
    assert.equal(pools[0]?.poolGroup, 'gemini');
    assert.equal(pools[0]?.resetTime, '');
    assert.equal(pools[0]?.hoursUntilReset, 0);
    assert.equal(pools[0]?.weekly?.resetTime, '');
    assert.equal(pools[0]?.weekly?.hoursUntilReset, null);
  });

  it('synthesizes a cached epoch-zero pool without inventing a deadline', () => {
    const snapshots = snapshotsFromSentryState(
      {
        pools: {
          claude: { resetTime: EPOCH_ZERO, remainingFraction: 1, firedMilestones: [] },
        },
      },
      NOW_MS
    );

    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0]?.resetTime, '');
    assert.equal(snapshots[0]?.hoursUntilReset, 0);
    assert.equal(snapshots[0]?.weekly?.resetTime, '');
    assert.equal(snapshots[0]?.weekly?.hoursUntilReset, null);
  });

  it('stores an epoch-zero clock as an unset reset time on a new pool', () => {
    const { dir, cleanup } = makeTempDir('sentry_epoch_state_');
    const manager = new SentryStateManager({ db: new AppDatabase(join(dir, 'epoch.db')) });

    try {
      const created = manager.updatePoolQuota('claude', 1, EPOCH_ZERO, NOW_MS);
      assert.equal(created.earlyReset, null);
      assert.equal(manager.getPoolState('claude')?.resetTime, '');
    } finally {
      manager.close();
      cleanup();
    }
  });

  it('reports an early reset with an unset new clock when the refill reports the placeholder', () => {
    const { dir, cleanup } = makeTempDir('sentry_epoch_early_reset_');
    const manager = new SentryStateManager({ db: new AppDatabase(join(dir, 'epoch.db')) });
    const resetTime = new Date(NOW_MS + 48 * 3600 * 1000).toISOString();

    try {
      manager.updatePoolQuota('claude', 0.4, resetTime, NOW_MS);
      manager.recordMilestoneFired('claude', 24);

      const update = confirmRefill(manager, 'claude', 1, EPOCH_ZERO, NOW_MS + 60_000);

      assert.ok(update.earlyReset);
      assert.equal(update.earlyReset?.poolId, 'claude');
      assert.equal(update.earlyReset?.previousResetTime, resetTime);
      assert.equal(update.earlyReset?.resetTime, '');

      const pool = manager.getPoolState('claude');
      assert.equal(pool?.resetTime, '');
      assert.deepEqual(pool?.firedMilestones, []);
      assert.equal(pool?.remainingFraction, 1);
    } finally {
      manager.close();
      cleanup();
    }
  });

  it('rolls a normal reset cleanly into an idle pool when upstream reports epoch-zero at 100%', () => {
    const { dir, cleanup } = makeTempDir('sentry_epoch_normal_reset_');
    const manager = new SentryStateManager({ db: new AppDatabase(join(dir, 'epoch.db')) });
    const expiredReset = new Date(NOW_MS - 60_000).toISOString();

    try {
      manager.updatePoolQuota('claude', 0.4, expiredReset, NOW_MS - 3600_000);
      manager.recordMilestoneFired('claude', 24);

      const update = manager.updatePoolQuota('claude', 1, EPOCH_ZERO, NOW_MS);
      assert.equal(update.cycleRolled, true);
      assert.equal(update.earlyReset, null);

      const pool = manager.getPoolState('claude');
      assert.equal(pool?.resetTime, '');
      assert.deepEqual(pool?.firedMilestones, []);
      assert.equal(pool?.remainingFraction, 1);
    } finally {
      manager.close();
      cleanup();
    }
  });

  it('rolls a normal reset cleanly into idle within the 5-minute clock-skew guard window', () => {
    const { dir, cleanup } = makeTempDir('sentry_epoch_guard_window_');
    const manager = new SentryStateManager({ db: new AppDatabase(join(dir, 'epoch.db')) });
    const imminentReset = new Date(NOW_MS + 2 * 60_000).toISOString();

    try {
      manager.updatePoolQuota('claude', 0.4, imminentReset, NOW_MS - 3600_000);
      manager.recordMilestoneFired('claude', 24);

      const update = manager.updatePoolQuota('claude', 1, EPOCH_ZERO, NOW_MS);
      assert.equal(update.cycleRolled, true);
      assert.equal(update.earlyReset, null);

      const pool = manager.getPoolState('claude');
      assert.equal(pool?.resetTime, '');
      assert.deepEqual(pool?.firedMilestones, []);
      assert.equal(pool?.remainingFraction, 1);
    } finally {
      manager.close();
      cleanup();
    }
  });
});

describe('Connect-RPC client: ANTIGRAVITY_LS_PORT validation', () => {
  const original = process.env.ANTIGRAVITY_LS_PORT;
  afterEach(() => {
    if (original === undefined) delete process.env.ANTIGRAVITY_LS_PORT;
    else process.env.ANTIGRAVITY_LS_PORT = original;
  });

  const portOf = (raw: string): { port: number; fallbackPorts: number[] } => {
    process.env.ANTIGRAVITY_LS_PORT = raw;
    const client = new ConnectRpcQuotaClient({
      enableCli: false,
      enableProcessDiscovery: false,
    });
    const self = client as unknown as { port: number; fallbackPorts: number[] };
    return { port: self.port, fallbackPorts: self.fallbackPorts };
  };

  it('falls back to 60643 for a value that is not a port', () => {
    for (const raw of ['abc', '0x', '70000', '-1', '60643.5', '']) {
      const { port, fallbackPorts } = portOf(raw);
      assert.equal(port, 60643, `port for ${JSON.stringify(raw)}`);
      assert.equal(
        fallbackPorts.every((value) => Number.isInteger(value)),
        true
      );
    }
  });

  it('accepts a valid explicit port and keeps it first in the fallback list', () => {
    const { port, fallbackPorts } = portOf('60650');
    assert.equal(port, 60650);
    assert.deepEqual(fallbackPorts, [60650, 60643, 60642]);
  });
});

describe('Reset-time shape validation', () => {
  it('rejects values Date.parse would accept without an ISO date-time shape', () => {
    assert.equal(resetTimeMs('0'), null);
    assert.equal(resetTimeMs('2026'), null);
    assert.equal(resetTimeMs('May 1, 2026'), null);
    assert.equal(resetTimeMs('2026-05-01'), null);
  });

  it('canonicalizes a padded ISO instant to a UTC ISO timestamp', () => {
    assert.equal(resetTimeMs(' 2026-05-01T00:00:00Z '), Date.parse('2026-05-01T00:00:00Z'));
    assert.equal(isValidResetTime(' 2026-05-01T00:00:00Z '), true);
    assert.equal(normalizeResetTime(' 2026-05-01T00:00:00Z '), '2026-05-01T00:00:00.000Z');
    assert.equal(normalizeResetTime(' 1970-01-01T00:00:00Z '), '');
  });

  it('canonicalizes offset timestamps and preserves explicit fractional seconds', () => {
    assert.equal(normalizeResetTime('2026-05-01T02:00:00+02:00'), '2026-05-01T00:00:00.000Z');
    assert.equal(normalizeResetTime('2026-11-20T22:00:00.123Z'), '2026-11-20T22:00:00.123Z');
    assert.equal(normalizeResetTime('2026-05-01T00:00:00Z'), '2026-05-01T00:00:00.000Z');
    assert.equal(normalizeResetTime(null), '');
  });
});

describe('Sentry diagnostic logging', () => {
  const farFuture = new Date(Date.now() + 8 * 3600 * 1000).toISOString();

  const usageEnvelope = (): string =>
    JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: '',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.73,
                  reset_time: farFuture,
                  disabled: false,
                },
              ],
            },
          ],
        },
      },
    });

  const creditsEnvelope = JSON.stringify({ command: { data: { remaining_credits: 7 } } });

  it('logs the CLI /usage spawn with elapsed ms on success and failure', async () => {
    const memory = createMemorySink();
    const failingClient = new ConnectRpcQuotaClient({
      enableCli: true,
      enableProcessDiscovery: false,
      timeoutMs: 500,
      logger: createLogger({ namespace: 'sentry-test', minLevel: 'debug', sinks: [memory.sink] }),
      execFileFn: async () => {
        throw new Error('agy: command not found');
      },
    });
    await assert.rejects(() => failingClient.fetchQuota());
    const failing = memory.records.filter((r) => r.level === 'debug').map((r) => r.formatted);
    assert.ok(
      failing.some((m) => m.includes('CLI /usage spawn failed after')),
      'expected a spawn-failure debug line with elapsed ms\n' + failing.join('\n')
    );
    assert.ok(
      failing.some((m) => m.includes('command not found')),
      'expected the spawn error message (no argv/token)\n' + failing.join('\n')
    );

    memory.clear();
    let releaseUsage: (() => void) | undefined;
    const usageStarted = new Promise<void>((resolve) => {
      releaseUsage = resolve;
    });
    let usageCalls = 0;
    const successClient = new ConnectRpcQuotaClient({
      enableCli: true,
      enableProcessDiscovery: false,
      logger: createLogger({ namespace: 'sentry-test', minLevel: 'debug', sinks: [memory.sink] }),
      execFileFn: async (_file: string, args: readonly string[]) => {
        if (!args.includes('/usage')) {
          return { stdout: creditsEnvelope, stderr: '' };
        }
        usageCalls += 1;
        await usageStarted;
        return { stdout: usageEnvelope(), stderr: '' };
      },
    });

    const first = successClient.fetchQuota();
    const joined = Promise.all([successClient.fetchQuota(), successClient.fetchQuota()]);
    releaseUsage!();
    const [firstRes] = await Promise.all([first, joined]);
    assert.equal(usageCalls, 1, 'concurrent fetchQuota calls must share one probe');
    assert.equal(firstRes?.length, 1);

    // A follow-up call within the refresh window is served from cache.
    await successClient.fetchQuota();

    const lines = memory.records.filter((r) => r.level === 'debug').map((r) => r.formatted);
    assert.ok(
      lines.some((m) => m.includes('CLI /usage spawn succeeded in')),
      'expected a spawn-success debug line with elapsed ms\n' + lines.join('\n')
    );
    assert.ok(
      lines.some((m) =>
        m.includes('Quota probe already in flight; coalescing onto the shared probe')
      ),
      'expected a coalesced-hit debug line\n' + lines.join('\n')
    );
    assert.ok(
      lines.some((m) => /Quota cache hit: serving 1 snapshot\(s\) \d+ms old/.test(m)),
      'expected a cache-hit debug line with model count and staleness\n' + lines.join('\n')
    );
  });

  it('logs the updated credit balance after a successful /credits parse', async () => {
    const memory = createMemorySink();
    const client = new ConnectRpcQuotaClient({
      enableCli: true,
      enableProcessDiscovery: false,
      logger: createLogger({ namespace: 'sentry-test', minLevel: 'debug', sinks: [memory.sink] }),
      execFileFn: async (_file: string, args: readonly string[]) => {
        if (args.includes('/usage')) {
          return { stdout: usageEnvelope(), stderr: '' };
        }
        return { stdout: creditsEnvelope, stderr: '' };
      },
    });
    await client.fetchQuota();
    await client.getRemainingCredits();
    const lines = memory.records.filter((r) => r.level === 'debug').map((r) => r.formatted);
    assert.ok(
      lines.some(
        (m) => m.includes('CLI /credits probe succeeded in') && m.includes('remaining credits: 7')
      ),
      'expected credits debug line with elapsed ms and balance\n' + lines.join('\n')
    );
  });

  it('logs the raw reset time when a bucket reports no usable deadline', async () => {
    const memory = createMemorySink();
    const openWindowEnvelope = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Claude and GPT models',
              description: '',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.85,
                },
              ],
            },
          ],
        },
      },
    });

    const client = new ConnectRpcQuotaClient({
      enableCli: true,
      enableProcessDiscovery: false,
      logger: createLogger({ namespace: 'sentry-test', minLevel: 'info', sinks: [memory.sink] }),
      execFileFn: async (_file: string, args: readonly string[]) =>
        args.includes('/usage')
          ? { stdout: openWindowEnvelope, stderr: '' }
          : { stdout: creditsEnvelope, stderr: '' },
    });

    await client.fetchQuota();
    const lines = memory.records
      .filter((r) => r.level === 'info')
      .map((record) => record.formatted);
    assert.ok(
      lines.some((m) => m.includes('3p-weekly') && m.includes('raw: "1970-01-01T00:00:00Z"')),
      'the epoch must be reported with its raw value\n' + lines.join('\n')
    );
    assert.ok(
      lines.some((m) => m.includes('3p-5h') && m.includes('raw: undefined')),
      'an absent reset time must be distinguishable from the epoch\n' + lines.join('\n')
    );

    memory.clear();
    await client.fetchQuota(true);
    const repeats = memory.records
      .filter((r) => r.formatted.includes('reported no usable reset time'))
      .map((r) => r.formatted);
    assert.deepEqual(repeats, [], 'an unchanged raw value must not re-log on every probe');
  });

  it('warns once when early_reset_notice pools_json fails to parse', async () => {
    const { dir, cleanup } = makeTempDir('sentry_store_');
    const dbPath = join(dir, 'test.db');
    const db = new AppDatabase(dbPath);
    try {
      const raw = db.getRawDb();
      raw
        .prepare('INSERT INTO early_reset_notice (id, detected_at, pools_json) VALUES (1, ?, ?)')
        .run(new Date().toISOString(), '{not valid json');
      const memory = createMemorySink();
      const removeSink = logger.addSink(memory.sink);
      try {
        const store = new SentryStore(raw);
        const notice = store.readEarlyResetNotice();
        assert.ok(notice, 'expected a notice row to be returned');
        assert.deepEqual(notice.pools, []);
        const warns = memory.records.filter((r) => r.level === 'warn').map((r) => r.formatted);
        assert.ok(
          warns.some((m) => m.includes('Failed to parse early reset notice pools_json')),
          'expected the pools_json parse warning\n' + warns.join('\n')
        );
        assert.ok(
          !warns.some((m) => m.includes('{not valid json')),
          'the malformed raw JSON must not be logged\n' + warns.join('\n')
        );
      } finally {
        removeSink();
      }
    } finally {
      db.close();
      cleanup();
    }
  });
});

describe('Sentry state: probe clock and transaction safety', () => {
  const openManager = (prefix: string) => {
    const { dir, cleanup } = makeTempDir(prefix);
    const manager = new SentryStateManager(join(dir, 'state.json'));
    const store = (manager as any).store as SentryStore;
    return {
      manager,
      store,
      close: () => {
        manager.close();
        cleanup();
      },
    };
  };

  it('keeps lastProbeAt at the last successful probe while failed probes update source and auth', async () => {
    const { dir, cleanup } = makeTempDir('sentry_probe_clock_');
    const statePath = join(dir, 'state.json');
    const manager = new SentryStateManager(statePath);

    try {
      manager.updateProbe('connect_rpc', '2026-11-14T00:00:00.000Z');
      manager.updateProbe('unreachable', '2026-11-14T00:01:00.000Z');
      assert.equal(manager.getState().lastProbeAt, '2026-11-14T00:00:00.000Z');
      assert.equal(manager.getState().lastProbeSource, 'unreachable');

      manager.updateProbe('auth_required', '2026-11-14T00:02:00.000Z', {
        authRequired: true,
        authErrorMessage: 'Antigravity CLI is not authenticated.',
      });
      const failed = manager.getState();
      assert.equal(failed.lastProbeAt, '2026-11-14T00:00:00.000Z');
      assert.equal(failed.lastProbeSource, 'auth_required');
      assert.equal(failed.authRequired, true);
      assert.equal(failed.authErrorMessage, 'Antigravity CLI is not authenticated.');

      manager.updateProbe('cli', '2026-11-14T00:03:00.000Z');
      const recovered = manager.getState();
      assert.equal(recovered.lastProbeAt, '2026-11-14T00:03:00.000Z');
      assert.equal(recovered.lastProbeSource, 'cli');
      assert.equal(recovered.authRequired, false);

      const reloaded = new SentryStateManager(statePath);
      try {
        const stored = await reloaded.load();
        assert.equal(stored.lastProbeAt, '2026-11-14T00:03:00.000Z');
        assert.equal(stored.lastProbeSource, 'cli');
        assert.equal(stored.authRequired, false);

        reloaded.updateProbe('auth_required', '2026-11-14T00:04:00.000Z');
        const afterFailure = await reloaded.load();
        assert.equal(afterFailure.lastProbeAt, '2026-11-14T00:03:00.000Z');
        assert.equal(afterFailure.lastProbeSource, 'auth_required');
      } finally {
        reloaded.close();
      }
    } finally {
      manager.close();
      cleanup();
    }
  });

  it('rolls a fresh cycle when a pool with no reset window reports its first deadline', () => {
    const { manager, close } = openManager('sentry_first_window_');
    const nowMs = Date.parse('2026-11-14T12:00:00Z');
    const resetTime = new Date(nowMs + 48 * 3600 * 1000).toISOString();

    try {
      manager.updatePoolQuota('claude', 0.4, '', nowMs);
      manager.recordMilestoneFired('claude', 24, new Date(nowMs).toISOString());
      assert.deepEqual(manager.getState().pools.claude?.firedMilestones, ['24h']);

      const update = manager.updatePoolQuota('claude', 0.5, resetTime, nowMs + 60_000);

      assert.equal(update.cycleRolled, true);
      assert.equal(update.earlyReset, null);
      const pool = manager.getPoolState('claude');
      assert.equal(pool?.resetTime, resetTime);
      assert.deepEqual(pool?.firedMilestones, []);
      assert.equal(pool?.lastAlertSentAt, null);
      assert.equal(pool?.remainingFraction, 0.5);
      assert.equal(pool?.samples?.length, 1);
      assert.equal(pool?.samples?.[0]?.resetTime, resetTime);
    } finally {
      close();
    }
  });

  it('leaves probe, notice, and full-state memory unchanged when their writes throw', () => {
    const { manager, store, close } = openManager('sentry_tx_state_');
    try {
      manager.setState({
        version: 1,
        lastProbeAt: '2026-11-14T00:00:00.000Z',
        lastProbeSource: 'connect_rpc',
        pools: {
          claude: {
            resetTime: '2026-11-20T22:00:00.000Z',
            remainingFraction: 0.5,
            firedMilestones: ['24h'],
            lastAlertSentAt: null,
          },
        },
      });
      const baseline = manager.getState();

      store.writeProbe = () => {
        throw new Error('probe write failed');
      };
      assert.throws(
        () => manager.updateProbe('unreachable', '2026-11-14T01:00:00.000Z'),
        /probe write failed/
      );
      assert.deepEqual(manager.getState(), baseline);

      store.writeEarlyResetNotice = () => {
        throw new Error('notice write failed');
      };
      assert.throws(
        () =>
          manager.recordEarlyResetNotice(
            [
              {
                poolId: 'claude',
                previousRemainingFraction: 0.4,
                remainingFraction: 1,
                previousResetTime: '2026-11-15T00:00:00.000Z',
                resetTime: '2026-11-16T00:00:00.000Z',
              },
            ],
            '2026-11-14T00:00:00.000Z'
          ),
        /notice write failed/
      );
      assert.deepEqual(manager.getState(), baseline);

      store.replaceAll = () => {
        throw new Error('replace failed');
      };
      assert.throws(
        () => manager.setState({ ...baseline, lastProbeSource: 'cli' }),
        /replace failed/
      );
      assert.deepEqual(manager.getState(), baseline);
    } finally {
      close();
    }
  });

  it('leaves pool state unchanged when quota, reconciliation, milestone, or notice writes throw', () => {
    const { manager, store, close } = openManager('sentry_tx_pools_');
    const nowMs = Date.parse('2026-11-14T12:00:00Z');
    const resetTime = new Date(nowMs + 48 * 3600 * 1000).toISOString();

    try {
      manager.updatePoolQuota('claude', 0.4, resetTime, nowMs);
      manager.updatePoolQuota('gemini', 0.9, resetTime, nowMs);
      manager.recordEarlyResetNotice(
        [
          {
            poolId: 'claude',
            previousRemainingFraction: 0.4,
            remainingFraction: 1,
            previousResetTime: '2026-11-15T00:00:00.000Z',
            resetTime: '2026-11-16T00:00:00.000Z',
          },
          {
            poolId: 'gemini',
            previousRemainingFraction: 0.4,
            remainingFraction: 1,
            previousResetTime: '2026-11-15T00:00:00.000Z',
            resetTime: '2026-11-16T00:00:00.000Z',
          },
        ],
        '2026-11-14T12:00:00.000Z'
      );
      const baseline = manager.getState();

      store.writePool = () => {
        throw new Error('pool write failed');
      };
      assert.throws(
        () => manager.updatePoolQuota('claude', 0.3, resetTime, nowMs + 60_000),
        /pool write failed/
      );
      assert.deepEqual(manager.getState(), baseline);

      store.deletePool = () => {
        throw new Error('delete failed');
      };
      assert.deepEqual(manager.reconcilePools(['gemini']), []);
      assert.deepEqual(manager.reconcilePools(['gemini']), []);
      assert.throws(() => manager.reconcilePools(['gemini']), /delete failed/);
      assert.deepEqual(manager.getState(), baseline);

      store.insertMilestone = () => {
        throw new Error('milestone write failed');
      };
      assert.throws(
        () => manager.recordMilestoneFired('claude', 24, new Date(nowMs).toISOString()),
        /milestone write failed/
      );
      assert.deepEqual(manager.getState(), baseline);
      assert.throws(
        () => manager.recordSupersededMilestones('claude', [12]),
        /milestone write failed/
      );
      assert.deepEqual(manager.getState(), baseline);

      store.recordDeliveredAlert = () => {
        throw new Error('alert write failed');
      };
      assert.throws(
        () =>
          manager.recordDeliveredAlert({
            poolId: 'claude',
            resetTime,
            milestoneHours: 24,
            headroomPercent: 40,
            firedAt: new Date(nowMs).toISOString(),
          }),
        /alert write failed/
      );
      assert.deepEqual(manager.getState(), baseline);

      store.writeEarlyResetNotice = () => {
        throw new Error('dismiss failed');
      };
      assert.throws(() => manager.dismissEarlyResetNotice(), /dismiss failed/);
      assert.deepEqual(manager.getState(), baseline);

      store.ensurePoolRow = () => {
        throw new Error('row failed');
      };
      assert.throws(
        () => manager.recordMilestoneFired('new-pool', 24, new Date(nowMs).toISOString()),
        /row failed/
      );
      assert.deepEqual(manager.getState(), baseline);
    } finally {
      close();
    }
  });
});

describe('CLI auth failure detection via process streams', () => {
  it('detects auth failures in stderr or stdout, including Buffers and plain objects', () => {
    const stderrOnly = Object.assign(new Error('Command failed: agy /usage'), {
      stderr: 'Error: not logged in yet',
    });
    assert.equal(isCliAuthFailure(stderrOnly), true);

    const stdoutOnlyPlain = {
      message: 'spawn failed',
      stdout: Buffer.from('Please sign in to continue'),
    };
    assert.equal(isCliAuthFailure(stdoutOnlyPlain), true);

    const stderrBuffer = Object.assign(new Error('exit 1'), {
      stdout: '{"status":"ERROR"}',
      stderr: Buffer.from('Error: Unauthenticated request'),
    });
    assert.equal(isCliAuthFailure(stderrBuffer), true);

    assert.equal(isCliAuthFailure(new Error('Launch the CLI without arguments to sign in.')), true);
  });

  it('returns false for non-auth errors with populated streams', () => {
    const nonAuth = Object.assign(new Error('Command failed: agy /usage'), {
      stdout: '{"status":"SUCCESS"}',
      stderr: 'Error: transient network timeout',
    });
    assert.equal(isCliAuthFailure(nonAuth), false);
    assert.equal(
      isCliAuthFailure({ message: 'spawn ENOENT', stderr: Buffer.from('command not found') }),
      false
    );
    assert.equal(isCliAuthFailure(null), false);
  });
});

describe('Connect-RPC client: explicit target precedence and probe scheduling', () => {
  it('keeps explicit port, fallback ports, and CSRF token when discovery reports conflicts', async () => {
    let lastHeaders: Record<string, string | string[] | undefined> = {};
    const server = createServer((req, res) => {
      lastHeaders = req.headers;
      req.resume();
      req.on('end', () => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            req.url?.includes('RetrieveUserQuotaSummary') ? {} : createMock13ModelsResponse()
          )
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    let discoveryCalls = 0;
    const baseExec = conflictingDiscoveryExec(9999, 'discovered-token');
    const execFileFn: ExecFileAsyncFn = async (file, args, options) => {
      discoveryCalls += 1;
      return baseExec(file, args, options);
    };

    const client = new ConnectRpcQuotaClient({
      port,
      csrfToken: 'explicit-token',
      enableCli: false,
      enableProcessDiscovery: true,
      timeoutMs: 500,
      execFileFn,
    });

    try {
      const snapshots = await client.fetchQuota();
      assert.equal(snapshots.length, 2);
      assert.ok(discoveryCalls > 0, 'discovery must have been attempted');
      assert.equal((client as any).port, port);
      assert.equal((client as any).fallbackPorts.includes(9999), false);
      assert.equal((client as any).csrfToken, 'explicit-token');
      assert.equal(lastHeaders['x-codeium-csrf-token'], 'explicit-token');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps an updated endpoint and CSRF token when discovery reports conflicts', async () => {
    let allowSuccess = false;
    const seenTokens: string[] = [];
    let requestCount = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        requestCount += 1;
        seenTokens.push(String(req.headers['x-codeium-csrf-token'] ?? ''));
        if (!allowSuccess) {
          res.statusCode = 503;
          res.end('unavailable');
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            req.url?.includes('RetrieveUserQuotaSummary') ? {} : createMock13ModelsResponse()
          )
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const endpoint = `http://127.0.0.1:${port}`;
    const baseExec = conflictingDiscoveryExec(9999, 'discovered-token');
    const execFileFn: ExecFileAsyncFn = async (file, args, options) => {
      allowSuccess = true;
      return baseExec(file, args, options);
    };

    const client = new ConnectRpcQuotaClient({
      enableCli: false,
      enableProcessDiscovery: true,
      timeoutMs: 500,
      execFileFn,
    });
    client.updateConfig({
      antigravityEndpointUrl: endpoint,
      antigravityCsrfToken: 'updated-token',
    });

    try {
      const snapshots = await client.fetchQuota();
      assert.equal(snapshots.length, 2);
      assert.equal((client as any).endpointUrl, endpoint);
      assert.equal((client as any).csrfToken, 'updated-token');
      assert.ok(requestCount >= 2, 'discovery retry must still use the configured endpoint');
      assert.deepEqual(
        seenTokens,
        Array.from({ length: requestCount }, () => 'updated-token')
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('does not run /usage twice when the RPC-cooldown CLI probe fails non-auth', async () => {
    let usageCalls = 0;
    let failUsage = false;
    const execFileFn: ExecFileAsyncFn = async (_file, args) => {
      if (!args.includes('/usage')) {
        return { stdout: creditsEnvelopeFor(1), stderr: '' };
      }
      usageCalls += 1;
      if (failUsage) throw new Error('transient /usage timeout');
      return { stdout: cliUsageEnvelope(0.73), stderr: '' };
    };

    const client = new ConnectRpcQuotaClient({
      port: 59997,
      fallbackPorts: [59997],
      csrfToken: 'test-token',
      timeoutMs: 150,
      minRefreshIntervalMs: 0,
      enableCli: true,
      enableProcessDiscovery: false,
      execFileFn,
    });

    const first = await client.fetchQuota();
    assert.equal(first.length, 1);
    assert.equal(client.getLastProbeSource(), 'cli');

    usageCalls = 0;
    failUsage = true;
    await assert.rejects(
      () => client.fetchQuota(),
      (err: any) => err?.code === 'LANGUAGE_SERVER_UNAVAILABLE'
    );
    assert.equal(usageCalls, 1, 'the cooldown path must probe the CLI only once per fetch');
  });

  it('runs a fresh probe for a forced fetch instead of coalescing onto a stale probe', async () => {
    let usageCalls = 0;
    let firstStartedResolve!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const execFileFn: ExecFileAsyncFn = async (_file, args) => {
      if (!args.includes('/usage')) {
        return { stdout: creditsEnvelopeFor(2), stderr: '' };
      }
      usageCalls += 1;
      if (usageCalls === 1) {
        firstStartedResolve();
        await firstGate;
        return { stdout: cliUsageEnvelope(0.5), stderr: '' };
      }
      return { stdout: cliUsageEnvelope(0.9), stderr: '' };
    };

    const client = new ConnectRpcQuotaClient({
      enableCli: true,
      enableProcessDiscovery: false,
      minRefreshIntervalMs: 0,
      execFileFn,
    });

    const first = client.fetchQuota();
    await firstStarted;
    const forced = client.fetchQuota(true);
    assert.equal(usageCalls, 1, 'the forced call must wait for the in-flight probe');
    releaseFirst();

    const [firstSnapshots, forcedSnapshots] = await Promise.all([first, forced]);
    assert.equal(usageCalls, 2);
    assert.equal(firstSnapshots[0]?.remainingFraction, 0.5);
    assert.equal(forcedSnapshots[0]?.remainingFraction, 0.9);
    assert.equal((client as any).inFlightFetch, null);
  });
});
