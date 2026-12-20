import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ky from 'ky';
import { ConfigStore } from '../../src/config/store.js';
import { AppDatabase } from '../../src/storage/db.js';
import type { QuotaSnapshot } from '../../src/shared/contracts.js';
import { Coordinator } from '../../src/coordinator/index.js';
import { computeDispatchForecast } from '../../src/coordinator/forecast.js';
import { CANONICAL_AGY_MODELS } from '../../src/shared/models.js';
import type { InfoNotice } from '../../src/notify/types.js';
import { startWebServer, closeWebServer } from '../../src/web/server.js';
import { makeTempDir } from '../e2e/harness/index.js';

const makeCoordinator = (
  dir: string,
  options: { defaultDispatchModel?: string; notifier?: any } = {}
) => {
  const db = new AppDatabase(path.join(dir, 'test.db'));
  const configStore = new ConfigStore(db, {
    coordinatorEnabled: true,
    defaultDispatchModel: options.defaultDispatchModel ?? 'claude-sonnet-5-5',
    poolGroupPolicies: {
      claude: { alertsEnabled: true, dispatchEnabled: true },
      gemini: { alertsEnabled: true, dispatchEnabled: true },
    },
    repositories: [{ id: 'agylity', name: 'OtterBoops/agylity', path: dir, defaultBranch: 'main' }],
  });
  const coordinator = new Coordinator({
    configStore,
    ...(options.notifier ? { notifier: options.notifier } : {}),
  });
  return { db, configStore, coordinator };
};

const unopenedPool = (poolGroup: 'gemini' | 'claude', fraction = 1): QuotaSnapshot => ({
  poolId: poolGroup,
  poolGroup,
  displayName: poolGroup === 'claude' ? 'Claude and GPT models' : 'Gemini Models',
  remainingFraction: fraction,
  resetTime: '',
  hoursUntilReset: 0,
  models: [],
});

const openPool = (
  poolGroup: 'gemini' | 'claude',
  resetTime: string,
  fraction = 0.5,
  hoursUntilReset = 10
): QuotaSnapshot => ({
  poolId: poolGroup,
  poolGroup,
  displayName: poolGroup === 'claude' ? 'Claude and GPT models' : 'Gemini Models',
  remainingFraction: fraction,
  resetTime,
  hoursUntilReset,
  models: [],
});

