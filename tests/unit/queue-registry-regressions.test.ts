import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { AppDatabase } from '../../src/storage/db.js';
import { TaskQueue } from '../../src/coordinator/queue.js';
import { RegistrationTokenError } from '../../src/coordinator/runnerRegistry.js';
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
