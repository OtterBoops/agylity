import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ky from 'ky';
import { ConfigStore } from '../../src/config/store.js';
import { type AppConfig } from '../../src/config/types.js';
import { AppDatabase } from '../../src/storage/db.js';
import type { QuotaSnapshot } from '../../src/sentry/models.js';
import {
  Coordinator,
  TaskExecutor,
  evaluateModelDispatchEligibility,
} from '../../src/coordinator/index.js';
import { startWebServer, closeWebServer } from '../../src/web/server.js';
import { makeTempDir } from '../e2e/harness/index.js';
import {
  settleBacklogOrigin,
  type BacklogOriginStore,
} from '../../src/coordinator/backlogOrigin.js';
import type { BacklogStatus, BacklogTaskRecord } from '../../src/shared/contracts.js';

const poolAt = (
  poolGroup: 'gemini' | 'gemini' | 'claude',
  fraction: number,
  hoursUntilReset: number
): QuotaSnapshot =>
  ({
    poolId: poolGroup,
    poolGroup,
    displayName: poolGroup,
    remainingFraction: fraction,
    resetTime: new Date(Date.now() + hoursUntilReset * 3600_000).toISOString(),
    hoursUntilReset,
  }) as QuotaSnapshot;

const pool = (poolGroup: 'gemini' | 'gemini' | 'claude', fraction: number): QuotaSnapshot =>
  poolAt(poolGroup, fraction, 5);

const bareGitArgs = (args: readonly string[]): string[] => {
  let index = 0;
  while (args[index] === '-c' && index + 1 < args.length) index += 2;
  return args.slice(index);
};

const makeCoordinator = (dir: string, overrides: Partial<AppConfig> = {}) => {
  const db = new AppDatabase(path.join(dir, 'test.db'));
  const configStore = new ConfigStore(db, {
    coordinatorEnabled: true,
    repositories: [{ id: 'agylity', name: 'agylity', path: dir, defaultBranch: 'main' }],
    poolGroupPolicies: {
      claude: { alertsEnabled: true, dispatchEnabled: true },
      gemini: { alertsEnabled: true, dispatchEnabled: true },
    },
    ...overrides,
  });
  const coordinator = new Coordinator({ configStore });
  return { db, configStore, coordinator };
};

const dispatchBacklogTask = (coordinator: Coordinator, dir: string) => {
  const backlog = coordinator.queue.createBacklogTask({
    title: 'Backlog item',
    prompt: 'Do the thing',
    repositoryId: 'agylity',
    cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
  });
  // Spawned through the real path so the run records that its spawn spent the attempt.
  const task = coordinator.queue.spawnBacklogTask(
    {
      repositoryId: 'agylity',
      repositoryName: 'agylity',
      repositoryPath: dir,
      prompt: 'Do the thing',
      cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      tier: 'backlog',
      originId: backlog.id,
    },
    { id: backlog.id, attemptCount: 1 }
  );
  return { backlog, task };
};

