import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import ky from 'ky';
import { makeTempDir } from '../e2e/harness/index.js';
import { ConfigStore } from '../../src/config/store.js';
import { startWebServer, closeWebServer } from '../../src/web/server.js';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import { SentryStateManager } from '../../src/sentry/state.js';
import { handleSyncGithubBacklog } from '../../src/web/controllers/backlog.js';
import { DiscordNotifier } from '../../src/notify/adapters/discord.js';
import { CompositeNotifier } from '../../src/notify/adapters/composite.js';
import { WebhookNotifier } from '../../src/notify/adapters/webhook.js';
import type { Notifier, QuotaAlert } from '../../src/notify/types.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const sendRawRequest = (
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: string
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      );
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

const createMockResponse = (): {
  res: http.ServerResponse;
  getBody: () => any;
  getStatus: () => number;
} => {
  let status = 200;
  let raw = '';
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    setHeader() {},
    end(chunk?: string | Buffer) {
      if (chunk) raw += chunk.toString();
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    getStatus: () => status,
    getBody: () => (raw ? JSON.parse(raw) : undefined),
  };
};

const sampleAlert: QuotaAlert = {
  pool: {
    poolId: 'claude',
    poolGroup: 'claude',
    displayName: 'Claude',
    remainingFraction: 0.2,
    resetTime: '2026-10-20T12:00:00Z',
    hoursUntilReset: 3,
    models: ['Claude'],
  },
  milestoneHours: 3,
  remainingPercentage: 20,
  triggeredAt: '2026-10-19T13:15:00.000Z',
};

