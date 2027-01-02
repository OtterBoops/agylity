import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConfigStore } from '../../src/config/store.js';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import {
  buildAutoHealPrompt,
  buildPrStateGraphQlQuery,
  parsePrStateGraphQlResponse,
  pollTrackedPrs,
  shouldAutoHealPr,
} from '../../src/coordinator/prPoller.js';
import type { QuotaSnapshot } from '../../src/sentry/models.js';
import { parseGithubPrUrl } from '../../src/shared/github.js';
import { startWebServer, closeWebServer } from '../../src/web/server.js';
import { makeTempDir } from '../e2e/harness/index.js';

const FUTURE_RESET = new Date(Date.now() + 60 * 60 * 1000).toISOString();

const makePools = (): QuotaSnapshot[] => [
  {
    poolId: 'gemini',
    poolGroup: 'gemini',
    displayName: 'Gemini',
    remainingFraction: 0.85,
    resetTime: FUTURE_RESET,
    hoursUntilReset: 1,
    models: ['gemini-4-argon'],
  },
];

const setupHarness = (prefix: string, overrides: Record<string, unknown> = {}) => {
  const { dir, cleanup } = makeTempDir(prefix);
  const configStore = new ConfigStore(path.join(dir, 'test.db'), {
    coordinatorEnabled: true,
    routinesEnabled: true,
    prAutoHealEnabled: false,
    minDispatchHeadroomPercent: 10,
    quotaBurnMaxHours: 4,
    repositories: [
      {
        id: 'acme-app',
        name: 'Acme App',
        path: '/repos/acme-app',
        cloneUrl: 'https://github.com/acme/app.git',
        defaultBranch: 'main',
      },
    ],
    ...overrides,
  });
  const coordinator = new Coordinator({ configStore });
  coordinator.onQuotaUpdated(makePools());
  return {
    dir,
    configStore,
    coordinator,
    teardown: () => {
      configStore.close();
      cleanup();
    },
  };
};

describe('parseGithubPrUrl', () => {
  it('parses valid GitHub PR URLs and rejects non-PR or non-GitHub URLs', () => {
    assert.deepEqual(parseGithubPrUrl('https://github.com/acme/app/pull/42'), {
      repoSlug: 'acme/app',
      owner: 'acme',
      repo: 'app',
      prNumber: 42,
    });
    assert.deepEqual(parseGithubPrUrl('https://github.com/acme/app/pull/7/files'), {
      repoSlug: 'acme/app',
      owner: 'acme',
      repo: 'app',
      prNumber: 7,
    });
    assert.equal(parseGithubPrUrl('https://github.com/acme/app/issues/42'), undefined);
    assert.equal(parseGithubPrUrl('https://example.com/acme/app/pull/42'), undefined);
    assert.equal(parseGithubPrUrl('https://github.com/acme/app/pull/not-a-number'), undefined);
    assert.equal(parseGithubPrUrl('javascript:alert(1)'), undefined);
  });
});

