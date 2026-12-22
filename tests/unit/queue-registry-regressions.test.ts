import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ky from 'ky';
import { AppDatabase } from '../../src/storage/db.js';
import { ConfigStore } from '../../src/config/store.js';
import { TaskQueue } from '../../src/coordinator/queue.js';
import { MAX_REGISTRATION_TOKEN_TTL_MS } from '../../src/shared/contracts.js';
import { RegistrationTokenError } from '../../src/coordinator/runnerRegistry.js';
import { startWebServer, closeWebServer } from '../../src/web/server.js';
import { makeTempDir } from '../e2e/harness/index.js';

const cascade = [{ model: 'gemini-4-hydrogen', effort: 'medium' }] as const;

const withQueue = (prefix: string, fn: (queue: TaskQueue) => void): void => {
  const { dir, cleanup } = makeTempDir(prefix);
  const db = new AppDatabase(path.join(dir, 'test.db'));
  try {
    fn(new TaskQueue(db));
  } finally {
    db.close();
    cleanup();
  }
};

describe('Queue and runner registry regressions', () => {
  it('expires a queued stacked backlog task during claim without a nested transaction failure', () => {
    withQueue('queue_expiry_nested_', (queue) => {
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
    withQueue('registry_token_bind_', (queue) => {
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
    withQueue('registry_token_anonymous_', (queue) => {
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

  it('clamps a huge registration token TTL instead of throwing a RangeError', () => {
    withQueue('registry_token_ttl_', (queue) => {
      const before = Date.now();
      const token = queue.runners.createRegistrationToken({ ttlMs: 9e15 });
      const expiresMs = Date.parse(token.expiresAt);
      assert.ok(Number.isFinite(expiresMs));
      assert.ok(expiresMs > before);
      assert.ok(expiresMs <= before + MAX_REGISTRATION_TOKEN_TTL_MS + 5000);
    });
  });

  it('rejects a huge registration-token TTL through the control plane with 400', async () => {
    const { dir, cleanup } = makeTempDir('web_registry_ttl_');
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
      cleanup();
    }
  });
  it('settles a deleted queued backlog task back to pending and refunds its attempt', () => {
    withQueue('queue_delete_backlog_', (queue) => {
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
    withQueue('queue_delete_routine_', (queue) => {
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
    withQueue('queue_reconcile_dispatched_', (queue) => {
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
    withQueue('queue_delete_claimed_backlog_', (queue) => {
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

  it('invalidates a bound unconsumed registration token when its runner is revoked', () => {
    withQueue('registry_token_revoke_', (queue) => {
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
    withQueue('queue_issue_number_', (queue) => {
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