describe('Web hardening', () => {
  it('refuses the loopback auth exemption when Host is not a loopback name', async () => {
    const { dir, cleanup } = makeTempDir('hardening_loopback_host_');
    const store = new ConfigStore(path.join(dir, 'test.db'), {
      webUiAuthToken: 'secret-token-12345',
    });
    const started = await startWebServer({
      configStore: store,
      host: '127.0.0.1',
      port: 0,
    });

    try {
      const rebinding = await sendRawRequest(started.port, 'GET', '/api/config', {
        Host: 'attacker.example',
      });
      assert.equal(rebinding.status, 401);

      const loopback = await sendRawRequest(started.port, 'GET', '/api/config', {
        Host: `127.0.0.1:${started.port}`,
      });
      assert.equal(loopback.status, 200);

      const localhost = await sendRawRequest(started.port, 'GET', '/api/config', {
        Host: `localhost:${started.port}`,
      });
      assert.equal(localhost.status, 200);
    } finally {
      await closeWebServer(started.server);
      store.close();
      cleanup();
    }
  });

  it('refuses clearing or placeholder-setting webUiAuthToken on a non-loopback listener', async () => {
    const { dir, cleanup } = makeTempDir('hardening_nonloopback_token_');
    const store = new ConfigStore(path.join(dir, 'test.db'), {
      webUiAuthToken: 'bound-secret-token',
    });
    const started = await startWebServer({
      configStore: store,
      host: '0.0.0.0',
      port: 0,
    });

    try {
      const base = `http://127.0.0.1:${started.port}`;
      const headers = { Authorization: 'Bearer bound-secret-token' };

      const clearEnvelope = await ky.post(`${base}/api/config`, {
        headers,
        json: { clear: ['webUiAuthToken'] },
        retry: 0,
        throwHttpErrors: false,
      });
      assert.equal(clearEnvelope.status, 400);

      const placeholder = await ky.post(`${base}/api/config`, {
        headers,
        json: { webUiAuthToken: 'your_web_ui_auth_token_here' },
        retry: 0,
        throwHttpErrors: false,
      });
      assert.equal(placeholder.status, 400);

      const deleted = await ky.delete(`${base}/api/config/webUiAuthToken`, {
        headers,
        retry: 0,
        throwHttpErrors: false,
      });
      assert.equal(deleted.status, 400);

      assert.equal(store.resolveConfig().webUiAuthToken, 'bound-secret-token');
    } finally {
      await closeWebServer(started.server);
      store.close();
      cleanup();
    }
  });

  it('rejects a dispatch whose repositoryPath does not belong to the resolved repositoryId', async () => {
    const { dir, cleanup } = makeTempDir('hardening_dispatch_path_');
    const store = new ConfigStore(path.join(dir, 'test.db'), { coordinatorEnabled: true });
    const pathA = path.join(dir, 'repo-a');
    const pathB = path.join(dir, 'repo-b');
    store.setOverride('repositories', [
      { id: 'repo-a', name: 'Repo A', path: pathA, defaultBranch: 'main' },
      { id: 'repo-b', name: 'Repo B', path: pathB, defaultBranch: 'main' },
    ]);
    const coordinator = new Coordinator({ configStore: store });
    const started = await startWebServer({
      configStore: store,
      coordinator,
      host: '127.0.0.1',
      port: 0,
    });

    try {
      const base = `http://127.0.0.1:${started.port}`;
      const mismatched = await ky.post(`${base}/api/dispatch`, {
        json: {
          repositoryId: 'repo-a',
          repositoryPath: pathB,
          prompt: 'Inspect',
          allowOverage: true,
        },
        retry: 0,
        throwHttpErrors: false,
      });
      assert.equal(mismatched.status, 400);
      const body = await mismatched.json<{ success: boolean; error?: string }>();
      assert.equal(body.success, false);
      assert.match(String(body.error), /repositoryPath/);

      const borrowed = await ky.post(`${base}/api/dispatch`, {
        json: {
          repositoryId: 'unconfigured-slug',
          repositoryPath: pathA,
          prompt: 'Inspect',
          allowOverage: true,
        },
        retry: 0,
        throwHttpErrors: false,
      });
      assert.equal(borrowed.status, 400);

      assert.equal(coordinator.queue.listTasks({ limit: 10 }).length, 0);
    } finally {
      await closeWebServer(started.server);
      store.close();
      cleanup();
    }
  });

  it('rejects a concurrent duplicate retry for the same task id', async () => {
    const { dir, cleanup } = makeTempDir('hardening_retry_race_');
    const store = new ConfigStore(path.join(dir, 'test.db'), {});
    const task = { id: 'task-dup', status: 'completed' };
    let releaseRetry: () => void = () => {};
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    let retryCalls = 0;
    const fakeCoordinator = {
      queue: {
        getTask: (id: string) => (id === task.id ? task : undefined),
      },
      retryTask: async () => {
        retryCalls += 1;
        await retryGate;
        return { success: true, taskId: 'task-retried' };
      },
    } as unknown as Coordinator;
    const started = await startWebServer({
      configStore: store,
      coordinator: fakeCoordinator,
      host: '127.0.0.1',
      port: 0,
    });

    try {
      const base = `http://127.0.0.1:${started.port}`;
      const firstPromise = ky.post(`${base}/api/tasks/${task.id}/retry`, {
        retry: 0,
        throwHttpErrors: false,
      });

      while (retryCalls === 0) await sleep(5);

      const second = await ky.post(`${base}/api/tasks/${task.id}/retry`, {
        retry: 0,
        throwHttpErrors: false,
      });
      assert.equal(second.status, 409);
      assert.equal(retryCalls, 1);

      releaseRetry();
      const first = await firstPromise;
      assert.equal(first.status, 200);

      const third = await ky.post(`${base}/api/tasks/${task.id}/retry`, {
        retry: 0,
        throwHttpErrors: false,
      });
      assert.equal(third.status, 200);
      assert.equal(retryCalls, 2, 'the in-flight guard must clear after a retry finishes');
    } finally {
      releaseRetry();
      await closeWebServer(started.server);
      store.close();
      cleanup();
    }
  });

  it('bulk resume skips a paused row that still has an in-flight run', async () => {
    const { dir, cleanup } = makeTempDir('hardening_bulk_resume_');
    const store = new ConfigStore(path.join(dir, 'test.db'), { coordinatorEnabled: true });
    const coordinator = new Coordinator({ configStore: store });
    const started = await startWebServer({
      configStore: store,
      coordinator,
      host: '127.0.0.1',
      port: 0,
    });

    try {
      const base = `http://127.0.0.1:${started.port}`;
      const row = coordinator.queue.createBacklogTask({
        title: 'Paused live run',
        prompt: 'Work',
        repositoryId: 'agylity',
      });
      const run = coordinator.queue.enqueue({
        repositoryId: 'agylity',
        repositoryName: 'agylity',
        repositoryPath: path.join(dir, 'repo'),
        prompt: 'Work',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        prPolicy: 'all',
        tier: 'backlog',
        originId: row.id,
      });
      coordinator.queue.updateBacklogTask(row.id, { status: 'paused', swarmTaskId: run.id });

      const blocked = await ky.patch(`${base}/api/backlog/bulk`, {
        json: { ids: [row.id], action: 'resume' },
        retry: 0,
      });
      const blockedBody = await blocked.json<{ updated: number; skipped: string[] }>();
      assert.equal(blockedBody.updated, 0);
      assert.deepEqual(blockedBody.skipped, [row.id]);
      assert.equal(coordinator.queue.getBacklogTask(row.id)?.status, 'paused');

      coordinator.queue.updateTaskStatus(run.id, { status: 'completed' });
      const resumed = await ky
        .patch(`${base}/api/backlog/bulk`, {
          json: { ids: [row.id], action: 'resume' },
          retry: 0,
        })
        .json<{ updated: number; items: Array<{ status: string }> }>();
      assert.equal(resumed.updated, 1);
      assert.equal(resumed.items[0]?.status, 'pending');
    } finally {
      await closeWebServer(started.server);
      store.close();
      cleanup();
    }
  });

  it('gates on_reset cycle seeding on the updated trigger mode when cascade changes too', async () => {
    const { dir, cleanup } = makeTempDir('hardening_routine_seed_');
    const store = new ConfigStore(path.join(dir, 'test.db'), {
      coordinatorEnabled: true,
      defaultDispatchModel: 'claude-sonnet-5-5',
    });
    const sentryState = new SentryStateManager({ db: store.getDatabase() });
    const resetTime = new Date(Date.now() + 4 * 24 * 3_600_000).toISOString();
    sentryState.setState({
      version: 1,
      lastProbeAt: new Date().toISOString(),
      lastProbeSource: 'connect_rpc',
      pools: {
        claude: {
          resetTime,
          remainingFraction: 0.8,
          firedMilestones: [],
          lastAlertSentAt: null,
        },
      },
    });
    const coordinator = new Coordinator({ configStore: store, sentryState });
    const started = await startWebServer({
      configStore: store,
      coordinator,
      sentryState,
      host: '127.0.0.1',
      port: 0,
    });

    try {
      const base = `http://127.0.0.1:${started.port}`;
      const created = await ky
        .post(`${base}/api/routines`, {
          json: {
            title: 'On-reset routine',
            prompt: 'Run',
            repositoryId: 'agylity',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
            triggerMode: 'on_reset',
          },
          retry: 0,
        })
        .json<{ id: string; lastTriggeredCycles: Record<string, string> }>();
      assert.equal(created.lastTriggeredCycles.claude, resetTime);

      const patched = await ky
        .patch(`${base}/api/routines/${encodeURIComponent(created.id)}`, {
          json: {
            triggerMode: 'pre_reset',
            cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
          },
          retry: 0,
        })
        .json<{ triggerMode: string; lastTriggeredCycles: Record<string, string> }>();
      assert.equal(patched.triggerMode, 'pre_reset');
      assert.deepEqual(
        patched.lastTriggeredCycles,
        {},
        'a pre_reset routine must not keep on_reset cycle stamps'
      );
    } finally {
      await closeWebServer(started.server);
      store.close();
      cleanup();
    }
  });
});