describe('Routine on_reset trigger mode', () => {
  it('fires once on an unopened pool, stamps unopened, bounds expiry and skips burn kick', async () => {
    const { dir, cleanup } = makeTempDir('onreset_unopened_');
    const notices: InfoNotice[] = [];
    const { db, coordinator } = makeCoordinator(dir, {
      notifier: {
        channelName: 'test',
        initialize: async () => {},
        notifyQuotaAlert: async () => ({ delivered: true, results: {} }),
        notifyDispatchStatus: async () => {},
        notifyInfo: async (notice: InfoNotice) => {
          notices.push(notice);
        },
        shutdown: async () => {},
      },
    });
    try {
      const rt = coordinator.queue.createRoutineTask({
        title: 'On Reset Routine',
        prompt: 'Run on a fresh pool',
        repositoryId: 'agylity',
        cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
        triggerBeforeResetHours: 1,
        minHeadroomPercent: 10,
        triggerMode: 'on_reset',
      });

      const before = Date.now();
      const spawned = await coordinator.triggerEligibleRoutines([unopenedPool('claude')]);
      assert.equal(spawned.length, 1);
      const task = spawned[0]!;
      assert.equal(task.tier, 'routine');
      assert.equal(task.scheduleMode, 'immediate');
      assert.ok(task.expiresAt, 'an on_reset spawn must carry a bounded expiry');
      const ttl = Date.parse(task.expiresAt) - before;
      assert.ok(ttl > 60 * 60 * 1000 && ttl < 3 * 60 * 60 * 1000, `expected ~2h TTL, got ${ttl}`);
      assert.equal(notices.length, 0, 'on_reset spawns never announce a burn kick');

      const stamped = coordinator.queue.getRoutineTask(rt.id)!;
      assert.equal(stamped.lastTriggeredCycles.claude, 'unopened');
      assert.equal(stamped.lastTriggeredResetTime, 'unopened');
    } finally {
      db.close();
      cleanup();
    }
  });

  it('never loops within the same cycle after completion', async () => {
    const { dir, cleanup } = makeTempDir('onreset_no_loop_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const rt = coordinator.queue.createRoutineTask({
        title: 'No loop',
        prompt: 'Run once',
        repositoryId: 'agylity',
        cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
        minHeadroomPercent: 10,
        triggerMode: 'on_reset',
      });
      const resetTime = new Date(Date.now() + 48 * 3_600_000).toISOString();
      const snapshots = [openPool('claude', resetTime)];

      const first = await coordinator.triggerEligibleRoutines(snapshots);
      assert.equal(first.length, 1);
      await coordinator.reportTaskStatus(first[0]!.id, { status: 'completed' });

      const second = await coordinator.triggerEligibleRoutines(snapshots);
      assert.equal(second.length, 0, 'on_reset must not re-arm inside the same weekly cycle');
      assert.equal(
        coordinator.computeRoutineEligibility(coordinator.queue.getRoutineTask(rt.id)!, snapshots)
          .state,
        'cycle_complete'
      );

      await new Promise((resolve) => setTimeout(resolve, 0));
      const nextCycle = [openPool('claude', new Date(Date.now() + 168 * 3_600_000).toISOString())];
      const third = await coordinator.triggerEligibleRoutines(nextCycle);
      assert.equal(third.length, 1);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('does not re-arm an unopened cycle after completion', async () => {
    const { dir, cleanup } = makeTempDir('onreset_no_loop_unopened_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.queue.createRoutineTask({
        title: 'No loop unopened',
        prompt: 'Run once',
        repositoryId: 'agylity',
        cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
        triggerMode: 'on_reset',
      });
      const first = await coordinator.triggerEligibleRoutines([unopenedPool('claude')]);
      assert.equal(first.length, 1);
      await coordinator.reportTaskStatus(first[0]!.id, { status: 'completed' });
      const second = await coordinator.triggerEligibleRoutines([unopenedPool('claude')]);
      assert.equal(second.length, 0);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('promotes an unopened stamp to the weekly resetTime before ticks so the opened pool does not double-fire', async () => {
    const { dir, cleanup } = makeTempDir('onreset_promote_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const rt = coordinator.queue.createRoutineTask({
        title: 'Promote me',
        prompt: 'Run once',
        repositoryId: 'agylity',
        cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
        triggerMode: 'on_reset',
      });

      const first = await coordinator.triggerEligibleRoutines([unopenedPool('claude')]);
      assert.equal(first.length, 1);
      await coordinator.reportTaskStatus(first[0]!.id, { status: 'completed' });

      const resetTime = new Date(Date.now() + 6 * 24 * 3_600_000).toISOString();
      coordinator.onQuotaUpdated([openPool('claude', resetTime)]);

      const promoted = coordinator.queue.getRoutineTask(rt.id)!;
      assert.equal(promoted.lastTriggeredCycles.claude, resetTime);
      assert.equal(promoted.lastTriggeredResetTime, resetTime);

      await coordinator.triggerEligibleAutonomousTasks([openPool('claude', resetTime)]);
      const tasks = coordinator.queue
        .listTasks({ limit: 10 })
        .filter((task) => task.originId === rt.id);
      assert.equal(tasks.length, 1, 'opening the pool must not fire a second run');
    } finally {
      db.close();
      cleanup();
    }
  });

  it('holds on a 0% short-term cooldown even with full weekly headroom', async () => {
    const { dir, cleanup } = makeTempDir('onreset_5h_cooldown_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const rt = coordinator.queue.createRoutineTask({
        title: 'Cooldown gate',
        prompt: 'Wait for the 5h window',
        repositoryId: 'agylity',
        cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
        minHeadroomPercent: 10,
        triggerMode: 'on_reset',
      });
      const cooldown: QuotaSnapshot = {
        ...unopenedPool('claude', 1),
        shortTerm: {
          bucketId: '3p-5h',
          displayName: '5-Hour',
          remainingFraction: 0,
          resetTime: '',
        },
      };
      assert.equal((await coordinator.triggerEligibleRoutines([cooldown])).length, 0);
      assert.equal(
        coordinator.computeRoutineEligibility(coordinator.queue.getRoutineTask(rt.id)!, [cooldown])
          .state,
        'low_headroom'
      );
      assert.equal(coordinator.queue.getRoutineTask(rt.id)!.lastTriggeredCycles.claude, undefined);

      const recovered: QuotaSnapshot = {
        ...cooldown,
        shortTerm: { ...cooldown.shortTerm!, remainingFraction: 0.4 },
      };
      const spawned = await coordinator.triggerEligibleRoutines([recovered]);
      assert.equal(spawned.length, 1);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('seeds active pools mid-week while leaving unopened pools to fire on the next tick', async () => {
    const { dir, cleanup } = makeTempDir('onreset_seed_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const resetTime = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString();
      await coordinator.triggerEligibleAutonomousTasks([
        openPool('claude', resetTime),
        unopenedPool('gemini'),
      ]);

      const created = coordinator.queue.createRoutineTask({
        title: 'Multi pool seed',
        prompt: 'Run on either pool',
        repositoryId: 'agylity',
        cascade: [
          { model: 'claude-sonnet-5-5', effort: 'medium' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
        triggerMode: 'on_reset',
      });
      const seeded = coordinator.seedOnResetRoutineCycles(created);
      assert.equal(seeded.lastTriggeredCycles.claude, resetTime);
      assert.equal(seeded.lastTriggeredCycles.gemini, undefined);

      const spawned = await coordinator.triggerEligibleRoutines([
        openPool('claude', resetTime),
        unopenedPool('gemini'),
      ]);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0]!.poolGroup, 'gemini');
      const stamped = coordinator.queue.getRoutineTask(created.id)!;
      assert.equal(stamped.lastTriggeredCycles.claude, resetTime);
      assert.equal(stamped.lastTriggeredCycles.gemini, 'unopened');
    } finally {
      db.close();
      cleanup();
    }
  });

  it('rejects manual pre_reset dispatch when no targeted pool reports a reset deadline', async () => {
    const { dir, cleanup } = makeTempDir('pre_reset_refusal_');
    const { db, coordinator } = makeCoordinator(dir, { defaultDispatchModel: 'claude-sonnet-5-5' });
    try {
      await coordinator.triggerEligibleAutonomousTasks([unopenedPool('claude')]);
      const refused = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'Burn nothing forever',
        scheduleMode: 'pre_reset',
      });
      assert.equal(refused.success, false);
      assert.equal(refused.code, 'QUOTA_BURN_CONDITIONS_NOT_MET');
      assert.match(String(refused.error), /reset deadline/);
      assert.equal(coordinator.queue.listTasks({ limit: 10 }).length, 0);

      const refusedNoTelemetry = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'No telemetry either',
        scheduleMode: 'pre_reset',
      });
      assert.equal(refusedNoTelemetry.success, false);
      assert.equal(refusedNoTelemetry.code, 'QUOTA_BURN_CONDITIONS_NOT_MET');
    } finally {
      db.close();
      cleanup();
    }
  });

  it('pre_reset eligibility prefers the soonest active countdown over a sibling no-deadline message', async () => {
    const { dir, cleanup } = makeTempDir('routine_mask_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const rt = coordinator.queue.createRoutineTask({
        title: 'Multi hop',
        prompt: 'Prefer live countdown',
        repositoryId: 'agylity',
        cascade: [
          { model: 'claude-sonnet-5-5', effort: 'medium' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
        triggerBeforeResetHours: 4,
        minHeadroomPercent: 10,
      });
      const eligibility = coordinator.computeRoutineEligibility(rt, [
        unopenedPool('claude'),
        openPool('gemini', new Date(Date.now() + 10 * 3_600_000).toISOString(), 0.8, 10),
      ]);
      assert.equal(eligibility.state, 'waiting_window');
      assert.match(eligibility.detail, /Reset in 10\.0h/);
      assert.doesNotMatch(eligibility.detail, /no pending reset deadline/);

      const soonest = coordinator.computeRoutineEligibility(rt, [
        openPool('claude', new Date(Date.now() + 20 * 3_600_000).toISOString(), 0.8, 20),
        openPool('gemini', new Date(Date.now() + 10 * 3_600_000).toISOString(), 0.8, 10),
      ]);
      assert.equal(soonest.state, 'waiting_window');
      assert.match(soonest.detail, /Reset in 10\.0h/);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('prefers a ready routine over an upcoming burn window and an under-floor pool', () => {
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const base = {
      nowMs,
      coordinatorEnabled: true,
      routinesEnabled: true,
      authRequired: false,
      defaultModel: 'claude-sonnet-5-5',
      minDispatchHeadroomPercent: 10,
      quotaBurnMaxHours: 12,
      allowOverage: false,
      poolGroupPolicies: {
        gemini: { alertsEnabled: true, dispatchEnabled: true },
        claude: { alertsEnabled: true, dispatchEnabled: true },
      },
      autonomy: { quenched: false, remainingMs: 0 },
      runnersOnline: 1,
      activeRuns: [],
      catalog: CANONICAL_AGY_MODELS,
      backlog: {
        pendingItems: [],
        activeRepositoryIds: [],
        activeCount: 0,
        concurrency: 'single' as const,
        minHeadroomPercent: 10,
      },
      routines: [
        {
          enabled: true,
          eligibility: { state: 'ready' as const, label: 'Ready', detail: 'Dispatches on Claude' },
        },
      ],
    };

    const upcoming = computeDispatchForecast({
      ...base,
      quotas: [
        { ...unopenedPool('claude'), models: ['claude-sonnet-5-5'] },
        openPool('gemini', new Date(nowMs + 48 * 3_600_000).toISOString(), 0.8, 48),
      ],
    });
    assert.equal(upcoming.state, 'armed');
    assert.match(upcoming.headline, /Routine ready/);
    assert.doesNotMatch(upcoming.headline, /Swarm ready/);

    const underFloor = computeDispatchForecast({
      ...base,
      quotas: [
        { ...unopenedPool('claude'), models: ['claude-sonnet-5-5'] },
        openPool('gemini', new Date(nowMs + 48 * 3_600_000).toISOString(), 0.05, 48),
      ],
    });
    assert.equal(underFloor.state, 'armed');
    assert.match(underFloor.headline, /Routine ready/);
    assert.doesNotMatch(underFloor.headline, /below 10% dispatch floor/);
  });

  it('explains unopened and seeded mid-week on_reset cycles as waiting, not burned', async () => {
    const { dir, cleanup } = makeTempDir('onreset_copy_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const unopenedRoutine = coordinator.queue.createRoutineTask({
        title: 'Unopened copy',
        prompt: 'Run once',
        repositoryId: 'agylity',
        cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
        triggerMode: 'on_reset',
      });
      const spawned = await coordinator.triggerEligibleRoutines([unopenedPool('claude')]);
      assert.equal(spawned.length, 1);
      await coordinator.reportTaskStatus(spawned[0]!.id, { status: 'completed' });

      const unopenedEligibility = coordinator.computeRoutineEligibility(
        coordinator.queue.getRoutineTask(unopenedRoutine.id)!,
        [unopenedPool('claude')]
      );
      assert.equal(unopenedEligibility.state, 'cycle_complete');
      assert.equal(
        unopenedEligibility.detail,
        'Waiting for Claude and GPT models reset window to appear after opening run.'
      );

      const resetTime = new Date(Date.now() + 4 * 24 * 3_600_000).toISOString();
      await coordinator.triggerEligibleAutonomousTasks([openPool('claude', resetTime)]);
      const seededRoutine = coordinator.seedOnResetRoutineCycles(
        coordinator.queue.createRoutineTask({
          title: 'Seeded copy',
          prompt: 'Wait for reset',
          repositoryId: 'agylity',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
          triggerMode: 'on_reset',
        })
      );
      assert.equal(seededRoutine.lastTriggeredCycles.claude, resetTime);
      const seededEligibility = coordinator.computeRoutineEligibility(seededRoutine, [
        openPool('claude', resetTime),
      ]);
      assert.equal(seededEligibility.state, 'cycle_complete');
      assert.equal(
        seededEligibility.detail,
        `Waiting for the next weekly reset on Claude and GPT models (current cycle ends ${resetTime}).`
      );
    } finally {
      db.close();
      cleanup();
    }
  });

  it('shows an unopened pool with an armed on_reset routine as ready in the forecast', () => {
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const forecast = computeDispatchForecast({
      nowMs,
      coordinatorEnabled: true,
      routinesEnabled: true,
      authRequired: false,
      quotas: [
        {
          ...unopenedPool('claude'),
          models: ['claude-sonnet-5-5'],
        },
      ],
      defaultModel: 'claude-sonnet-5-5',
      minDispatchHeadroomPercent: 10,
      quotaBurnMaxHours: 12,
      allowOverage: false,
      poolGroupPolicies: {
        gemini: { alertsEnabled: true, dispatchEnabled: true },
        claude: { alertsEnabled: true, dispatchEnabled: true },
      },
      autonomy: { quenched: false, remainingMs: 0 },
      runnersOnline: 1,
      activeRuns: [],
      catalog: CANONICAL_AGY_MODELS,
      backlog: {
        pendingItems: [],
        activeRepositoryIds: [],
        activeCount: 0,
        concurrency: 'single',
        minHeadroomPercent: 10,
      },
      routines: [
        {
          enabled: true,
          eligibility: { state: 'ready', label: 'Ready', detail: 'Dispatches on Claude' },
        },
      ],
    });
    assert.equal(forecast.state, 'armed');
    assert.notEqual(forecast.headline, 'Holding · No dispatchable pool');
    assert.match(forecast.headline, /Routine ready/);
  });
});