describe('Tier lifecycle: backlog origins are never stranded', () => {
  it('settles a paused origin whose run died without a status report', () => {
    const { dir, cleanup } = makeTempDir('tier_paused_died_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const { backlog, task } = dispatchBacklogTask(coordinator, dir);
      coordinator.queue.claimNext({ runnerId: 'r1', runnerName: 'r1' });
      coordinator.queue.updateBacklogTask(backlog.id, { status: 'paused' });
      coordinator.queue.updateTaskStatus(task.id, {
        status: 'failed',
        error: 'Runner lease expired',
      });

      coordinator.reconcileBacklogOrigins();

      const settled = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(settled?.status, 'paused');
      assert.equal(settled?.swarmTaskId, undefined);
      assert.match(String(settled?.lastError), /Runner lease expired/);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('settles the backlog origin whose runner lease was reaped', () => {
    const { dir, cleanup } = makeTempDir('tier_reap_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const { backlog, task } = dispatchBacklogTask(coordinator, dir);
      coordinator.queue.claimNext({
        runnerId: 'r1',
        runnerName: 'r1',
        labels: [],
        repositories: [],
      });
      const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      db.getRawDb()
        .prepare('UPDATE swarm_tasks SET claimed_at = ?, heartbeat_at = ? WHERE id = ?')
        .run(stale, stale, task.id);

      coordinator.reapStaleClaims();

      assert.equal(coordinator.queue.getTask(task.id)?.status, 'failed');
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'pending');
      assert.equal(coordinator.queue.getNextEligibleBacklogTask()?.id, backlog.id);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('settles the backlog origin when the task is cancelled through the coordinator', async () => {
    const { dir, cleanup } = makeTempDir('tier_cancel_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const { backlog, task } = dispatchBacklogTask(coordinator, dir);
      const cancelled = await coordinator.cancelTask(task.id);
      assert.equal(cancelled?.applied, true);
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'pending');

      const again = await coordinator.cancelTask(task.id);
      assert.equal(again?.applied, false);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('fails the origin once the retry budget is spent', () => {
    const { dir, cleanup } = makeTempDir('tier_exhaust_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const { backlog, task } = dispatchBacklogTask(coordinator, dir);
      coordinator.queue.claimNext({
        runnerId: 'r1',
        runnerName: 'r1',
        labels: [],
        repositories: [],
      });
      coordinator.queue.updateBacklogTask(backlog.id, { attemptCount: 2 });
      coordinator.queue.updateTaskStatus(task.id, { status: 'failed', error: 'agy exploded' });
      coordinator.reconcileBacklogOrigins();
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'failed');
    } finally {
      db.close();
      cleanup();
    }
  });
});

describe('Tier lifecycle: untyped patches and unknown models', () => {
  it('refuses to persist a malformed patch value', () => {
    const { dir, cleanup } = makeTempDir('tier_patch_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const created = coordinator.queue.createBacklogTask({
        title: 'B',
        prompt: 'P',
        repositoryId: 'agylity',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      const updated = coordinator.queue.updateBacklogTask(created.id, {
        cascade: 'gemini-4-hydrogen' as any,
        attemptCount: 'nope' as any,
      });
      assert.deepEqual(updated?.cascade, [{ model: 'gemini-4-hydrogen', effort: 'medium' }]);
      assert.equal(updated?.attemptCount, 0);
      assert.equal(updated?.githubIssueNumber, undefined);

      const clamped = coordinator.queue.updateBacklogTask(created.id, {
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'ultra' as any }],
      });
      assert.deepEqual(clamped?.cascade, [{ model: 'gemini-4-hydrogen', effort: 'medium' }]);

      const withIssue = coordinator.queue.updateBacklogTask(created.id, { githubIssueNumber: 42 });
      assert.equal(withIssue?.githubIssueNumber, 42);

      const clearedIssue = coordinator.queue.updateBacklogTask(created.id, {
        githubIssueNumber: null,
      });
      assert.equal(clearedIssue?.githubIssueNumber, undefined);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('locks dispatch for a model that maps to no pool', () => {
    const result = evaluateModelDispatchEligibility({
      requestedModel: 'quantum-9-turbo',
      pools: [pool('gemini', 0.9)],
      minDispatchHeadroomPercent: 10,
    });
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'TELEMETRY_UNAVAILABLE');
    assert.equal(result.poolGroup, null);
  });

  it('burns a routine cycle per pool group, so another group cannot re-arm it', async () => {
    const { dir, cleanup } = makeTempDir('tier_routine_cycles_');
    const { db, coordinator } = makeCoordinator(dir);

    try {
      const routine = coordinator.queue.createRoutineTask({
        title: 'Nightly sweep',
        prompt: 'Sweep the repo',
        repositoryId: 'agylity',
        cascade: [
          { model: 'gemini-4-hydrogen', effort: 'medium' },
          { model: 'claude-sonnet-5-5', effort: 'high' },
        ],
        triggerBeforeResetHours: 12,
        minHeadroomPercent: 10,
      });

      const flash = pool('gemini', 0.8);
      const claude = pool('claude', 0.8);
      const farOut = new Date(Date.now() + 48 * 3600_000).toISOString();
      const inWindow = new Date(Date.now() + 5 * 3600_000).toISOString();

      flash.resetTime = inWindow;
      claude.resetTime = farOut;
      claude.hoursUntilReset = 48;

      const first = await coordinator.triggerEligibleRoutines([flash, claude]);
      assert.equal(first.length, 1);
      assert.match(first[0]?.model ?? '', /hydrogen/);

      coordinator.queue.updateTaskStatus(first[0]!.id, {
        status: 'failed',
        durationMs: 10,
        error: 'boom',
      });

      flash.resetTime = farOut;
      flash.hoursUntilReset = 48;
      claude.resetTime = inWindow;
      claude.hoursUntilReset = 5;
      const second = await coordinator.triggerEligibleRoutines([flash, claude]);
      assert.equal(second.length, 1);
      assert.match(second[0]?.model ?? '', /claude/);

      const stamped = coordinator.queue.getRoutineTask(routine.id);
      assert.equal(stamped?.lastTriggeredCycles['gemini'], inWindow);
      assert.equal(stamped?.lastTriggeredCycles.claude, inWindow);

      coordinator.queue.updateTaskStatus(second[0]!.id, { status: 'completed', durationMs: 10 });
      flash.resetTime = inWindow;
      flash.hoursUntilReset = 5;
      claude.resetTime = farOut;
      claude.hoursUntilReset = 48;

      const third = await coordinator.triggerEligibleRoutines([flash, claude]);
      assert.equal(third.length, 0);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('spawns a routine inside its own 24h window even when the global 4h/30% pair refuses it', async () => {
    const { dir, cleanup } = makeTempDir('tier_routine_window_');
    const { db, coordinator } = makeCoordinator(dir, {
      quotaBurnMaxHours: 4,
      quotaBurnMinHeadroomPercent: 30,
      minDispatchHeadroomPercent: 10,
    });
    try {
      coordinator.queue.createRoutineTask({
        title: 'Wide-window sweep',
        prompt: 'Sweep the repo',
        repositoryId: 'agylity',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        triggerBeforeResetHours: 24,
        minHeadroomPercent: 10,
      });

      // 20h to reset at 20%: outside the global 4h window and below its 30% floor, so the old claim-time gate would have parked the task forever. The routine's own 24h/10% pair wins.
      const spawned = await coordinator.triggerEligibleAutonomousTasks([poolAt('gemini', 0.2, 20)]);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0]?.tier, 'routine');
      assert.equal(spawned[0]?.scheduleMode, 'immediate');

      const claimed = await coordinator.pollForTask({ runnerId: 'runner-1', timeoutMs: 0 });
      assert.equal(claimed?.id, spawned[0]?.id);
      assert.equal(claimed?.tier, 'routine');
      assert.equal(claimed?.scheduleMode, 'immediate');
    } finally {
      db.close();
      cleanup();
    }
  });

  it('inherits quotaBurnMinHeadroomPercent for routines without minHeadroomPercent and falls back to minDispatchHeadroomPercent when 0', async () => {
    const { dir, cleanup } = makeTempDir('tier_routine_inherit_floor_');
    const { db, configStore, coordinator } = makeCoordinator(dir, {
      quotaBurnMaxHours: 4,
      minDispatchHeadroomPercent: 5,
    });
    configStore.setOverride('quotaBurnMinHeadroomPercent', 30);
    try {
      coordinator.queue.createRoutineTask({
        title: 'Inherited floor sweep',
        prompt: 'Sweep with global floor',
        repositoryId: 'agylity',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });

      // 20% headroom is above minDispatchHeadroomPercent (5%) but below inherited quotaBurnMinHeadroomPercent (30%).
      const blockedByBurnFloor = await coordinator.triggerEligibleAutonomousTasks([
        poolAt('gemini', 0.2, 2),
      ]);
      assert.equal(blockedByBurnFloor.length, 0);

      // Setting quotaBurnMinHeadroomPercent to 0 falls back to minDispatchHeadroomPercent (5%), not 10%.
      configStore.setOverride('quotaBurnMinHeadroomPercent', 0);
      const spawnedAtSevenPercent = await coordinator.triggerEligibleAutonomousTasks([
        poolAt('gemini', 0.07, 2),
      ]);
      assert.equal(spawnedAtSevenPercent.length, 1);
      assert.equal(spawnedAtSevenPercent[0]?.tier, 'routine');
    } finally {
      db.close();
      cleanup();
    }
  });

  it("dispatches a cascade's first hop with that hop's own effort", async () => {
    const { dir, cleanup } = makeTempDir('tier_cascade_first_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([pool('gemini', 0.8), pool('claude', 0.8)]);
      const res = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'first hop wins',
        cascade: [
          { model: 'gemini-4-hydrogen', effort: 'low' },
          { model: 'claude-sonnet-5-5', effort: 'xhigh' },
        ],
      });

      assert.equal(res.success, true);
      assert.equal(res.model, 'gemini-4-hydrogen');
      assert.equal(res.poolGroup, 'gemini');

      const queued = coordinator.queue.getTask(res.taskId!);
      assert.equal(queued?.model, 'gemini-4-hydrogen');
      assert.equal(queued?.effort, 'low');
      assert.deepEqual(
        queued?.cascade.map((hop) => hop.model),
        ['gemini-4-hydrogen', 'claude-sonnet-5-5']
      );
    } finally {
      db.close();
      cleanup();
    }
  });

  it("picks the second hop and carries ITS effort when the first hop's pool is under the floor", async () => {
    const { dir, cleanup } = makeTempDir('tier_cascade_blocked_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([pool('claude', 0.05), pool('gemini', 0.8)]);
      const res = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'second hop wins',
        cascade: [
          { model: 'claude-sonnet-5-5', effort: 'low' },
          { model: 'gemini-4-hydrogen', effort: 'xhigh' },
        ],
      });

      assert.equal(res.success, true);
      assert.equal(res.model, 'gemini-4-hydrogen');

      const queued = coordinator.queue.getTask(res.taskId!);
      assert.equal(queued?.model, 'gemini-4-hydrogen');
      assert.equal(queued?.effort, 'xhigh');
      assert.ok(
        queued?.cascade.some((hop) => hop.model === 'gemini-4-hydrogen' && hop.effort === 'xhigh'),
        'the chosen hop must keep its own effort inside the stored chain'
      );
      assert.notEqual(queued?.effort, 'low');
      assert.deepEqual(queued?.cascade[0], { model: 'gemini-4-hydrogen', effort: 'xhigh' });
    } finally {
      db.close();
      cleanup();
    }
  });

  it('skips a hop whose pool has dispatch disabled instead of borrowing its effort', async () => {
    const { dir, cleanup } = makeTempDir('tier_cascade_disabled_');
    const db = new AppDatabase(path.join(dir, 'test.db'));
    const configStore = new ConfigStore(db, {
      coordinatorEnabled: true,
      repositories: [{ id: 'agylity', name: 'agylity', path: dir, defaultBranch: 'main' }],
      poolGroupPolicies: {
        claude: { alertsEnabled: true, dispatchEnabled: false },
        gemini: { alertsEnabled: true, dispatchEnabled: true },
      },
    });
    const coordinator = new Coordinator({ configStore });
    try {
      coordinator.onQuotaUpdated([pool('claude', 0.9), pool('gemini', 0.9)]);
      const res = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'disabled pool wins nothing',
        cascade: [
          { model: 'claude-sonnet-5-5', effort: 'low' },
          { model: 'gemini-4-hydrogen', effort: 'xhigh' },
        ],
      });

      assert.equal(res.success, true);
      assert.equal(res.model, 'gemini-4-hydrogen');
      const queued = coordinator.queue.getTask(res.taskId!);
      assert.equal(queued?.effort, 'xhigh');
    } finally {
      db.close();
      cleanup();
    }
  });

  it('persists the manual-dispatch quench across a restart', () => {
    const { dir, cleanup } = makeTempDir('tier_quench_');
    const { db, configStore, coordinator } = makeCoordinator(dir);
    try {
      const stamp = Date.now() - 60_000;
      coordinator.setLastManualDispatchAt(stamp);
      const restarted = new Coordinator({ configStore });
      assert.equal(restarted.getLastManualDispatchAt(), stamp);
    } finally {
      db.close();
      cleanup();
    }
  });
});

describe('Tier lifecycle: HTTP contracts', () => {
  it('answers 400 for a blocked backlog dispatch and 409 for a refused cancel', async () => {
    const { dir, cleanup } = makeTempDir('tier_http_');
    const { db, configStore, coordinator } = makeCoordinator(dir);
    const { server, port } = await startWebServer({
      configStore,
      coordinator,
      host: '127.0.0.1',
      port: 0,
    });
    try {
      const created = await ky
        .post(`http://127.0.0.1:${port}/api/backlog`, {
          json: { title: 'B', prompt: 'P', repositoryId: 'agylity' },
          throwHttpErrors: false,
        })
        .json<{ id: string }>();

      const blocked = await ky.post(
        `http://127.0.0.1:${port}/api/backlog/${encodeURIComponent(created.id)}/dispatch`,
        { throwHttpErrors: false }
      );
      assert.equal(blocked.status, 400);
      const body = await blocked.json<{ success: boolean; code?: string }>();
      assert.equal(body.success, false);
      assert.equal(body.code, 'TELEMETRY_UNAVAILABLE');

      const finished = coordinator.queue.enqueue({
        repositoryId: 'agylity',
        repositoryName: 'agylity',
        repositoryPath: dir,
        prompt: 'already done',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      coordinator.queue.updateTaskStatus(finished.id, { status: 'completed' });

      const refused = await ky.post(
        `http://127.0.0.1:${port}/api/tasks/${encodeURIComponent(finished.id)}/cancel`,
        { throwHttpErrors: false }
      );
      assert.equal(refused.status, 409);
    } finally {
      await closeWebServer(server);
      db.close();
      cleanup();
    }
  });

  it('queues a manual pre_reset dispatch outside the window and claims it once the window opens', async () => {
    const { dir, cleanup } = makeTempDir('tier_pre_reset_http_');
    const { db, configStore, coordinator } = makeCoordinator(dir, {
      quotaBurnMaxHours: 4,
      quotaBurnMinHeadroomPercent: 30,
      minDispatchHeadroomPercent: 10,
    });
    const { server, port } = await startWebServer({
      configStore,
      coordinator,
      host: '127.0.0.1',
      port: 0,
    });
    try {
      // 40h to reset at 90%: far outside the burn window, so the POST must park the task.
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);

      const res = await ky.post(`http://127.0.0.1:${port}/api/dispatch`, {
        json: {
          repositoryId: 'agylity',
          prompt: 'Burn the rest of the weekly quota',
          scheduleMode: 'pre_reset',
        },
      });
      assert.equal(res.status, 200);
      const body = await res.json<{
        success: boolean;
        status?: string;
        code?: string;
        taskId?: string;
      }>();
      assert.equal(body.success, true);
      assert.equal(body.status, 'queued');
      assert.equal(body.code, 'QUOTA_BURN_QUEUED');

      // Outside the window a runner must get nothing, so the queued burn cannot spend early.
      const early = await coordinator.pollForTask({ runnerId: 'runner-1', timeoutMs: 0 });
      assert.equal(early, null);

      // 2h to reset at 65%: inside the 4h window and above the 30% burn floor.
      coordinator.onQuotaUpdated([poolAt('gemini', 0.65, 2)]);

      const claimed = await coordinator.pollForTask({ runnerId: 'runner-1', timeoutMs: 0 });
      assert.equal(claimed?.id, body.taskId);
      assert.equal(claimed?.scheduleMode, 'pre_reset');
      assert.equal(claimed?.tier, 'immediate');
    } finally {
      await closeWebServer(server);
      db.close();
      cleanup();
    }
  });
});

describe('Runner: a mounted working copy is never destroyed', () => {
  it('stashes uncommitted work instead of cleaning and hard-resetting', async () => {
    const { dir, cleanup } = makeTempDir('runner_stash_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const task = coordinator.queue.enqueue({
        repositoryName: 'agylity',
        repositoryPath: dir,
        prompt: 'Stash test',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });

      const calls: string[][] = [];
      let currentBranch = 'main';
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        prPolicy: 'all',
        execFileFn: async (file, args) => {
          const gitArgs = file === 'git' ? bareGitArgs(args) : args;
          calls.push([file, ...gitArgs]);
          if (file === 'git' && gitArgs[0] === 'status') {
            return { stdout: ' M src/index.ts\n?? scratch.txt\n', stderr: '' };
          }
          if (file === 'git' && gitArgs[0] === 'rev-parse' && gitArgs[1] === '--verify') {
            return { stdout: 'base-sha\n', stderr: '' };
          }
          if (file === 'git' && gitArgs[0] === 'rev-parse' && gitArgs[1] === '--abbrev-ref') {
            return { stdout: `${currentBranch}\n`, stderr: '' };
          }
          if (file === 'git' && gitArgs[0] === 'checkout' && gitArgs[1] === '-B') {
            currentBranch = gitArgs[2] ?? currentBranch;
            return { stdout: '', stderr: '' };
          }
          if (file === 'git' && gitArgs[0] === 'checkout') {
            currentBranch = gitArgs[1] ?? currentBranch;
            return { stdout: '', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      });

      const res = await executor.execute(task);
      const gitCalls = calls.filter((c) => c[0] === 'git').map((c) => c.slice(1));
      assert.equal(
        gitCalls.some((args) => args[0] === 'stash' && args.includes('--include-untracked')),
        true
      );
      assert.equal(
        gitCalls.some((args) => args[0] === 'clean' || args[0] === 'reset'),
        false
      );
      assert.equal(res.success, true);
    } finally {
      db.close();
      cleanup();
    }
  });
});

describe('Tier lifecycle: origin runs stack, execution serialized', () => {
  it('hands the attempt back when an unclaimed queued run is cancelled', async () => {
    const { dir, cleanup } = makeTempDir('tier_cancel_unclaimed_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const { backlog, task } = dispatchBacklogTask(coordinator, dir);
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.attemptCount, 1);

      await coordinator.cancelTask(task.id);

      const row = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(row?.status, 'pending');
      assert.equal(row?.attemptCount, 0);
      assert.equal(row?.swarmTaskId, undefined);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('settles a run that ends while its origin is paused without re-arming it', async () => {
    const { dir, cleanup } = makeTempDir('tier_paused_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      const { backlog, task } = dispatchBacklogTask(coordinator, dir);
      coordinator.queue.claimNext({
        runnerId: 'r1',
        runnerName: 'r1',
        labels: [],
        repositories: [],
      });
      coordinator.queue.updateBacklogTask(backlog.id, { status: 'paused' });

      await coordinator.reportTaskStatus(task.id, { status: 'failed', error: 'agy exploded' });

      const row = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(row?.status, 'paused');
      assert.equal(row?.lastError, 'agy exploded');
      assert.equal(row?.swarmTaskId, undefined);
      assert.equal(coordinator.queue.getNextEligibleBacklogTask(), undefined);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('spends the attempt on retry and stacks a second retry behind the live one', async () => {
    const { dir, cleanup } = makeTempDir('tier_retry_attempt_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const { backlog, task } = dispatchBacklogTask(coordinator, dir);
      coordinator.queue.claimNext({
        runnerId: 'r1',
        runnerName: 'r1',
        labels: [],
        repositories: [],
      });
      await coordinator.reportTaskStatus(task.id, { status: 'failed', error: 'boom' });
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'pending');
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.attemptCount, 1);

      const retry = await coordinator.retryTask(coordinator.queue.getTask(task.id)!);
      assert.equal(retry.success, true);

      const row = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(row?.status, 'dispatched');
      assert.equal(row?.attemptCount, 2);
      assert.equal(row?.swarmTaskId, retry.taskId);

      const again = await coordinator.retryTask(coordinator.queue.getTask(task.id)!);
      assert.equal(again.success, true);
      assert.notEqual(again.taskId, retry.taskId);
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.attemptCount, 2);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('runs stacked origin runs one at a time and settles the origin once', async () => {
    const { dir, cleanup } = makeTempDir('tier_stacked_runs_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const { backlog, task } = dispatchBacklogTask(coordinator, dir);

      const stacked = coordinator.queue.enqueue({
        repositoryId: 'agylity',
        repositoryName: 'agylity',
        repositoryPath: dir,
        prompt: 'Do the thing',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        tier: 'backlog',
        originId: backlog.id,
      });
      coordinator.queue.updateBacklogTask(backlog.id, { swarmTaskId: stacked.id });

      const first = coordinator.queue.claimNext({
        runnerId: 'r1',
        runnerName: 'r1',
        labels: [],
        repositories: [],
      });
      assert.equal(first?.id, task.id);
      const second = coordinator.queue.claimNext({
        runnerId: 'r2',
        runnerName: 'r2',
        labels: [],
        repositories: [],
      });
      assert.equal(second, null);

      await coordinator.reportTaskStatus(task.id, { status: 'completed' });
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'dispatched');

      coordinator.queue.claimNext({
        runnerId: 'r2',
        runnerName: 'r2',
        labels: [],
        repositories: [],
      });
      await coordinator.reportTaskStatus(stacked.id, { status: 'completed' });
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'completed');
    } finally {
      db.close();
      cleanup();
    }
  });

  it('stacks a manual dispatch behind the live run and stamps an expiry', async () => {
    const { dir, cleanup } = makeTempDir('tier_manual_dispatch_');
    const { db, configStore, coordinator } = makeCoordinator(dir);
    const { server, port } = await startWebServer({
      configStore,
      coordinator,
      host: '127.0.0.1',
      port: 0,
    });
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const base = `http://127.0.0.1:${port}`;
      const created = await ky
        .post(`${base}/api/backlog`, {
          json: { title: 'Manual', prompt: 'Do it', repositoryId: 'agylity' },
          throwHttpErrors: false,
        })
        .json<{ id: string }>();

      const first = await ky.post(
        `${base}/api/backlog/${encodeURIComponent(created.id)}/dispatch`,
        {
          throwHttpErrors: false,
        }
      );
      assert.equal(first.status, 200);
      const firstBody = await first.json<{ taskId: string }>();
      assert.equal(coordinator.queue.getBacklogTask(created.id)?.attemptCount, 1);
      assert.ok(coordinator.queue.getTask(firstBody.taskId)?.expiresAt);

      const second = await ky.post(
        `${base}/api/backlog/${encodeURIComponent(created.id)}/dispatch`,
        { throwHttpErrors: false }
      );
      assert.equal(second.status, 200);
      const secondBody = await second.json<{ taskId: string }>();
      assert.notEqual(secondBody.taskId, firstBody.taskId);
      assert.equal(coordinator.queue.listActiveBacklogTasks().length, 2);
      assert.equal(coordinator.queue.getBacklogTask(created.id)?.attemptCount, 1);
      assert.equal(coordinator.queue.getBacklogTask(created.id)?.swarmTaskId, secondBody.taskId);
    } finally {
      await closeWebServer(server);
      db.close();
      cleanup();
    }
  });

  it('carries the origin issue number onto the run and drops the backlog label once a PR opens', async () => {
    const { dir, cleanup } = makeTempDir('tier_issue_label_');
    const { db, configStore } = makeCoordinator(dir);
    const removed: Array<{ repoSlug: string; issueNumber: number; label: string }> = [];
    const coordinator = new Coordinator({
      configStore,
      issueLabelRemover: async (params) => {
        removed.push({
          repoSlug: params.repoSlug,
          issueNumber: params.issueNumber,
          label: params.label,
        });
        return 'cli';
      },
    });
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const backlog = coordinator.queue.createBacklogTask({
        title: 'Linked item',
        prompt: 'Do the thing',
        repositoryId: 'agylity',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      coordinator.queue.updateBacklogTask(backlog.id, {
        githubIssueNumber: 25,
        githubIssueUrl: 'https://github.com/OtterBoops/agylity/issues/25',
      });

      const dispatched = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'Do the thing',
        tier: 'backlog',
        originId: backlog.id,
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      assert.equal(dispatched.success, true);
      assert.equal(coordinator.queue.getTask(dispatched.taskId!)?.originIssueNumber, 25);

      await coordinator.reportTaskStatus(dispatched.taskId!, {
        status: 'completed',
        prUrl: 'https://github.com/OtterBoops/agylity/pull/9',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      assert.deepEqual(removed, [
        { repoSlug: 'OtterBoops/agylity', issueNumber: 25, label: 'backlog' },
      ]);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('refuses to dispatch an item that no longer owes a run', async () => {
    const { dir, cleanup } = makeTempDir('tier_dispatch_settled_');
    const { db, configStore, coordinator } = makeCoordinator(dir);
    const { server, port } = await startWebServer({
      configStore,
      coordinator,
      host: '127.0.0.1',
      port: 0,
    });
    try {
      const created = await ky
        .post(`http://127.0.0.1:${port}/api/backlog`, {
          json: { title: 'Done', prompt: 'Already done', repositoryId: 'agylity' },
          throwHttpErrors: false,
        })
        .json<{ id: string }>();
      coordinator.queue.updateBacklogTask(created.id, { status: 'completed' });

      const res = await ky.post(
        `http://127.0.0.1:${port}/api/backlog/${encodeURIComponent(created.id)}/dispatch`,
        { throwHttpErrors: false }
      );
      assert.equal(res.status, 409);
      const body = await res.json<{ code?: string }>();
      assert.equal(body.code, 'ORIGIN_NOT_DISPATCHABLE');
      assert.equal(coordinator.queue.listActiveBacklogTasks().length, 0);
      assert.equal(
        coordinator.queue.getBacklogTask(created.id)?.lastError,
        undefined,
        'a refused dispatch must not mutate a terminal backlog row'
      );
    } finally {
      await closeWebServer(server);
      db.close();
      cleanup();
    }
  });

  it('closes the origin as completed when a later stacked run fails after an earlier stacked run delivered', async () => {
    const { dir, cleanup } = makeTempDir('tier_stacked_delivered_fail_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const { backlog, task: first } = dispatchBacklogTask(coordinator, dir);

      const second = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'Stacked behind the live run',
        tier: 'backlog',
        originId: backlog.id,
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      assert.equal(second.success, true);
      const origin = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(origin?.attemptCount, 1);
      assert.equal(origin?.swarmTaskId, second.taskId);

      await coordinator.reportTaskStatus(first.id, {
        status: 'completed',
        prUrl: 'https://github.com/OtterBoops/agylity/pull/1',
      });
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'dispatched');

      await coordinator.reportTaskStatus(second.taskId!, { status: 'failed', error: 'boom' });
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'completed');
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.swarmTaskId, undefined);
      assert.equal(coordinator.queue.getNextEligibleBacklogTask(), undefined);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('closes the origin as completed when a later stacked run expires after an earlier stacked run delivered', async () => {
    const { dir, cleanup } = makeTempDir('tier_stacked_delivered_expire_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const { backlog, task: first } = dispatchBacklogTask(coordinator, dir);

      const second = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'Stacked behind the live run',
        tier: 'backlog',
        originId: backlog.id,
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      assert.equal(second.success, true);

      await coordinator.reportTaskStatus(first.id, {
        status: 'completed',
        prUrl: 'https://github.com/OtterBoops/agylity/pull/1',
      });
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'dispatched');

      const pastIso = new Date(Date.now() - 60_000).toISOString();
      db.getRawDb()
        .prepare('UPDATE swarm_tasks SET expires_at = ? WHERE id = ?')
        .run(pastIso, second.taskId!);
      coordinator.reapStaleClaims();
      assert.equal(coordinator.queue.getTask(second.taskId!)?.status, 'aborted');

      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'completed');
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.swarmTaskId, undefined);
      assert.equal(coordinator.queue.getNextEligibleBacklogTask(), undefined);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('refunds a spent attempt when its run expires after a stacked run reclaimed the pointer', async () => {
    const { dir, cleanup } = makeTempDir('tier_refund_spent_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const { backlog, task: first } = dispatchBacklogTask(coordinator, dir);

      const second = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'Stacked behind the queued run',
        tier: 'backlog',
        originId: backlog.id,
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      assert.equal(second.success, true);

      await coordinator.reportTaskStatus(second.taskId!, { status: 'failed', error: 'boom' });
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'dispatched');
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.attemptCount, 1);

      const pastIso = new Date(Date.now() - 60_000).toISOString();
      db.getRawDb()
        .prepare('UPDATE swarm_tasks SET expires_at = ? WHERE id = ?')
        .run(pastIso, first.id);
      coordinator.reapStaleClaims();

      const origin = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(origin?.status, 'pending');
      assert.equal(origin?.attemptCount, 0);
      assert.equal(origin?.swarmTaskId, undefined);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('does not hand back an attempt a stacked run never spent', async () => {
    const { dir, cleanup } = makeTempDir('tier_stacked_no_refund_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const { backlog, task: first } = dispatchBacklogTask(coordinator, dir);
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.attemptCount, 1);

      const second = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'Stacked behind the live run',
        tier: 'backlog',
        originId: backlog.id,
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      assert.equal(second.success, true);
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.attemptCount, 1);

      await coordinator.reportTaskStatus(first.id, { status: 'failed', error: 'boom' });
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'dispatched');

      await coordinator.reportTaskStatus(second.taskId!, { status: 'aborted', error: 'stopped' });

      const origin = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(origin?.status, 'pending');
      assert.equal(origin?.attemptCount, 1);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('does not refund an attempt when a stacked run expires unclaimed', async () => {
    const { dir, cleanup } = makeTempDir('tier_no_refund_unspent_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const { backlog, task: first } = dispatchBacklogTask(coordinator, dir);

      coordinator.queue.claimNext({
        runnerId: 'r1',
        runnerName: 'r1',
        labels: [],
        repositories: [],
      });

      const second = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'Stacked behind the live run',
        tier: 'backlog',
        originId: backlog.id,
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      assert.equal(second.success, true);

      await coordinator.reportTaskStatus(first.id, { status: 'failed', error: 'boom' });
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'dispatched');
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.attemptCount, 1);

      const pastIso = new Date(Date.now() - 60_000).toISOString();
      db.getRawDb()
        .prepare('UPDATE swarm_tasks SET expires_at = ? WHERE id = ?')
        .run(pastIso, second.taskId!);
      coordinator.reapStaleClaims();

      const origin = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(origin?.status, 'pending');
      assert.equal(origin?.attemptCount, 1);
      assert.equal(origin?.swarmTaskId, undefined);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('transfers spawn_spent_attempt to a stacked sibling when T1 expires unclaimed', async () => {
    const { dir, cleanup } = makeTempDir('tier_transfer_expire_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const backlog = coordinator.queue.createBacklogTask({
        title: 'Single-attempt backlog item',
        prompt: 'Do it once',
        repositoryId: 'agylity',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        maxAttempts: 1,
      });
      const first = coordinator.queue.spawnBacklogTask(
        {
          repositoryId: 'agylity',
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Do it once',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          tier: 'backlog',
          originId: backlog.id,
        },
        { id: backlog.id, attemptCount: 1 }
      );
      const second = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'Stacked behind T1',
        tier: 'backlog',
        originId: backlog.id,
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      assert.equal(second.success, true);

      const pastIso = new Date(Date.now() - 60_000).toISOString();
      db.getRawDb()
        .prepare('UPDATE swarm_tasks SET expires_at = ? WHERE id = ?')
        .run(pastIso, first.id);
      coordinator.reapStaleClaims();
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'dispatched');
      assert.equal(coordinator.queue.taskSpawnSpentAttempt(first.id), false);
      assert.equal(coordinator.queue.taskSpawnSpentAttempt(second.taskId!), true);

      db.getRawDb()
        .prepare('UPDATE swarm_tasks SET expires_at = ? WHERE id = ?')
        .run(pastIso, second.taskId!);
      coordinator.reapStaleClaims();

      const origin = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(origin?.status, 'pending');
      assert.equal(origin?.attemptCount, 0);
      assert.equal(origin?.swarmTaskId, undefined);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('transfers spawn_spent_attempt to a stacked sibling when T1 is cancelled', async () => {
    const { dir, cleanup } = makeTempDir('tier_transfer_cancel_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const backlog = coordinator.queue.createBacklogTask({
        title: 'Cancel-transfer item',
        prompt: 'Do it once',
        repositoryId: 'agylity',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        maxAttempts: 1,
      });
      const first = coordinator.queue.spawnBacklogTask(
        {
          repositoryId: 'agylity',
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Do it once',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          tier: 'backlog',
          originId: backlog.id,
        },
        { id: backlog.id, attemptCount: 1 }
      );
      const second = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'Stacked behind T1',
        tier: 'backlog',
        originId: backlog.id,
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      assert.equal(second.success, true);

      await coordinator.cancelTask(first.id);
      assert.equal(coordinator.queue.getBacklogTask(backlog.id)?.status, 'dispatched');
      assert.equal(coordinator.queue.taskSpawnSpentAttempt(second.taskId!), true);

      await coordinator.cancelTask(second.taskId!);

      const origin = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(origin?.status, 'pending');
      assert.equal(origin?.attemptCount, 0);
      assert.equal(origin?.swarmTaskId, undefined);
    } finally {
      db.close();
      cleanup();
    }
  });

  it('settles origin when the last queued task expires even if swarm_task_id points elsewhere', async () => {
    const { dir, cleanup } = makeTempDir('tier_expire_nonprimary_');
    const { db, coordinator } = makeCoordinator(dir);
    try {
      coordinator.onQuotaUpdated([poolAt('gemini', 0.9, 40)]);
      const backlog = coordinator.queue.createBacklogTask({
        title: 'Non-primary expiry item',
        prompt: 'Do it',
        repositoryId: 'agylity',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        maxAttempts: 1,
      });
      const first = coordinator.queue.spawnBacklogTask(
        {
          repositoryId: 'agylity',
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Do it',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          tier: 'backlog',
          originId: backlog.id,
        },
        { id: backlog.id, attemptCount: 1 }
      );
      const second = await coordinator.dispatch({
        repositoryId: 'agylity',
        prompt: 'Stacked run',
        tier: 'backlog',
        originId: backlog.id,
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      assert.equal(second.success, true);

      db.getRawDb()
        .prepare("UPDATE swarm_tasks SET status = 'failed', claimed_at = ? WHERE id = ?")
        .run(new Date().toISOString(), second.taskId!);
      db.getRawDb()
        .prepare('UPDATE swarm_tasks SET spawn_spent_attempt = 0, expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 60_000).toISOString(), first.id);

      coordinator.reapStaleClaims();

      const origin = coordinator.queue.getBacklogTask(backlog.id);
      assert.equal(origin?.status, 'failed');
      assert.equal(origin?.attemptCount, 1);
      assert.equal(origin?.swarmTaskId, undefined);
    } finally {
      db.close();
      cleanup();
    }
  });
});

const backlogOrigin = (overrides: Partial<BacklogTaskRecord> = {}): BacklogTaskRecord => ({
  id: 'backlog-1',
  taskNumber: 7,
  title: 'Ship the thing',
  prompt: 'Ship it',
  repositoryId: 'OtterBoops/agylity',
  cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
  autoCreatePr: true,
  priorityOrder: 0,
  status: 'dispatched',
  attemptCount: 1,
  maxAttempts: 2,
  githubIssueNumber: undefined,
  githubIssueUrl: undefined,
  blockedBy: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

interface Recorder {
  store: BacklogOriginStore;
  patches: Array<Record<string, unknown>>;
  transferred: string[];
}

const makeStore = (
  current: BacklogTaskRecord | undefined,
  options: { active?: boolean; delivered?: boolean; spawnSpent?: boolean } = {}
): Recorder => {
  const patches: Array<Record<string, unknown>> = [];
  const transferred: string[] = [];
  let state = current;
  const store: BacklogOriginStore = {
    getBacklogTask: () => state,
    updateBacklogTask: (_id, patch) => {
      patches.push(patch);
      if (!state) return undefined;
      state = { ...state, ...(patch as Partial<BacklogTaskRecord>) };
      return state;
    },
    hasActiveTaskForOrigin: () => options.active ?? false,
    hasDeliveredRunForOrigin: () => options.delivered ?? false,
    taskSpawnSpentAttempt: () => options.spawnSpent ?? false,
    transferSpawnSpentAttempt: (fromTaskId) => {
      transferred.push(fromTaskId);
      return true;
    },
  };
  return { store, patches, transferred };
};

const status = (recorder: Recorder): BacklogStatus | undefined =>
  recorder.patches.at(-1)?.status as BacklogStatus | undefined;

describe('Backlog origin settlement', () => {
  it('closes the origin when the run delivered', () => {
    const recorder = makeStore(backlogOrigin());
    settleBacklogOrigin(recorder.store, {
      originId: 'backlog-1',
      taskId: 'task-1',
      status: 'completed',
      claimed: true,
    });
    assert.equal(status(recorder), 'completed');
    assert.equal(recorder.patches.at(-1)?.swarmTaskId, null);
  });

  it('keeps an operator pause even when a stacked run delivered', () => {
    // Pinning the branch order: the paused row records the reason and is not silently completed.
    const recorder = makeStore(backlogOrigin({ status: 'paused' }), { delivered: true });
    settleBacklogOrigin(recorder.store, {
      originId: 'backlog-1',
      taskId: 'task-1',
      status: 'failed',
      claimed: true,
      error: 'boom',
    });
    assert.equal(recorder.patches.length, 1);
    assert.equal(recorder.patches[0]?.status, undefined);
    assert.equal(recorder.patches[0]?.lastError, 'boom');
  });

  it('refunds the attempt of an unclaimed run that expired while the item was paused', () => {
    const recorder = makeStore(backlogOrigin({ status: 'paused', attemptCount: 1 }), {
      spawnSpent: true,
    });
    settleBacklogOrigin(recorder.store, {
      originId: 'backlog-1',
      taskId: 'task-1',
      status: 'aborted',
      claimed: false,
      error: 'Expired: no runner claimed the task within its queue window',
    });
    assert.equal(recorder.patches.at(-1)?.status, undefined);
    assert.equal(recorder.patches.at(-1)?.attemptCount, 0);
  });

  it('leaves the origin alone while a sibling run is still live and hands the attempt over', () => {
    const recorder = makeStore(backlogOrigin(), { active: true });
    settleBacklogOrigin(recorder.store, {
      originId: 'backlog-1',
      taskId: 'task-1',
      status: 'aborted',
      claimed: false,
    });
    assert.deepEqual(recorder.patches, []);
    assert.deepEqual(recorder.transferred, ['task-1']);
  });

  it('leaves the origin alone when an active run has no taskId to exclude or transfer', () => {
    const recorder = makeStore(backlogOrigin(), { active: true });
    settleBacklogOrigin(recorder.store, {
      originId: 'backlog-1',
      status: 'aborted',
      claimed: false,
    });
    assert.deepEqual(recorder.patches, []);
    assert.deepEqual(recorder.transferred, []);
  });

  it('fails the origin when a claimed run exhausts its attempts', () => {
    const recorder = makeStore(backlogOrigin({ attemptCount: 2, maxAttempts: 2 }));
    settleBacklogOrigin(recorder.store, {
      originId: 'backlog-1',
      taskId: 'task-1',
      status: 'failed',
      claimed: true,
      error: 'boom',
    });
    assert.equal(status(recorder), 'failed');
  });

  it('returns an unclaimed run to pending and refunds the attempt it spent', () => {
    const recorder = makeStore(backlogOrigin({ attemptCount: 1, maxAttempts: 2 }), {
      spawnSpent: true,
    });
    settleBacklogOrigin(recorder.store, {
      originId: 'backlog-1',
      taskId: 'task-1',
      status: 'aborted',
      claimed: false,
      error: 'Expired: no runner claimed the task within its queue window',
    });
    assert.equal(status(recorder), 'pending');
    assert.equal(recorder.patches.at(-1)?.attemptCount, 0);
  });

  it('never rewrites a terminal origin', () => {
    const recorder = makeStore(backlogOrigin({ status: 'completed' }));
    settleBacklogOrigin(recorder.store, {
      originId: 'backlog-1',
      taskId: 'task-1',
      status: 'failed',
      claimed: true,
    });
    assert.deepEqual(recorder.patches, []);
  });
});

describe('Parallel routine per-repo cycle gating', () => {
  it('skips repos that already failed or returned no_changes while still burning completed siblings', async () => {
    const { dir, cleanup } = makeTempDir('agylity_parallel_repo_gate_');
    const store = new ConfigStore(path.join(dir, 'config.db'), {
      coordinatorEnabled: true,
      routinesEnabled: true,
      repositories: [
        {
          id: 'repo-a',
          name: 'OtterBoops/repo-a',
          path: path.join(dir, 'a'),
          defaultBranch: 'main',
        },
        {
          id: 'repo-b',
          name: 'OtterBoops/repo-b',
          path: path.join(dir, 'b'),
          defaultBranch: 'main',
        },
        {
          id: 'repo-c',
          name: 'OtterBoops/repo-c',
          path: path.join(dir, 'c'),
          defaultBranch: 'main',
        },
      ],
    });
    const coordinator = new Coordinator({ configStore: store });
    const resetTime = new Date(Date.now() + 2 * 3600_000).toISOString();
    const quotas: QuotaSnapshot[] = [
      {
        poolId: 'gemini',
        poolGroup: 'gemini',
        displayName: 'Gemini',
        remainingFraction: 0.5,
        resetTime,
        hoursUntilReset: 2,
      } as QuotaSnapshot,
    ];

    try {
      coordinator.onQuotaUpdated(quotas);
      coordinator.queue.createRoutineTask({
        title: 'Docs Check',
        prompt: 'Check docs',
        repositoryId: 'repo-a',
        repositoryIds: ['repo-a', 'repo-b', 'repo-c'],
        repoStrategy: 'parallel',
        cascade: [{ model: 'gemini-helium', effort: 'medium' }],
        triggerMode: 'pre_reset',
        triggerBeforeResetHours: 4,
        minHeadroomPercent: 10,
      });

      // Wave 1: all 3 repos spawn
      const wave1 = await coordinator.triggerEligibleRoutines(quotas);
      assert.deepEqual(wave1.map((t) => t.repositoryId).sort(), ['repo-a', 'repo-b', 'repo-c']);

      // repo-b fails first, repo-c has no changes, repo-a completes last
      const taskB = wave1.find((t) => t.repositoryId === 'repo-b')!;
      const taskC = wave1.find((t) => t.repositoryId === 'repo-c')!;
      const taskA = wave1.find((t) => t.repositoryId === 'repo-a')!;
      coordinator.queue.updateTaskStatus(taskB.id, {
        status: 'failed',
        error: 'Policy Guard rejected',
      });
      coordinator.queue.updateTaskStatus(taskC.id, { status: 'no_changes' });
      coordinator.queue.updateTaskStatus(taskA.id, { status: 'completed' });

      // Wave 2: only repo-a re-arms; failed repo-b and no_changes repo-c are skipped
      const wave2 = await coordinator.triggerEligibleRoutines(quotas);
      assert.deepEqual(
        wave2.map((t) => t.repositoryId),
        ['repo-a']
      );

      // Once repo-a settles as no_changes, wave 3 spawns nothing
      coordinator.queue.updateTaskStatus(wave2[0]!.id, { status: 'no_changes' });
      const wave3 = await coordinator.triggerEligibleRoutines(quotas);
      assert.equal(wave3.length, 0);
    } finally {
      store.close();
      cleanup();
    }
  });
});