describe('tracked PR queue & lifecycle', () => {
  it('upserts on terminal status with prUrl, tracks open PRs, and prunes old closed/merged rows', async () => {
    const h = setupHarness('pr_queue_');
    try {
      const task = h.coordinator.queue.enqueue({
        repositoryId: 'acme-app',
        repositoryName: 'Acme App',
        prompt: 'Fix bug',
        tier: 'routine',
        originId: 'rt-1',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      const claimed = h.coordinator.queue.claimNext({ runnerId: 'runner-1' });
      assert.equal(claimed?.id, task.id);

      await h.coordinator.reportTaskStatus(task.id, {
        status: 'completed',
        runnerId: 'runner-1',
        branchName: 'agy/rt-1-fix',
        prUrl: 'https://github.com/acme/app/pull/19',
      });

      const pr = h.coordinator.queue.getTrackedPr('acme-app', 19);
      assert.ok(pr);
      assert.equal(pr.state, 'open');
      assert.equal(pr.branchName, 'agy/rt-1-fix');
      assert.equal(pr.originTier, 'routine');
      assert.equal(pr.originId, 'rt-1');
      assert.equal(pr.latestTaskId, task.id);

      const found = h.coordinator.queue.findOpenTrackedPrForOriginRepo('rt-1', 'acme-app');
      assert.equal(found?.prNumber, 19);

      const nowIso = '2026-12-20T00:00:00.000Z';
      h.coordinator.queue.updateTrackedPrState({
        repositoryId: 'acme-app',
        prNumber: 19,
        state: 'merged',
        isDraft: false,
        mergeable: 'MERGEABLE',
        ciState: 'passing',
        failingChecks: [],
        headSha: 'abc123',
        lastAuthorLogin: 'bot-user',
        lastPolledAt: nowIso,
      });

      assert.equal(
        h.coordinator.queue.findOpenTrackedPrForOriginRepo('rt-1', 'acme-app'),
        undefined
      );
      assert.equal(
        h.coordinator.queue.pruneOldTrackedPrs(7, Date.parse('2026-12-25T00:00:00.000Z')),
        0
      );
      assert.equal(
        h.coordinator.queue.pruneOldTrackedPrs(7, Date.parse('2026-12-29T00:00:00.000Z')),
        1
      );
      assert.equal(h.coordinator.queue.getTrackedPr('acme-app', 19), undefined);
    } finally {
      h.teardown();
    }
  });
});

describe('PR GraphQL parsing', () => {
  it('builds a parameterized multi-PR query and parses CI, conflict, and author state', () => {
    const query = buildPrStateGraphQlQuery([12, 5, 12, -1]);
    assert.match(query, /\$owner: String!/);
    assert.match(query, /pr_5: pullRequest\(number: 5\)/);
    assert.match(query, /pr_12: pullRequest\(number: 12\)/);
    assert.ok(!query.includes('pr_-1'));

    const parsed = parsePrStateGraphQlResponse(
      {
        data: {
          repository: {
            pr_5: {
              number: 5,
              state: 'OPEN',
              isDraft: false,
              mergeable: 'CONFLICTING',
              headRefOid: 'sha-5',
              commits: {
                nodes: [
                  {
                    commit: {
                      author: { user: { login: 'bot-user' } },
                      statusCheckRollup: {
                        state: 'FAILURE',
                        contexts: {
                          nodes: [
                            {
                              __typename: 'CheckRun',
                              name: 'lint',
                              status: 'COMPLETED',
                              conclusion: 'FAILURE',
                            },
                            {
                              __typename: 'StatusContext',
                              context: 'ci/build',
                              state: 'ERROR',
                            },
                            {
                              __typename: 'CheckRun',
                              name: 'test',
                              status: 'COMPLETED',
                              conclusion: 'SUCCESS',
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
            pr_12: {
              number: 12,
              state: 'OPEN',
              isDraft: true,
              mergeable: 'MERGEABLE',
              headRefOid: 'sha-12',
              commits: {
                nodes: [
                  {
                    commit: {
                      author: { user: { login: 'human' } },
                      statusCheckRollup: {
                        state: 'PENDING',
                        contexts: {
                          nodes: [
                            {
                              __typename: 'CheckRun',
                              name: 'test',
                              status: 'IN_PROGRESS',
                              conclusion: null,
                            },
                            {
                              __typename: 'CheckRun',
                              name: 'lint',
                              status: 'COMPLETED',
                              conclusion: 'FAILURE',
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      },
      [5, 12]
    );

    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], {
      prNumber: 5,
      state: 'open',
      isDraft: false,
      mergeable: 'CONFLICTING',
      ciState: 'failing',
      failingChecks: ['lint', 'ci/build'],
      headSha: 'sha-5',
      lastAuthorLogin: 'bot-user',
    });
    assert.deepEqual(parsed[1], {
      prNumber: 12,
      state: 'open',
      isDraft: true,
      mergeable: 'MERGEABLE',
      ciState: 'pending',
      failingChecks: ['lint'],
      headSha: 'sha-12',
      lastAuthorLogin: 'human',
    });
  });
});

describe('rolling routine PR mode', () => {
  it('reuses open tracked PR branch with git log instruction and skips while branch is busy', async () => {
    const h = setupHarness('pr_rolling_');
    try {
      const routine = h.coordinator.queue.createRoutineTask({
        title: 'Weekly hygiene',
        prompt: 'Tighten stale docs',
        repositoryId: 'acme-app',
        prMode: 'rolling',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      assert.equal(routine.prMode, 'rolling');

      // Seed an open tracked PR for this routine.
      const prev = h.coordinator.queue.enqueue({
        repositoryId: 'acme-app',
        repositoryName: 'Acme App',
        prompt: 'Tighten stale docs',
        tier: 'routine',
        originId: routine.id,
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      h.coordinator.queue.claimNext({ runnerId: 'r1' });
      await h.coordinator.reportTaskStatus(prev.id, {
        status: 'completed',
        runnerId: 'r1',
        branchName: 'agy/prev-hygiene',
        prUrl: 'https://github.com/acme/app/pull/88',
      });

      const spawned = await h.coordinator.triggerEligibleRoutines(makePools());
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0]!.continueBranch, 'agy/prev-hygiene');
      assert.equal(spawned[0]!.existingPrUrl, 'https://github.com/acme/app/pull/88');
      assert.match(spawned[0]!.prompt, /git log origin\/main\.\.HEAD/);

      // While that task is active on the rolling branch, another trigger must skip.
      const manual = await h.coordinator.triggerRoutineRun(routine);
      assert.equal(manual.success, false);
    } finally {
      h.teardown();
    }
  });
});

describe('pollTrackedPrs & bounded self-heal', () => {
  it('skips polling when githubToken is unset or no open PRs exist', async () => {
    const h = setupHarness('pr_poll_skip_');
    try {
      let called = false;
      const fetchFn: typeof fetch = async () => {
        called = true;
        return new Response('{}', { status: 200 });
      };
      const noToken = await pollTrackedPrs({
        configStore: h.configStore,
        coordinator: h.coordinator,
        fetchFn,
      });
      assert.equal(noToken.skipped, true);
      assert.equal(noToken.reason, 'no_github_token');
      assert.equal(called, false);

      h.configStore.setOverride('githubToken', 'ghp_test_token');
      const noPrs = await pollTrackedPrs({
        configStore: h.configStore,
        coordinator: h.coordinator,
        fetchFn,
      });
      assert.equal(noPrs.skipped, true);
      assert.equal(noPrs.reason, 'no_open_prs');
      assert.equal(called, false);
    } finally {
      h.teardown();
    }
  });

  it('heals once per failing SHA, respects human-touch backoff, and builds targeted prompts', async () => {
    const h = setupHarness('pr_auto_heal_', {
      githubToken: 'ghp_test_token',
      prAutoHealEnabled: true,
    });
    try {
      const t1 = h.coordinator.queue.enqueue({
        repositoryId: 'acme-app',
        repositoryName: 'Acme App',
        prompt: 'Update feature',
        tier: 'immediate',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      const t2 = h.coordinator.queue.enqueue({
        repositoryId: 'acme-app',
        repositoryName: 'Acme App',
        prompt: 'Human edited PR',
        tier: 'immediate',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      h.coordinator.queue.claimNext({ runnerId: 'r1' });
      await h.coordinator.reportTaskStatus(t1.id, {
        status: 'completed',
        runnerId: 'r1',
        branchName: 'agy/heal-me',
        prUrl: 'https://github.com/acme/app/pull/10',
      });
      h.coordinator.queue.claimNext({ runnerId: 'r1' });
      await h.coordinator.reportTaskStatus(t2.id, {
        status: 'completed',
        runnerId: 'r1',
        branchName: 'agy/human-pr',
        prUrl: 'https://github.com/acme/app/pull/11',
      });

      const graphqlCalls: number[] = [];
      const fetchFn: typeof fetch = async (input, init) => {
        graphqlCalls.push(1);
        const bodyText =
          input instanceof Request ? await input.clone().text() : String(init?.body ?? '');
        assert.match(bodyText, /pr_10/);
        assert.match(bodyText, /pr_11/);
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pr_10: {
                  number: 10,
                  state: 'OPEN',
                  isDraft: false,
                  mergeable: 'CONFLICTING',
                  headRefOid: 'sha-10',
                  commits: {
                    nodes: [
                      {
                        commit: {
                          author: { user: { login: 'bot-acct' } },
                          statusCheckRollup: {
                            state: 'FAILURE',
                            contexts: {
                              nodes: [
                                {
                                  __typename: 'CheckRun',
                                  name: 'unit-tests',
                                  status: 'COMPLETED',
                                  conclusion: 'FAILURE',
                                },
                              ],
                            },
                          },
                        },
                      },
                    ],
                  },
                },
                pr_11: {
                  number: 11,
                  state: 'OPEN',
                  isDraft: false,
                  mergeable: 'CONFLICTING',
                  headRefOid: 'sha-11',
                  commits: {
                    nodes: [
                      {
                        commit: {
                          author: { user: { login: 'other-dev' } },
                          statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [] } },
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const first = await pollTrackedPrs({
        configStore: h.configStore,
        coordinator: h.coordinator,
        fetchFn,
        resolveTokenLoginFn: async () => 'bot-acct',
      });
      assert.equal(graphqlCalls.length, 1);
      assert.equal(first.polled, 2);
      assert.equal(first.healed, 1);

      const healedPr = h.coordinator.queue.getTrackedPr('acme-app', 10)!;
      assert.equal(healedPr.healAttempts, 1);
      assert.equal(healedPr.lastHealedSha, 'sha-10');
      assert.equal(h.coordinator.queue.getTrackedPr('acme-app', 11)!.healAttempts, 0);

      const queuedHeal = h.coordinator.queue
        .listTasks({ status: 'queued' })
        .find((task) => task.continueBranch === 'agy/heal-me');
      assert.ok(queuedHeal);
      assert.equal(queuedHeal.existingPrUrl, 'https://github.com/acme/app/pull/10');
      assert.match(queuedHeal.prompt, /git merge origin\/main/);
      assert.match(queuedHeal.prompt, /unit-tests/);

      // Second poll on same SHA must not heal again even after the heal task completes.
      h.coordinator.queue.claimNext({ runnerId: 'r1' });
      await h.coordinator.reportTaskStatus(queuedHeal.id, {
        status: 'completed',
        runnerId: 'r1',
        branchName: 'agy/heal-me',
        prUrl: 'https://github.com/acme/app/pull/10',
      });
      const second = await pollTrackedPrs({
        configStore: h.configStore,
        coordinator: h.coordinator,
        fetchFn,
        resolveTokenLoginFn: async () => 'bot-acct',
      });
      assert.equal(second.healed, 0);

      assert.equal(
        shouldAutoHealPr(healedPr, {
          enabled: true,
          hasActiveTaskOnBranch: false,
          botLogin: 'bot-acct',
        }),
        false
      );
      assert.match(buildAutoHealPrompt(healedPr, 'develop'), /git merge origin\/develop/);

      const humanPr = h.coordinator.queue.getTrackedPr('acme-app', 11)!;
      assert.equal(
        shouldAutoHealPr(humanPr, {
          enabled: true,
          hasActiveTaskOnBranch: false,
          botLogin: null,
        }),
        false
      );
    } finally {
      h.teardown();
    }
  });
});

describe('GET /api/tracked-prs', () => {
  it('returns filtered tracked PRs and rejects invalid query params', async () => {
    const h = setupHarness('pr_api_', {
      webUiAuthToken: 'test-token',
      webUiAuthExemptLocalhost: false,
    });
    const { server, port } = await startWebServer({
      configStore: h.configStore,
      coordinator: h.coordinator,
      host: '127.0.0.1',
      port: 0,
    });
    try {
      const task = h.coordinator.queue.enqueue({
        repositoryId: 'acme-app',
        repositoryName: 'Acme App',
        prompt: 'Ship PR',
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });
      h.coordinator.queue.claimNext({ runnerId: 'r1' });
      await h.coordinator.reportTaskStatus(task.id, {
        status: 'completed',
        runnerId: 'r1',
        branchName: 'agy/ship-pr',
        prUrl: 'https://github.com/acme/app/pull/55',
      });

      const unauth = await fetch(`http://127.0.0.1:${port}/api/tracked-prs`);
      assert.equal(unauth.status, 401);

      const res = await fetch(`http://127.0.0.1:${port}/api/tracked-prs?state=open&limit=10`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { prs: Array<{ prNumber: number; state: string }> };
      assert.equal(body.prs.length, 1);
      assert.equal(body.prs[0]!.prNumber, 55);
      assert.equal(body.prs[0]!.state, 'open');

      const bad = await fetch(`http://127.0.0.1:${port}/api/tracked-prs?state=bogus`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      assert.equal(bad.status, 400);
    } finally {
      await closeWebServer(server);
      h.teardown();
    }
  });
});