describe('Routine trigger mode HTTP contract and seeding', () => {
  it('defaults to pre_reset, validates triggerMode, and seeds on_reset creation and mode switches', async () => {
    const { dir, cleanup } = makeTempDir('routine_mode_http_');
    const { db, configStore, coordinator } = makeCoordinator(dir, {
      defaultDispatchModel: 'claude-sonnet-5-5',
    });
    const resetTime = new Date(Date.now() + 4 * 24 * 3_600_000).toISOString();
    await coordinator.triggerEligibleAutonomousTasks([openPool('claude', resetTime)]);
    const { server, port } = await startWebServer({
      configStore,
      coordinator,
      host: '127.0.0.1',
      port: 0,
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      const baseRoutine = {
        title: 'Mode routine',
        prompt: 'Do the routine',
        repositoryId: 'agylity',
        cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
      };

      const invalid = await ky.post(`${base}/api/routines`, {
        json: { ...baseRoutine, triggerMode: 'whenever' },
        throwHttpErrors: false,
      });
      assert.equal(invalid.status, 400);

      const defaulted = await ky
        .post(`${base}/api/routines`, { json: baseRoutine })
        .json<{ id: string; triggerMode: string }>();
      assert.equal(defaulted.triggerMode, 'pre_reset');

      const onReset = await ky
        .post(`${base}/api/routines`, {
          json: { ...baseRoutine, title: 'On reset routine', triggerMode: 'on_reset' },
        })
        .json<{ id: string; triggerMode: string; lastTriggeredCycles: Record<string, string> }>();
      assert.equal(onReset.triggerMode, 'on_reset');
      assert.equal(onReset.lastTriggeredCycles.claude, resetTime);

      const patched = await ky
        .patch(`${base}/api/routines/${encodeURIComponent(defaulted.id)}`, {
          json: { triggerMode: 'on_reset' },
        })
        .json<{ triggerMode: string; lastTriggeredCycles: Record<string, string> }>();
      assert.equal(patched.triggerMode, 'on_reset');
      assert.equal(patched.lastTriggeredCycles.claude, resetTime);

      const back = await ky
        .patch(`${base}/api/routines/${encodeURIComponent(defaulted.id)}`, {
          json: { triggerMode: 'pre_reset' },
        })
        .json<{ triggerMode: string; lastTriggeredCycles: Record<string, string> }>();
      assert.equal(back.triggerMode, 'pre_reset');
      assert.deepEqual(back.lastTriggeredCycles, {});
    } finally {
      await closeWebServer(server);
      db.close();
      cleanup();
    }
  });

  it('preserves existing on_reset stamps and seeds a newly added active pool on cascade patch', async () => {
    const { dir, cleanup } = makeTempDir('routine_cascade_seed_');
    const { db, configStore, coordinator } = makeCoordinator(dir);
    const geminiReset = new Date(Date.now() + 5 * 24 * 3_600_000).toISOString();
    await coordinator.triggerEligibleAutonomousTasks([
      unopenedPool('claude'),
      openPool('gemini', geminiReset),
    ]);
    const { server, port } = await startWebServer({
      configStore,
      coordinator,
      host: '127.0.0.1',
      port: 0,
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      const created = await ky
        .post(`${base}/api/routines`, {
          json: {
            title: 'Cascade seed',
            prompt: 'Run once per cycle',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
            triggerMode: 'on_reset',
          },
        })
        .json<{ id: string; lastTriggeredCycles: Record<string, string> }>();
      assert.equal(created.lastTriggeredCycles.claude, undefined);

      const spawned = await coordinator.triggerEligibleRoutines([
        unopenedPool('claude'),
        openPool('gemini', geminiReset),
      ]);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0]!.poolGroup, 'claude');
      assert.equal(
        coordinator.queue.getRoutineTask(created.id)!.lastTriggeredCycles.claude,
        'unopened'
      );

      const patched = await ky
        .patch(`${base}/api/routines/${encodeURIComponent(created.id)}`, {
          json: {
            cascade: [
              { model: 'claude-sonnet-5-5', effort: 'medium' },
              { model: 'gemini-4-hydrogen', effort: 'medium' },
            ],
          },
        })
        .json<{ lastTriggeredCycles: Record<string, string>; lastTriggeredResetTime: string }>();
      assert.equal(patched.lastTriggeredCycles.claude, 'unopened');
      assert.equal(patched.lastTriggeredCycles.gemini, geminiReset);
      assert.equal(patched.lastTriggeredResetTime, 'unopened');

      await coordinator.reportTaskStatus(spawned[0]!.id, { status: 'completed' });
      await ky.patch(`${base}/api/routines/${encodeURIComponent(created.id)}`, {
        json: { cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }] },
      });
      const eligibility = coordinator.computeRoutineEligibility(
        coordinator.queue.getRoutineTask(created.id)!,
        [unopenedPool('claude'), openPool('gemini', geminiReset)]
      );
      assert.equal(eligibility.state, 'cycle_complete');
      assert.equal(
        eligibility.detail,
        `Waiting for the next weekly reset on Gemini Models (current cycle ends ${geminiReset}).`
      );
    } finally {
      await closeWebServer(server);
      db.close();
      cleanup();
    }
  });

  it('leaves a newly added unopened pool unstamped when patching an on_reset cascade', async () => {
    const { dir, cleanup } = makeTempDir('routine_cascade_unopened_');
    const { db, configStore, coordinator } = makeCoordinator(dir);
    const claudeReset = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString();
    await coordinator.triggerEligibleAutonomousTasks([
      openPool('claude', claudeReset),
      unopenedPool('gemini'),
    ]);
    const { server, port } = await startWebServer({
      configStore,
      coordinator,
      host: '127.0.0.1',
      port: 0,
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      const created = await ky
        .post(`${base}/api/routines`, {
          json: {
            title: 'Cascade unopened',
            prompt: 'Run once per cycle',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
            triggerMode: 'on_reset',
          },
        })
        .json<{ id: string; lastTriggeredCycles: Record<string, string> }>();
      assert.equal(created.lastTriggeredCycles.claude, claudeReset);

      const patched = await ky
        .patch(`${base}/api/routines/${encodeURIComponent(created.id)}`, {
          json: {
            cascade: [
              { model: 'claude-sonnet-5-5', effort: 'medium' },
              { model: 'gemini-4-hydrogen', effort: 'medium' },
            ],
          },
        })
        .json<{ lastTriggeredCycles: Record<string, string> }>();
      assert.equal(patched.lastTriggeredCycles.claude, claudeReset);
      assert.equal(patched.lastTriggeredCycles.gemini, undefined);
    } finally {
      await closeWebServer(server);
      db.close();
      cleanup();
    }
  });
});