describe('Backlog GitHub sync hardening', () => {
  const repoConfig = (dir: string) => ({
    coordinatorEnabled: true,
    githubBacklogLabel: 'backlog',
    repositories: [
      {
        id: 'OtterBoops/repo',
        name: 'repo',
        path: path.join(dir, 'repo'),
        defaultBranch: 'main',
      },
    ],
  });

  it('preserves a paused row whose run is still live when its issue closes', async () => {
    const { dir, cleanup } = makeTempDir('hardening_sync_paused_');
    const store = new ConfigStore(path.join(dir, 'test.db'), repoConfig(dir));
    const coordinator = new Coordinator({ configStore: store });

    try {
      const row = coordinator.queue.createBacklogTask({
        title: '[GH #7] Paused',
        prompt: 'Work',
        repositoryId: 'OtterBoops/repo',
        githubIssueNumber: 7,
      });
      const run = coordinator.queue.enqueue({
        repositoryId: 'OtterBoops/repo',
        repositoryName: 'repo',
        repositoryPath: path.join(dir, 'repo'),
        prompt: 'Work',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        prPolicy: 'all',
        tier: 'backlog',
        originId: row.id,
      });
      coordinator.queue.updateBacklogTask(row.id, { status: 'paused', swarmTaskId: run.id });

      const mockRes = createMockResponse();
      await handleSyncGithubBacklog(
        {} as http.IncomingMessage,
        mockRes.res,
        { configStore: store, coordinator },
        'POST',
        { listOpenIssues: async () => ({ ok: true, truncated: false, issues: [] }) }
      );

      assert.equal(mockRes.getStatus(), 200);
      assert.equal(mockRes.getBody().canceledCount, 0);
      assert.equal(coordinator.queue.getBacklogTask(row.id)?.status, 'paused');
    } finally {
      store.close();
      cleanup();
    }
  });

  it('re-reads a pending row before rewriting its prompt after an async relationship fetch', async () => {
    const { dir, cleanup } = makeTempDir('hardening_sync_reread_');
    const store = new ConfigStore(path.join(dir, 'test.db'), repoConfig(dir));
    const coordinator = new Coordinator({ configStore: store });
    let releaseRelations: () => void = () => {};
    const relationsGate = new Promise<void>((resolve) => {
      releaseRelations = resolve;
    });
    let relationsStarted = false;

    try {
      const row = coordinator.queue.createBacklogTask({
        title: '[GH #9] Pending',
        prompt: 'Base body',
        repositoryId: 'OtterBoops/repo',
        githubIssueNumber: 9,
      });
      const mockRes = createMockResponse();
      const syncPromise = handleSyncGithubBacklog(
        {} as http.IncomingMessage,
        mockRes.res,
        { configStore: store, coordinator },
        'POST',
        {
          listOpenIssues: async () => ({
            ok: true,
            truncated: false,
            issues: [{ number: 9, title: 'Pending', body: 'Base body' }],
          }),
          listIssueRelations: async () => {
            relationsStarted = true;
            await relationsGate;
            return {
              ok: true,
              relations: {
                blockedBy: [{ number: 12, title: 'Blocker', state: 'open' }],
                blocking: [],
                subIssues: [],
              },
            };
          },
        }
      );

      while (!relationsStarted) await sleep(5);
      coordinator.queue.updateBacklogTask(row.id, {
        status: 'paused',
        prompt: 'User edit during sync',
      });
      releaseRelations();
      await syncPromise;

      const after = coordinator.queue.getBacklogTask(row.id);
      assert.equal(after?.status, 'paused');
      assert.equal(after?.prompt, 'User edit during sync');
    } finally {
      releaseRelations();
      store.close();
      cleanup();
    }
  });

  it('serializes concurrent GitHub backlog syncs into one in-flight run', async () => {
    const { dir, cleanup } = makeTempDir('hardening_sync_concurrent_');
    const store = new ConfigStore(path.join(dir, 'test.db'), repoConfig(dir));
    const coordinator = new Coordinator({ configStore: store });
    let releaseIssues: () => void = () => {};
    const issuesGate = new Promise<void>((resolve) => {
      releaseIssues = resolve;
    });
    let issueCalls = 0;

    try {
      const deps = {
        listOpenIssues: async () => {
          issueCalls += 1;
          await issuesGate;
          return {
            ok: true as const,
            truncated: false,
            issues: [{ number: 1, title: 'One', body: 'Body' }],
          };
        },
        listIssueRelations: async () => ({
          ok: true as const,
          relations: { blockedBy: [], blocking: [], subIssues: [] },
        }),
      };
      const options = { configStore: store, coordinator };
      const res1 = createMockResponse();
      const res2 = createMockResponse();
      const first = handleSyncGithubBacklog(
        {} as http.IncomingMessage,
        res1.res,
        options,
        'POST',
        deps
      );

      while (issueCalls === 0) await sleep(5);

      const second = handleSyncGithubBacklog(
        {} as http.IncomingMessage,
        res2.res,
        options,
        'POST',
        deps
      );
      await sleep(20);
      releaseIssues();
      await Promise.all([first, second]);

      assert.equal(issueCalls, 1, 'a concurrent sync must join the in-flight run');
      assert.equal(res1.getBody().importedCount, 1);
      assert.equal(res2.getBody().importedCount, 1);
      assert.equal(
        coordinator.queue.listBacklogTasks().filter((task) => task.githubIssueNumber === 1).length,
        1
      );
    } finally {
      releaseIssues();
      store.close();
      cleanup();
    }
  });
});

describe('Notify hardening', () => {
  it('returns an empty autocomplete list for an unauthorized Discord user', async () => {
    const notifier = new DiscordNotifier({
      discordOwnerUserId: 'owner-1',
      repositories: [
        { id: 'agylity', name: 'Agylity', path: '/repos/agylity', defaultBranch: 'main' },
      ],
    });

    let intruderChoices: unknown = null;
    await notifier.handleInteraction({
      user: { id: 'intruder-2', username: 'intruder' },
      isChatInputCommand: () => false,
      isAutocomplete: () => true,
      options: { getFocused: () => ({ name: 'repository', value: '' }) },
      respond: async (choices: unknown) => {
        intruderChoices = choices;
      },
    });
    assert.deepEqual(intruderChoices, []);

    let ownerChoices: Array<{ name: string; value: string }> | null = null;
    await notifier.handleInteraction({
      user: { id: 'owner-1', username: 'otter' },
      isChatInputCommand: () => false,
      isAutocomplete: () => true,
      options: { getFocused: () => ({ name: 'repository', value: '' }) },
      respond: async (choices: Array<{ name: string; value: string }>) => {
        ownerChoices = choices;
      },
    });
    assert.deepEqual(ownerChoices, [{ name: 'Agylity', value: 'agylity' }]);
  });

  it('waits for startup owner discovery before TOFU pinning an interaction', async () => {
    let releaseGuild: () => void = () => {};
    const guildGate = new Promise<void>((resolve) => {
      releaseGuild = resolve;
    });
    let discoveryStarted = false;
    const client = {
      on: () => {},
      login: async () => 'ok',
      guilds: {
        fetch: async () => {
          discoveryStarted = true;
          await guildGate;
          return { id: 'guild-1', name: 'Guild', ownerId: 'real-owner' };
        },
      },
      removeAllListeners: () => {},
      destroy: async () => {},
    };
    const notifier = new DiscordNotifier(
      { discordToken: 'token', discordGuildId: 'guild-1' },
      { client: client as any }
    );

    try {
      const initPromise = notifier.initialize();
      while (!discoveryStarted) await sleep(5);

      let reply: any = null;
      const interactionPromise = notifier.handleInteraction({
        user: { id: 'intruder-9', username: 'intruder' },
        commandName: 'quota',
        isChatInputCommand: () => true,
        reply: async (payload: any) => {
          reply = payload;
        },
      });
      await sleep(10);
      releaseGuild();
      await interactionPromise;
      await initPromise;

      assert.equal(notifier.getBoundOwnerUserId(), 'real-owner');
      assert.equal(reply?.ephemeral, true);
      assert.match(String(reply?.content), /Single-User Binding/);
    } finally {
      releaseGuild();
      await notifier.shutdown();
    }
  });

  it('ignores a login that completes after shutdown', async () => {
    let releaseLogin: () => void = () => {};
    const loginGate = new Promise<void>((resolve) => {
      releaseLogin = resolve;
    });
    let loginStarted = false;
    const client = {
      on: () => {},
      login: async () => {
        loginStarted = true;
        await loginGate;
        return 'ok';
      },
      guilds: { fetch: async () => null },
      removeAllListeners: () => {},
      destroy: async () => {},
    };
    const notifier = new DiscordNotifier({ discordToken: 'token' }, { client: client as any });

    try {
      const initPromise = notifier.initialize();
      while (!loginStarted) await sleep(5);
      await notifier.shutdown();
      assert.equal(notifier.initialized, false);

      releaseLogin();
      await initPromise;
      assert.equal(notifier.initialized, false);
      assert.equal(notifier.client, null);
    } finally {
      releaseLogin();
      await notifier.shutdown();
    }
  });

  it('ignores a stale owner-discovery callback after shutdown', async () => {
    let releaseGuild: () => void = () => {};
    const guildGate = new Promise<void>((resolve) => {
      releaseGuild = resolve;
    });
    let discoveryStarted = false;
    const discovered: string[] = [];
    const client = {
      on: () => {},
      login: async () => 'ok',
      guilds: {
        fetch: async () => {
          discoveryStarted = true;
          await guildGate;
          return { id: 'guild-1', name: 'Guild', ownerId: 'late-owner' };
        },
      },
      removeAllListeners: () => {},
      destroy: async () => {},
    };
    const notifier = new DiscordNotifier(
      { discordToken: 'token', discordGuildId: 'guild-1' },
      {
        client: client as any,
        onOwnerDiscovered: (ownerId) => {
          discovered.push(ownerId);
        },
      }
    );

    try {
      const initPromise = notifier.initialize();
      while (!discoveryStarted) await sleep(5);
      await notifier.shutdown();

      releaseGuild();
      await initPromise;
      assert.deepEqual(discovered, []);
      assert.equal(notifier.getBoundOwnerUserId(), undefined);
      assert.equal(notifier.initialized, false);
    } finally {
      releaseGuild();
      await notifier.shutdown();
    }
  });

  it('snapshots notifiers during CompositeNotifier fan-out', async () => {
    let releaseSlow: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let started = false;
    const slow: Notifier = {
      channelName: 'slow',
      initialize: async () => {},
      shutdown: async () => {},
      notifyDispatchStatus: async () => {},
      notifyInfo: async () => {},
      notifyQuotaAlert: async () => {
        started = true;
        await slowGate;
        return { delivered: true, results: { slow: { success: true } } };
      },
    };
    const composite = new CompositeNotifier([slow]);
    try {
      const pending = composite.notifyQuotaAlert(sampleAlert);
      while (!started) await sleep(5);
      composite.notifiers.length = 0;
      releaseSlow();
      const outcome = await pending;
      assert.equal(outcome.delivered, true);
      assert.equal(outcome.results.slow?.success, true);
    } finally {
      releaseSlow();
    }
  });

  it('does not follow webhook redirects while still delivering to plain HTTP URLs', async () => {
    let redirectedHits = 0;
    const sink = http.createServer((_req, res) => {
      redirectedHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    const redirector = http.createServer((_req, res) => {
      const sinkPort = (sink.address() as { port: number }).port;
      res.writeHead(302, { Location: `http://127.0.0.1:${sinkPort}/stolen` });
      res.end();
    });

    try {
      await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', () => resolve()));
      await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', () => resolve()));
      const sinkUrl = `http://127.0.0.1:${(sink.address() as { port: number }).port}/hook`;
      const redirectUrl = `http://127.0.0.1:${(redirector.address() as { port: number }).port}/hook`;

      const redirected = new WebhookNotifier({ notificationWebhookUrl: redirectUrl });
      const redirectResult = await redirected.testNotification();
      assert.equal(redirectResult.success, false);
      assert.equal(redirectedHits, 0, 'a redirect target must never receive the signed POST');

      const direct = new WebhookNotifier({ notificationWebhookUrl: sinkUrl });
      const directResult = await direct.testNotification();
      assert.equal(directResult.success, true);
      assert.equal(redirectedHits, 1);
    } finally {
      redirector.closeAllConnections?.();
      sink.closeAllConnections?.();
      await new Promise<void>((resolve) => redirector.close(() => resolve()));
      await new Promise<void>((resolve) => sink.close(() => resolve()));
    }
  });
});
