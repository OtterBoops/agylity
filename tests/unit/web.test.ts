import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import ky from 'ky';
import { makeTempDir, withTempDir, createMemorySink } from '../e2e/harness/index.js';
import { ConfigStore } from '../../src/config/store.js';
import { CONFIG_REGISTRY } from '../../src/config/registry.js';
import { AppDatabase } from '../../src/storage/db.js';
import { TaskQueue } from '../../src/coordinator/queue.js';
import { SentryStateManager } from '../../src/sentry/state.js';
import { startWebServer, closeWebServer } from '../../src/web/server.js';
import { readBody } from '../../src/web/http.js';
import { clearAuthFailures } from '../../src/web/routes.js';
import { ROUTES } from '../../src/web/routeRegistry.js';
import type { QuotaClient, QuotaSnapshot } from '../../src/sentry/models.js';
import { DynamicModelCatalog } from '../../src/coordinator/catalog.js';
import {
  handleImportGithubIssue,
  handleSyncGithubBacklog,
} from '../../src/web/controllers/backlog.js';
import { getGithubIssue, listOpenIssues } from '../../src/web/githubIssues.js';
import { resolveGithubRepoSlug } from '../../src/shared/github.js';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import { planRepositoryReconciliation } from '../../src/coordinator/repositoryReconcile.js';
import {
  formatBuildLabel,
  isNewerMainCommit,
  normalizeBuildCommit,
  resolveBuildChannel,
} from '../../src/shared/build.js';
import type { Logger } from '../../src/logs/logger.js';
import { logger, DefaultLogger } from '../../src/logs/logger.js';
import { AGYLITY_VERSION } from '../../src/version.js';

type BacklogStatusValue = 'pending' | 'dispatched' | 'completed' | 'failed' | 'canceled' | 'paused';

// Lifecycle columns belong to the coordinator, so a test that needs a settled row writes it directly.
const setBacklogStatus = (dbPath: string, id: string, status: BacklogStatusValue): void => {
  const db = new AppDatabase(dbPath);
  try {
    new TaskQueue(db).updateBacklogTask(id, { status });
  } finally {
    db.close();
  }
};

interface WebServerFixtureContext {
  dir: string;
  dbPath: string;
  store: ConfigStore;
  started: Awaited<ReturnType<typeof startWebServer>>;
  server: http.Server;
  port: number;
}

const withWebServer = <T>(
  prefix: string,
  options:
    | {
        config?:
          | ConstructorParameters<typeof ConfigStore>[1]
          | ((dir: string) => ConstructorParameters<typeof ConfigStore>[1]);
        server?: Partial<Parameters<typeof startWebServer>[0]>;
        setup?: (ctx: {
          dir: string;
          dbPath: string;
          store: ConfigStore;
        }) =>
          | Partial<Parameters<typeof startWebServer>[0]>
          | void
          | Promise<Partial<Parameters<typeof startWebServer>[0]> | void>;
      }
    | undefined,
  fn: (ctx: WebServerFixtureContext) => Promise<T>
): Promise<T> =>
  withTempDir(prefix, async (dir) => {
    const dbPath = path.join(dir, 'test.db');
    const resolvedConfig =
      typeof options?.config === 'function' ? options.config(dir) : options?.config;
    const store = new ConfigStore(dbPath, resolvedConfig);
    let server: http.Server | undefined;
    try {
      const extra = options?.setup ? await options.setup({ dir, dbPath, store }) : undefined;
      const started = await startWebServer({
        port: 0,
        host: '127.0.0.1',
        configStore: store,
        // Never spawn the host `agy` binary from web route tests unless a test explicitly injects one.
        routineAuditRunner: async () => {
          throw new Error('stubbed routine audit runner');
        },
        ...options?.server,
        ...extra,
      });
      server = started.server;
      return await fn({
        dir,
        dbPath,
        store,
        started,
        server: started.server,
        port: started.port,
      });
    } finally {
      if (server) await closeWebServer(server);
      try {
        store.close();
      } catch {}
    }
  });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

const sendRawRequest = (
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: string
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      );
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

describe('Unit Tests: Decoupled Web UI (Milestone 5)', () => {
  describe('1. Server Lifecycle & Port Management', () => {
    it('starts on ephemeral port (0) and exposes bound port and host', async () => {
      return withWebServer('web_test_start_', { config: {} }, async ({ started }) => {
        assert.ok(started.port > 0, `Expected assigned port > 0, got ${started.port}`);
        const health = await ky
          .get(`http://${started.host}:${started.port}/api/health`, { retry: 0 })
          .json<any>();
        assert.equal(health.status, 'ok');
      });
    });

    it('gracefully handles and rejects on port collision (EADDRINUSE)', async () => {
      return withTempDir('web_test_collision_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});

        const blocker = http.createServer((_, res) => res.end('blocker'));
        try {
          await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
          const occupiedPort = (blocker.address() as net.AddressInfo).port;

          await assert.rejects(
            async () => {
              await startWebServer({
                configStore: store,
                host: '127.0.0.1',
                port: occupiedPort,
              });
            },
            (err: any) => {
              assert.equal(err.code, 'EADDRINUSE');
              return true;
            }
          );
        } finally {
          blocker.closeAllConnections?.();

          await new Promise<void>((r) => blocker.close(() => r()));

          store.close();
        }
      });
    });

    it('closeWebServer cleans up sockets and releases listening port', async () => {
      return withTempDir('web_test_close_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        let serverInstance: http.Server | undefined;
        let client: net.Socket | undefined;

        try {
          const { server, port } = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          serverInstance = server;

          client = net.createConnection({ port, host: '127.0.0.1' });
          await new Promise<void>((r) => client!.once('connect', () => r()));

          await closeWebServer(server);
          serverInstance = undefined;

          const isReachable = await new Promise<boolean>((resolve) => {
            const socket = net.createConnection({ port, host: '127.0.0.1', timeout: 50 }, () => {
              socket.destroy();
              resolve(true);
            });
            socket.on('error', () => resolve(false));
          });

          assert.equal(isReachable, false);
        } finally {
          client?.destroy();

          if (serverInstance) await closeWebServer(serverInstance);

          store.close();
        }
      });
    });
  });

  describe('2. Static Dashboard HTML', () => {
    it('serves self-contained dashboard on GET / with UTF-8 Content-Type', async () => {
      return withWebServer('web_test_html_', { config: {} }, async ({ port }) => {
        const res = await ky.get(`http://127.0.0.1:${port}/`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
        assert.equal(res.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');

        const body = await res.text();
        assert.ok(body.includes('Agylity Dashboard'));
        assert.ok(body.includes('id="app"'));

        const scriptMatch = body.match(/src="(\/assets\/[^"]+\.js)"/);
        assert.ok(scriptMatch, 'Expected script module asset link in index.html');
        const scriptRes = await ky.get(`http://127.0.0.1:${port}${scriptMatch[1]}`);
        assert.equal(scriptRes.status, 200);
        assert.equal(
          scriptRes.headers.get('content-type'),
          'application/javascript; charset=utf-8'
        );
        assert.equal(scriptRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
        const scriptBody = await scriptRes.text();
        assert.ok(scriptBody.includes('command-palette-dialog'));
        assert.ok(scriptBody.includes('quotaGrid'));
        assert.ok(scriptBody.includes('Polling interval (seconds)'));

        const movedCdnHosts = new Set([
          'cdnjs.cloudflare.com',
          'cdn.jsdelivr.net',
          'unpkg.com',
          'fonts.googleapis.com',
        ]);
        const linkedUrls = [...body.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1]!);
        for (const link of linkedUrls) {
          if (!/^https?:\/\//i.test(link)) continue;
          const linkedHost = new URL(link).hostname.toLowerCase();
          assert.equal(
            movedCdnHosts.has(linkedHost),
            false,
            `index.html must not reference external CDN host ${linkedHost}`
          );
        }
      });
    });
  });

  describe('3. Quota & Alert Endpoints', () => {
    it('answers HEAD with the headers a GET would send', async () => {
      return withWebServer('web_test_head_', { config: {} }, async ({ started }) => {
        const base = `http://127.0.0.1:${started.port}`;
        const health = await ky.head(`${base}/api/health`, { retry: 0 });
        assert.equal(health.status, 200, 'HEAD must not be refused on a GET route');
        assert.equal(await health.text(), '');

        const page = await ky.head(`${base}/tasks`, { retry: 0 });
        assert.equal(page.status, 200);
        assert.equal(await page.text(), '');
      });
    });

    it('finishes an accepted request before the server reports itself closed', async () => {
      return withTempDir('web_test_drain_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered = false;

        const slowQuotaClient: QuotaClient = {
          fetchQuota: async (): Promise<QuotaSnapshot[]> => {
            entered = true;
            await gate;
            return [];
          },
        };

        const started = await startWebServer({
          configStore: store,
          quotaClient: slowQuotaClient,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const request = ky
            .get(`http://127.0.0.1:${started.port}/api/quota?refresh=1`, { retry: 0 })
            .json()
            .catch(() => null);

          while (!entered) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }

          let closed = false;
          const closing = closeWebServer(started.server).then(() => {
            closed = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 100));
          assert.equal(closed, false, 'closing must wait for the request already accepted');

          release();
          await closing;
          await request;
        } finally {
          release();

          await closeWebServer(started.server).catch(() => {});

          store.close();
        }
      });
    });

    it('GET /api/quota returns live snapshots from QuotaClient', async () => {
      return withTempDir('web_test_quota_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        let server: http.Server | undefined;

        const mockQuotaClient: QuotaClient = {
          fetchQuota: async (): Promise<QuotaSnapshot[]> => [
            {
              poolId: 'claude',
              poolGroup: 'claude',
              displayName: 'Claude 3.5 Sonnet',
              remainingFraction: 0.75,
              resetTime: new Date(Date.now() + 18 * 3600 * 1000).toISOString(),
              hoursUntilReset: 18.0,
              models: ['claude-3-5-sonnet'],
            },
          ],
        };

        try {
          const started = await startWebServer({
            configStore: store,
            quotaClient: mockQuotaClient,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const quotas = await ky
            .get(`http://127.0.0.1:${started.port}/api/quota`)
            .json<QuotaSnapshot[]>();
          assert.equal(quotas.length, 1);
          assert.equal(quotas[0]?.poolId, 'claude');
          assert.equal(quotas[0]?.remainingFraction, 0.75);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/quota serves stored sentry snapshots without probing', async () => {
      return withTempDir('web_test_quota_stored_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: new Date().toISOString(),
          lastProbeSource: 'cli',
          pools: {
            claude: {
              resetTime: new Date(Date.now() + 20 * 3600 * 1000).toISOString(),
              remainingFraction: 0.61,
              firedMilestones: [],
              lastAlertSentAt: null,
            },
          },
        });

        let probes = 0;
        const spyQuotaClient: QuotaClient = {
          fetchQuota: async (): Promise<QuotaSnapshot[]> => {
            probes += 1;
            return [
              {
                poolId: 'claude',
                poolGroup: 'claude',
                displayName: 'Claude 3.5 Sonnet',
                remainingFraction: 0.11,
                resetTime: new Date(Date.now() + 18 * 3600 * 1000).toISOString(),
                hoursUntilReset: 18.0,
                models: ['claude-3-5-sonnet'],
              },
            ];
          },
        };
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            quotaClient: spyQuotaClient,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const quotas = await ky
            .get(`http://127.0.0.1:${started.port}/api/quota`)
            .json<QuotaSnapshot[]>();
          assert.equal(quotas.length, 1);
          assert.equal(quotas[0]?.poolId, 'claude');
          assert.equal(quotas[0]?.remainingFraction, 0.61);
          assert.equal(probes, 0, 'a stored probe state must not be re-probed');
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/quota prefers cached full snapshots (with 5h shortTerm) without probing', async () => {
      return withTempDir('web_test_quota_cached_shortterm_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        const weeklyReset = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
        const shortReset = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
        sentryState.setState({
          version: 1,
          lastProbeAt: new Date().toISOString(),
          lastProbeSource: 'cli',
          pools: {
            gemini: {
              resetTime: weeklyReset,
              remainingFraction: 0.58,
              firedMilestones: [],
              lastAlertSentAt: null,
            },
          },
        });

        let probes = 0;
        const cachedSnapshot: QuotaSnapshot = {
          poolId: 'gemini',
          poolGroup: 'gemini',
          displayName: 'Gemini Models',
          remainingFraction: 0.58,
          resetTime: weeklyReset,
          hoursUntilReset: 48,
          models: ['gemini-4-hydrogen'],
          remainingCredits: 42,
          shortTerm: {
            bucketId: 'gemini-5h',
            displayName: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: 0.72,
            resetTime: shortReset,
            hoursUntilReset: 3,
          },
        };
        const spyQuotaClient: QuotaClient = {
          fetchQuota: async (): Promise<QuotaSnapshot[]> => {
            probes += 1;
            return [];
          },
          getCachedSnapshots: () => [cachedSnapshot],
        };
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            quotaClient: spyQuotaClient,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const quotas = await ky
            .get(`http://127.0.0.1:${started.port}/api/quota`)
            .json<QuotaSnapshot[]>();
          assert.equal(probes, 0, 'cached snapshots must be served without calling fetchQuota');
          assert.equal(quotas.length, 1);
          assert.equal(quotas[0]?.shortTerm?.remainingFraction, 0.72);
          assert.equal(quotas[0]?.remainingCredits, 42);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/quota?refresh=1 forces a live probe despite stored state', async () => {
      return withTempDir('web_test_quota_refresh_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: new Date().toISOString(),
          lastProbeSource: 'cli',
          pools: {
            claude: {
              resetTime: new Date(Date.now() + 20 * 3600 * 1000).toISOString(),
              remainingFraction: 0.61,
              firedMilestones: [],
              lastAlertSentAt: null,
            },
          },
        });

        let probes = 0;
        const spyQuotaClient: QuotaClient = {
          fetchQuota: async (): Promise<QuotaSnapshot[]> => {
            probes += 1;
            return [
              {
                poolId: 'claude',
                poolGroup: 'claude',
                displayName: 'Claude 3.5 Sonnet',
                remainingFraction: 0.11,
                resetTime: new Date(Date.now() + 18 * 3600 * 1000).toISOString(),
                hoursUntilReset: 18.0,
                models: ['claude-3-5-sonnet'],
              },
            ];
          },
        };
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            quotaClient: spyQuotaClient,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const quotas = await ky
            .get(`http://127.0.0.1:${started.port}/api/quota?refresh=1`)
            .json<QuotaSnapshot[]>();
          assert.equal(quotas.length, 1);
          assert.equal(quotas[0]?.poolId, 'claude');
          assert.equal(quotas[0]?.remainingFraction, 0.11);
          assert.equal(probes, 1);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/quota returns 401 AUTH_REQUIRED from stored state without probing', async () => {
      return withTempDir('web_test_quota_auth_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: new Date().toISOString(),
          lastProbeSource: 'cli',
          authRequired: true,
          pools: {},
        });

        let probes = 0;
        const spyQuotaClient: QuotaClient = {
          fetchQuota: async (): Promise<QuotaSnapshot[]> => {
            probes += 1;
            return [];
          },
        };
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            quotaClient: spyQuotaClient,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const res = await ky.get(`http://127.0.0.1:${started.port}/api/quota`, {
            throwHttpErrors: false,
          });
          assert.equal(res.status, 401);
          const body = await res.json<any>();
          assert.equal(body.code, 'AUTH_REQUIRED');
          assert.equal(probes, 0);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/quota probes when the sentry state has never completed one', async () => {
      return withTempDir('web_test_quota_unprobed_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        const sentryState = new SentryStateManager({ db: store.getDatabase() });

        let probes = 0;
        const spyQuotaClient: QuotaClient = {
          fetchQuota: async (): Promise<QuotaSnapshot[]> => {
            probes += 1;
            return [
              {
                poolId: 'gemini',
                poolGroup: 'gemini',
                displayName: 'Gemini Flash',
                remainingFraction: 0.44,
                resetTime: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
                hoursUntilReset: 6,
                models: ['gemini-3-8-flash'],
              },
            ];
          },
        };
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            quotaClient: spyQuotaClient,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const quotas = await ky
            .get(`http://127.0.0.1:${started.port}/api/quota`)
            .json<QuotaSnapshot[]>();
          assert.equal(quotas.length, 1);
          assert.equal(quotas[0]?.remainingFraction, 0.44);
          assert.equal(probes, 1);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/quota synthesizes snapshots from SentryStateManager when client is omitted', async () => {
      return withTempDir('web_test_quota_fallback_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: new Date().toISOString(),
          lastProbeSource: 'connect_rpc',
          pools: {
            claude: {
              resetTime: new Date(Date.now() + 20 * 3600 * 1000).toISOString(),
              remainingFraction: 0.85,
              firedMilestones: ['24h'],
              lastAlertSentAt: null,
            },
          },
        });

        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const quotas = await ky
            .get(`http://127.0.0.1:${started.port}/api/quota`)
            .json<QuotaSnapshot[]>();
          assert.equal(quotas.length, 1);
          assert.equal(quotas[0]?.poolId, 'claude');
          assert.equal(quotas[0]?.remainingFraction, 0.85);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/quota populates pool.models from the live model catalog', async () => {
      return withTempDir('web_test_quota_catalog_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        let server: http.Server | undefined;

        const liveModels = [
          { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
          { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
          { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
        ];
        const provider = new DynamicModelCatalog({
          execFileFn: async () => ({
            stdout: JSON.stringify({
              status: 'SUCCESS',
              command: { name: 'models', data: { models: liveModels } },
            }),
            stderr: '',
          }),
        });
        await provider.refreshModels();

        const mockQuotaClient: QuotaClient = {
          fetchQuota: async (): Promise<QuotaSnapshot[]> => [
            {
              poolId: 'gemini',
              poolGroup: 'gemini',
              displayName: 'Gemini Flash',
              remainingFraction: 0.7,
              resetTime: new Date(Date.now() + 6 * 3600 * 1000).toISOString(),
              hoursUntilReset: 6,
              models: ['Gemini Flash', 'Gemini Pro'],
            },
          ],
        };

        try {
          const started = await startWebServer({
            configStore: store,
            quotaClient: mockQuotaClient,
            modelCatalog: provider,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const quotas = await ky
            .get(`http://127.0.0.1:${started.port}/api/quota`)
            .json<QuotaSnapshot[]>();
          assert.equal(quotas.length, 1);
          assert.deepEqual(quotas[0]?.models, [
            'Gemini 3.8 Flash',
            'Gemini 4 Hydrogen',
            'Gemini 4 Argon',
          ]);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/alerts returns sentry alert state from SentryStateManager', async () => {
      return withTempDir('web_test_alerts_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: '2026-10-19T14:00:00.000Z',
          lastProbeSource: 'connect_rpc',
          pools: {
            gemini: {
              resetTime: '2026-10-20T00:00:00.000Z',
              remainingFraction: 0.45,
              firedMilestones: ['12h'],
              lastAlertSentAt: '2026-10-19T12:00:00.000Z',
            },
          },
        });

        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const alerts = await ky.get(`http://127.0.0.1:${started.port}/api/alerts`).json<any>();
          assert.equal(alerts.version, 1);
          assert.equal(alerts.lastProbeSource, 'connect_rpc');
          assert.deepEqual(alerts.pools.gemini.firedMilestones, ['12h']);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/alerts/early-reset/dismiss clears the early-reset notice and GET reflects it', async () => {
      return withTempDir('web_test_alerts_dismiss_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: '2026-10-19T14:00:00.000Z',
          lastProbeSource: 'connect_rpc',
          pools: {},
          earlyResetNotice: {
            detectedAt: '2026-10-19T13:30:00.000Z',
            pools: [
              {
                poolId: 'gemini',
                displayName: 'Gemini Argon',
                previousRemainingFraction: 0.2,
                remainingFraction: 0.95,
                previousResetTime: '2026-10-23T00:00:00.000Z',
                resetTime: '2026-10-23T00:00:00.000Z',
              },
            ],
          },
        });

        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          const base = `http://127.0.0.1:${started.port}`;

          const before = await ky.get(`${base}/api/alerts`).json<any>();
          assert.equal(before.earlyResetNotice.pools.length, 1);
          assert.equal(before.earlyResetNotice.pools[0].poolId, 'gemini');

          const res = await ky.post(`${base}/api/alerts/early-reset/dismiss`, { retry: 0 });
          assert.equal(res.status, 200);
          const body = await res.json<any>();
          assert.deepEqual(body, { success: true, dismissed: true, earlyResetNotice: null });

          const after = await ky.get(`${base}/api/alerts`).json<any>();
          assert.equal(after.earlyResetNotice, null);

          await assert.rejects(
            async () => {
              await ky.get(`${base}/api/alerts/early-reset/dismiss`, { retry: 0 });
            },
            (err: any) => err.response?.status === 405
          );
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });
  });

  describe('4. Configuration Store API', () => {
    it('GET /api/config returns resolved config and overrides', async () => {
      return withTempDir('web_test_config_get_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        store.setOverride('quotaAlertThresholdPercent', 35);
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const res = await ky.get(`http://127.0.0.1:${started.port}/api/config`).json<any>();
          assert.equal(res.resolved.quotaAlertThresholdPercent, 35);
          assert.equal(res.overrides.quotaAlertThresholdPercent, 35);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/config updates overrides in SQLite', async () => {
      return withWebServer('web_test_config_post_', { config: {} }, async ({ store, started }) => {
        const postRes = await ky
          .post(`http://127.0.0.1:${started.port}/api/config`, {
            json: { quotaCheckIntervalSeconds: 600 },
          })
          .json<any>();

        assert.equal(postRes.success, true);
        assert.equal(postRes.resolved.quotaCheckIntervalSeconds, 600);
        assert.equal(store.get('quotaCheckIntervalSeconds'), 600);
      });
    });

    it('POST /api/config supports { key, value } format', async () => {
      return withWebServer(
        'web_test_config_post_kv_',
        { config: {} },
        async ({ store, started }) => {
          const postRes = await ky
            .post(`http://127.0.0.1:${started.port}/api/config`, {
              json: { key: 'webUiPort', value: 8088 },
            })
            .json<any>();

          assert.equal(postRes.success, true);
          assert.equal(store.get('webUiPort'), 8088);
        }
      );
    });

    it('POST /api/config rejects empty body with 400 Bad Request', async () => {
      return withWebServer('web_test_config_empty_', { config: {} }, async ({ started }) => {
        await assert.rejects(
          async () => {
            await ky.post(`http://127.0.0.1:${started.port}/api/config`, {
              headers: { 'Content-Type': 'application/json' },
              body: '   ',
              retry: 0,
            });
          },
          (err: any) => err.response?.status === 400
        );
      });
    });

    it('POST /api/config applies { set, clear } in one atomic request', async () => {
      return withTempDir('web_test_config_envelope_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        store.setOverride('quotaAlertThresholdPercent', 35);
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const postRes = await ky
            .post(`http://127.0.0.1:${started.port}/api/config`, {
              json: {
                set: { quotaCheckIntervalSeconds: 300, logLevel: 'debug' },
                clear: ['quotaAlertThresholdPercent'],
              },
            })
            .json<any>();

          assert.equal(postRes.success, true);
          assert.equal(postRes.resolved.quotaCheckIntervalSeconds, 300);
          assert.equal(store.get('quotaCheckIntervalSeconds'), 300);
          assert.equal(store.get('logLevel'), 'debug');
          assert.deepEqual(postRes.cleared, ['quotaAlertThresholdPercent']);
          assert.equal(store.getAllOverrides().quotaAlertThresholdPercent, undefined);
          assert.equal(postRes.overrides.quotaAlertThresholdPercent, undefined);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/config rejects the whole envelope when any set key is invalid', async () => {
      return withWebServer(
        'web_test_config_envelope_atomic_',
        { config: {} },
        async ({ store, started }) => {
          await assert.rejects(
            async () => {
              await ky.post(`http://127.0.0.1:${started.port}/api/config`, {
                json: { set: { quotaCheckIntervalSeconds: 300, notARealKey: true } },
                retry: 0,
              });
            },
            (err: any) => err.response?.status === 400
          );

          assert.equal(store.getAllOverrides().quotaCheckIntervalSeconds, undefined);
          assert.equal(store.get('quotaCheckIntervalSeconds'), 60);

          await assert.rejects(
            async () => {
              await ky.post(`http://127.0.0.1:${started.port}/api/config`, {
                json: { clear: ['notARealKey'] },
                retry: 0,
              });
            },
            (err: any) => err.response?.status === 400
          );
        }
      );
    });

    it('POST /api/config keeps a masked secret in `set` and deletes a secret in `clear`', async () => {
      return withTempDir('web_test_config_envelope_secret_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        store.setOverride('discordToken', 'stored-discord-token');
        store.setOverride('webhookSecret', 'stored-hmac-secret');
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const postRes = await ky
            .post(`http://127.0.0.1:${started.port}/api/config`, {
              json: { set: { discordToken: '••••••••' }, clear: ['webhookSecret'] },
            })
            .json<any>();

          assert.equal(store.getAllOverrides().discordToken, 'stored-discord-token');
          assert.equal(store.getAllOverrides().webhookSecret, undefined);
          assert.deepEqual(postRes.cleared, ['webhookSecret']);
          assert.equal(postRes.secretsMeta.discordToken.isSet, true);
          assert.equal(postRes.secretsMeta.webhookSecret.isSet, false);
          assert.equal(postRes.overrides.discordToken, '••••••••');
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('refuses an unparseable allowedIpRanges entry instead of locking every client out', async () => {
      return withWebServer('web_config_ranges_', { config: {} }, async ({ store, port }) => {
        const base = `http://127.0.0.1:${port}`;
        const cases: Array<[string, string[]]> = [
          ['allowedIpRanges', ['10.0.0.0-10.0.0.9']],
          ['allowedIpRanges', ['127.0.0.1/33']],
          ['allowedIpRanges', ['not-an-ip']],
          ['trustedProxyRanges', ['loopback only']],
        ];
        for (const [key, ranges] of cases) {
          const res = await ky.post(`${base}/api/config`, {
            json: { [key]: ranges },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 400, `${key}=${JSON.stringify(ranges)}`);
          const body = await res.json<{ error?: string }>();
          assert.match(String(body.error), /not a valid IP or CIDR/);
        }
        assert.equal('allowedIpRanges' in store.getAllOverrides(), false);
        assert.equal('trustedProxyRanges' in store.getAllOverrides(), false);

        const ok = await ky.post(`${base}/api/config`, {
          json: { allowedIpRanges: ['127.0.0.0/8', '::1/128'] },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(ok.status, 200);

        const health = await ky.get(`${base}/api/health`, { retry: 0, throwHttpErrors: false });
        assert.equal(health.status, 200);
      });
    });

    it('GET /api/config masks githubToken and reports it as set', async () => {
      return withTempDir('web_test_config_github_token_mask_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        store.setOverride('githubToken', 'ghp_plaintext_never_returned');
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const res = await ky.get(`http://127.0.0.1:${started.port}/api/config`).json<any>();

          assert.equal(res.resolved.githubToken, '••••••••');
          assert.equal(res.overrides.githubToken, '••••••••');
          assert.equal(res.secretsMeta.githubToken.isSet, true);
          assert.equal(
            JSON.stringify(res).includes('ghp_plaintext_never_returned'),
            false,
            'the plaintext token must never reach the client'
          );
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/config rejects malformed JSON with 400 Bad Request', async () => {
      return withWebServer('web_test_config_malformed_', { config: {} }, async ({ started }) => {
        await assert.rejects(
          async () => {
            await ky.post(`http://127.0.0.1:${started.port}/api/config`, {
              headers: { 'Content-Type': 'application/json' },
              body: '{"invalid": json syntax}',
              retry: 0,
            });
          },
          (err: any) => err.response?.status === 400
        );
      });
    });

    it('DELETE /api/config/:key deletes override and restores default/env', async () => {
      return withTempDir('web_test_config_delete_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        store.setOverride('quotaAlertThresholdPercent', 45);
        assert.equal(store.get('quotaAlertThresholdPercent'), 45);
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const delRes = await ky
            .delete(`http://127.0.0.1:${started.port}/api/config/quotaAlertThresholdPercent`)
            .json<any>();
          assert.equal(delRes.success, true);
          assert.equal(store.get('quotaAlertThresholdPercent'), 25);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/config reconciles routine and backlog references on repository rename and removal', async () => {
      return withTempDir('web_test_config_repo_reconcile_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        store.setOverride('repositories', [
          { id: 'repo-a', name: 'repo-a', path: '/repos/a', defaultBranch: 'main' },
          { id: 'repo-b', name: 'repo-b', path: '/repos/b', defaultBranch: 'main' },
        ]);
        const queue = new TaskQueue(store.getDatabase());
        const kept = queue.createRoutineTask({
          title: 'Keeps A and B',
          prompt: 'p',
          repositoryIds: ['repo-a', 'repo-b'],
          repoStrategy: 'parallel',
        });
        const emptied = queue.createRoutineTask({
          title: 'Only B',
          prompt: 'p',
          repositoryIds: ['repo-b'],
          repoStrategy: 'first_only',
        });
        const renamedItem = queue.createBacklogTask({
          title: 'On A',
          prompt: 'p',
          repositoryId: 'repo-a',
        });
        const removedItem = queue.createBacklogTask({
          title: 'On B',
          prompt: 'p',
          repositoryId: 'repo-b',
        });
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const res = await ky
            .post(`http://127.0.0.1:${started.port}/api/config`, {
              json: {
                repositories: [
                  { id: 'repo-a2', name: 'repo-a2', path: '/repos/a', defaultBranch: 'main' },
                ],
              },
            })
            .json<any>();

          assert.equal(res.success, true);
          assert.equal(res.warnings.length, 3);
          assert.match(res.warnings[0], /2 routine\(s\) and 1 backlog item\(s\)/);
          assert.match(res.warnings[1], new RegExp(`Routine #${emptied.taskNumber}`));
          assert.match(res.warnings[2], new RegExp(`Backlog item #${removedItem.taskNumber}`));

          const keptAfter = queue.getRoutineTask(kept.id)!;
          assert.deepEqual(keptAfter.repositoryIds, ['repo-a2']);
          assert.equal(keptAfter.repositoryId, 'repo-a2');
          const emptiedAfter = queue.getRoutineTask(emptied.id)!;
          assert.deepEqual(emptiedAfter.repositoryIds, []);
          assert.equal(emptiedAfter.enabled, false);
          assert.equal(queue.getBacklogTask(renamedItem.id)!.repositoryId, 'repo-a2');
          const canceled = queue.getBacklogTask(removedItem.id)!;
          assert.equal(canceled.status, 'canceled');
          assert.match(String(canceled.lastError), /removed from configuration/);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('planRepositoryReconciliation matches renames by path or clone URL and flags removals', () => {
      const prev = [
        { id: 'alpha', name: 'a', path: '/repos/alpha', defaultBranch: 'main' },
        { id: 'beta', name: 'b', path: '/repos/beta', defaultBranch: 'main' },
        {
          id: 'gamma',
          name: 'g',
          path: '/repos/gamma',
          cloneUrl: 'https://github.com/test-owner/gamma.git',
          defaultBranch: 'main',
        },
        { id: 'delta', name: 'd', path: '/repos/delta', defaultBranch: 'main' },
      ];
      const next = [
        { id: 'beta', name: 'b', path: '/repos/beta', defaultBranch: 'main' },
        { id: 'alpha2', name: 'a2', path: '/repos/alpha', defaultBranch: 'main' },
        {
          id: 'gamma2',
          name: 'g2',
          path: '/repos/elsewhere',
          cloneUrl: 'https://github.com/test-owner/gamma.git',
          defaultBranch: 'main',
        },
      ];
      assert.deepEqual(planRepositoryReconciliation(prev, next), {
        renames: [
          { from: 'alpha', to: 'alpha2' },
          { from: 'gamma', to: 'gamma2' },
        ],
        removed: ['delta'],
      });
    });

    it('planRepositoryReconciliation claims distinct candidates and ignores absent clone URLs', () => {
      const base = { name: 'repo', defaultBranch: 'main' };
      const prev = [
        { ...base, id: 'p1', path: '/repos/shared' },
        {
          ...base,
          id: 'p2',
          path: '/repos/shared',
          cloneUrl: 'https://github.com/test-owner/two.git',
        },
        { ...base, id: 'p3', path: '/repos/dup' },
        { ...base, id: 'p4', path: '/repos/dup' },
        { ...base, id: 'p5', path: '/repos/old5' },
        { ...base, id: 'p6', path: '/repos/old6', cloneUrl: '' },
      ];
      const next = [
        { ...base, id: 'a1', path: '/repos/shared' },
        {
          ...base,
          id: 'a2',
          path: '/repos/other',
          cloneUrl: 'https://github.com/test-owner/two.git',
        },
        { ...base, id: 'a3', path: '/repos/dup' },
        { ...base, id: 'a4', path: '/repos/dup' },
        { ...base, id: 'a5', path: '/repos/new5' },
        { ...base, id: 'a6', path: '/repos/new6', cloneUrl: '' },
      ];
      assert.deepEqual(planRepositoryReconciliation(prev, next), {
        renames: [
          { from: 'p1', to: 'a1' },
          { from: 'p2', to: 'a2' },
          { from: 'p3', to: 'a3' },
          { from: 'p4', to: 'a4' },
        ],
        removed: ['p5', 'p6'],
      });
    });

    it('DELETE /api/config/:key rejects unknown and prototype keys with 400', async () => {
      return withTempDir('web_test_config_delete_guard_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        store.setOverride('quotaAlertThresholdPercent', 45);
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          const base = `http://127.0.0.1:${started.port}`;

          for (const key of ['notAConfigKey', '__proto__', 'constructor']) {
            const res = await ky.delete(`${base}/api/config/${key}`, {
              retry: 0,
              throwHttpErrors: false,
            });
            assert.equal(res.status, 400, `${key} must never reach the settings store`);
          }

          for (const payload of [
            { key: '__proto__', value: 'x' },
            { notAConfigKey: 'x' },
            { notAConfigKey: '********' },
          ]) {
            const res = await ky.post(`${base}/api/config`, {
              json: payload,
              retry: 0,
              throwHttpErrors: false,
            });
            assert.equal(res.status, 400, `${JSON.stringify(payload)} must be rejected`);
          }

          assert.equal(store.get('quotaAlertThresholdPercent'), 45);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('enforces timing-safe Bearer auth when WEB_UI_AUTH_TOKEN is configured and localhost exemption is disabled', async () => {
      return withWebServer(
        'web_test_bearer_auth_',
        {
          config: {
            webUiAuthToken: 'secret-auth-token-12345',
            webUiAuthExemptLocalhost: false,
          },
        },
        async ({ store, started }) => {
          const health = await ky.get(`http://127.0.0.1:${started.port}/api/health`).json<any>();
          assert.equal(health.authRequired, true);

          await assert.rejects(
            async () => {
              await ky.post(`http://127.0.0.1:${started.port}/api/config`, {
                json: { logLevel: 'info' },
                retry: 0,
              });
            },
            (err: any) => err.response?.status === 401
          );

          await assert.rejects(
            async () => {
              await ky.post(`http://127.0.0.1:${started.port}/api/config`, {
                headers: { Authorization: 'Bearer wrong-token' },
                json: { logLevel: 'info' },
                retry: 0,
              });
            },
            (err: any) => err.response?.status === 401
          );

          const successRes = await ky
            .post(`http://127.0.0.1:${started.port}/api/config`, {
              headers: { Authorization: 'Bearer secret-auth-token-12345' },
              json: { logLevel: 'info' },
              retry: 0,
            })
            .json<any>();
          assert.equal(successRes.success, true);
          assert.equal(store.get('logLevel'), 'info');
        }
      );
    });

    it('exempts localhost from auth by default when WEB_UI_AUTH_TOKEN is configured', async () => {
      return withWebServer(
        'web_test_bearer_auth_localhost_',
        {
          config: {
            webUiAuthToken: 'secret-auth-token-12345',
          },
        },
        async ({ started }) => {
          const health = await ky.get(`http://127.0.0.1:${started.port}/api/health`).json<any>();
          assert.equal(health.authRequired, false);

          const res = await ky.get(`http://127.0.0.1:${started.port}/api/config`).json<any>();
          assert.ok(res.resolved);
        }
      );
    });

    it('enforces application-native IP whitelist when allowedIpRanges is configured', async () => {
      return withWebServer(
        'web_test_ip_whitelist_',
        {
          config: {},
        },
        async ({ store, started }) => {
          store.set('allowedIpRanges', ['10.0.0.1']);
          await assert.rejects(
            async () => {
              await ky.get(`http://127.0.0.1:${started.port}/api/health`, { retry: 0 });
            },
            (err: any) => err.response?.status === 403
          );

          store.set('allowedIpRanges', ['127.0.0.1']);
          const res = await ky
            .get(`http://127.0.0.1:${started.port}/api/health`, { retry: 0 })
            .json<any>();
          assert.equal(res.status, 'ok');
        }
      );
    });

    it('evaluates the allowlist against the configured TRUSTED_PROXY_HEADER only', async () => {
      return withTempDir('web_test_proxy_header_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          trustedProxies: true,
          allowedIpRanges: ['198.51.100.42'],
        });
        let server: http.Server | undefined;
        let startedPort = 0;
        const statusWith = async (headers: Record<string, string>): Promise<number> => {
          const res = await ky.get(`http://127.0.0.1:${startedPort}/api/health`, {
            headers,
            retry: 0,
            throwHttpErrors: false,
          });
          return res.status;
        };

        try {
          const started = await startWebServer({ configStore: store, host: '127.0.0.1', port: 0 });
          server = started.server;
          startedPort = started.port;
          const forgedCloudflare = { 'cf-connecting-ip': '198.51.100.42' };

          assert.equal(await statusWith(forgedCloudflare), 403);
          assert.equal(await statusWith({ 'x-forwarded-for': '198.51.100.42' }), 200);

          store.set('trustedProxyHeader', 'cf-connecting-ip');
          assert.equal(await statusWith(forgedCloudflare), 200);
          assert.equal(await statusWith({ 'x-forwarded-for': '198.51.100.42' }), 403);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });
  });

  describe('5. Task Dispatch Endpoint', () => {
    it('POST /api/dispatch reports disabled in alerting-only mode', async () => {
      return withWebServer('web_test_dispatch_', { config: {} }, async ({ started }) => {
        const res = await ky
          .post(`http://127.0.0.1:${started.port}/api/dispatch`, {
            json: {
              repositoryId: 'agylity',
              prompt: 'Run security audit',
              requestedBy: 'admin',
            },
            retry: 0,
            throwHttpErrors: false,
          })
          .json<any>();

        assert.equal(res.success, false);
        assert.ok(res.error?.includes('disabled'));
      });
    });

    it('refuses a dispatch whose quota telemetry cannot be read', async () => {
      return withWebServer(
        'web_test_dispatch_telemetry_',
        {
          config: {
            coordinatorEnabled: true,
          },
        },
        async ({ started }) => {
          const res = await ky
            .post(`http://127.0.0.1:${started.port}/api/dispatch`, {
              json: {
                repositoryId: 'agylity',
                prompt: 'Run security audit',
                requestedBy: 'admin',
              },
              retry: 0,
              throwHttpErrors: false,
            })
            .json<any>();

          assert.equal(res.success, false);
          assert.equal(res.code, 'TELEMETRY_UNAVAILABLE');
        }
      );
    });

    it('POST /api/dispatch rejects missing repositoryId with 400', async () => {
      return withWebServer('web_test_dispatch_bad_', { config: {} }, async ({ started }) => {
        await assert.rejects(
          async () => {
            await ky.post(`http://127.0.0.1:${started.port}/api/dispatch`, {
              json: { prompt: 'Missing repo' },
              retry: 0,
            });
          },
          (err: any) => err.response?.status === 400
        );
      });
    });

    it('POST /api/dispatch rejects an unparseable scheduleMode instead of coercing it to immediate', async () => {
      return withTempDir('web_test_dispatch_schedule_mode_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          defaultDispatchModel: 'gemini-4-hydrogen',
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
          const base = `http://127.0.0.1:${port}`;
          const post = (extra: Record<string, unknown>) =>
            ky.post(`${base}/api/dispatch`, {
              json: { repositoryId: 'agylity', prompt: 'Schedule mode contract', ...extra } as any,
              retry: 0,
              throwHttpErrors: false,
            });
          const storedMode = async (taskId: string) =>
            (await ky.get(`${base}/api/tasks/${taskId}`, { retry: 0 }).json<any>()).scheduleMode;

          const rejected = await post({ scheduleMode: 'pre-reset' });
          assert.equal(rejected.status, 400);
          const rejectedBody = await rejected.json<{ error?: string }>();
          assert.equal(typeof rejectedBody.error, 'string');

          const listed = await ky.get(`${base}/api/tasks`, { retry: 0 }).json<any>();
          assert.equal(listed.total, 0, 'a rejected scheduleMode must not create a task row');

          const preReset = await post({ scheduleMode: 'pre_reset' });
          assert.equal(preReset.status, 200);
          const preResetBody = (await preReset.json()) as any;
          assert.equal(preResetBody.success, true);
          assert.equal(await storedMode(preResetBody.taskId), 'pre_reset');

          const omitted = await post({});
          assert.equal(omitted.status, 200);
          const omittedBody = (await omitted.json()) as any;
          assert.equal(omittedBody.success, true);
          assert.equal(await storedMode(omittedBody.taskId), 'immediate');
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/dispatch validates the cascade: empty or unknown hops 400, an unknown effort clamps', async () => {
      return withTempDir('web_test_dispatch_cascade_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          defaultDispatchModel: 'gemini-4-hydrogen',
          defaultDispatchEffort: 'medium',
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
            claude: {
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
          const base = `http://127.0.0.1:${port}`;
          const post = (cascade: unknown) =>
            ky.post(`${base}/api/dispatch`, {
              json: {
                repositoryId: 'agylity',
                prompt: 'Cascade contract',
                cascade: cascade as any,
              },
              retry: 0,
              throwHttpErrors: false,
            });

          for (const [label, cascade] of [
            ['an empty cascade', []],
            ['an unknown model', [{ model: 'gemini-9-turbo', effort: 'low' }]],
            ['a hop with no model', [{ effort: 'low' }]],
            ['a hop that is not an object', ['gemini-4-hydrogen']],
            ['a bare string instead of a list', 'gemini-4-hydrogen'],
          ] as Array<[string, unknown]>) {
            const res = await post(cascade);
            assert.equal(res.status, 400, `${label} must be a 400, got ${res.status}`);
            const body = await res.json<{ error?: string }>();
            assert.equal(typeof body.error, 'string', `${label} must explain the rejection`);
          }

          // An unknown effort clamps to the model's default ('medium' for hydrogen).
          const clamped = await post([{ model: 'gemini-4-hydrogen', effort: 'ultra' }]);
          assert.equal(clamped.status, 200);
          const clampedBody = (await clamped.json()) as any;
          assert.equal(clampedBody.success, true);
          const fetchedClamped = await ky
            .get(`${base}/api/tasks/${clampedBody.taskId}`, { retry: 0 })
            .json<any>();
          assert.equal(fetchedClamped.model, 'gemini-4-hydrogen');
          assert.equal(fetchedClamped.effort, 'medium');

          const first = await post([
            { model: 'gemini-4-hydrogen', effort: 'low' },
            { model: 'claude-sonnet-5-5', effort: 'high' },
          ]);
          assert.equal(first.status, 200);
          const firstBody = (await first.json()) as any;
          assert.equal(firstBody.success, true);
          assert.equal(firstBody.model, 'gemini-4-hydrogen');
          const fetchedFirst = await ky
            .get(`${base}/api/tasks/${firstBody.taskId}`, { retry: 0 })
            .json<any>();
          assert.equal(fetchedFirst.effort, 'low');
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/dispatch blocks execution when quota headroom is below safety floor without allowOverage', async () => {
      return withTempDir('web_test_dispatch_overage_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          minDispatchHeadroomPercent: 15,
        });
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: new Date().toISOString(),
          lastProbeSource: 'connect_rpc',
          pools: {
            flash: {
              resetTime: new Date(Date.now() + 3600000).toISOString(),
              remainingFraction: 0.08,
              firedMilestones: ['1h'],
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
          await assert.rejects(
            async () => {
              await ky.post(`http://127.0.0.1:${port}/api/dispatch`, {
                json: { repositoryId: 'agylity', prompt: 'Continue work' },
                retry: 0,
              });
            },
            (err: any) => {
              assert.equal(err.response?.status, 400);
              return true;
            }
          );

          // allowOverage bypasses the safety floor; alerting-only mode still reports disabled.
          const res = await ky
            .post(`http://127.0.0.1:${port}/api/dispatch`, {
              json: { repositoryId: 'agylity', prompt: 'Continue work', allowOverage: true },
              retry: 0,
              throwHttpErrors: false,
            })
            .json<any>();

          assert.equal(res.success, false);
          assert.ok(res.error?.includes('alerting-only mode'));
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/notify/test sends test notification through active notifier', async () => {
      return withTempDir('web_test_notify_test_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          notificationChannel: 'webhook',
        });

        let alertReceived = false;
        const mockNotifier: any = {
          channelName: 'mock',
          initialize: async () => {},
          notifyQuotaAlert: async () => {
            alertReceived = true;
          },
          notifyDispatchStatus: async () => {},
          shutdown: async () => {},
        };

        const { server, port } = await startWebServer({
          configStore: store,
          notifier: mockNotifier,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const res = await ky
            .post(`http://127.0.0.1:${port}/api/notify/test`, { retry: 0 })
            .json<any>();
          assert.equal(res.success, true);
          assert.equal(res.channel, 'webhook');
          assert.equal(alertReceived, true);
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/notify/test rejects malformed JSON without sending a test notification', async () => {
      return withTempDir('web_notify_malformed_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          notificationChannel: 'webhook',
        });
        let sent = false;
        const mockNotifier: any = {
          channelName: 'mock',
          initialize: async () => {},
          testNotification: async () => {
            sent = true;
            return { success: true, message: 'sent' };
          },
          shutdown: async () => {},
        };
        const { server, port } = await startWebServer({
          configStore: store,
          notifier: mockNotifier,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const res = await ky.post(`http://127.0.0.1:${port}/api/notify/test`, {
            body: '{ not valid json',
            headers: { 'Content-Type': 'application/json' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 400);
          assert.equal(sent, false, 'a malformed body must never reach the notifier');
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/notify/test executes ephemeral test with unsaved draft webhook destination', async () => {
      return withTempDir('web_ephemeral_webhook_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          notificationChannel: 'none',
        });

        let receivedBody: any = null;
        const hookServer = http.createServer((req, res) => {
          let body = '';
          req.on('data', (c) => (body += c));
          req.on('end', () => {
            receivedBody = JSON.parse(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          });
        });

        await new Promise<void>((r) => hookServer.listen(0, '127.0.0.1', () => r()));
        const hookPort = (hookServer.address() as { port: number }).port;

        const { server, port } = await startWebServer({
          configStore: store,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const res = await ky
            .post(`http://127.0.0.1:${port}/api/notify/test`, {
              json: {
                destination: {
                  id: 'ephemeral-hook',
                  type: 'webhook',
                  label: 'Ephemeral Hook',
                  enabled: true,
                  pingOwner: false,
                  config: { url: `http://127.0.0.1:${hookPort}/ephemeral-hook` },
                },
              },
              retry: 0,
            })
            .json<any>();

          assert.equal(res.success, true);
          assert.equal(res.channel, 'webhook:ephemeral-hook');
          assert.ok(res.message.includes('Webhook ping delivered successfully'));
          assert.equal(receivedBody?.event, 'test_ping');
          assert.ok(receivedBody?.content);
        } finally {
          await closeWebServer(server);

          await new Promise<void>((r) => hookServer.close(() => r()));

          store.close();
        }
      });
    });
  });

  describe('5b. Notification destination instances', () => {
    it('masks each destination secret and reports it under destinationsMeta', async () => {
      return withTempDir('web_dest_mask_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        store.setOverride('destinations', [
          {
            id: 'discord-a',
            type: 'discord',
            label: 'Discord Bot',
            enabled: true,
            pingOwner: true,
            config: { token: 'bot-token', channelId: '4242' },
          },
          {
            id: 'hook-b',
            type: 'webhook',
            label: 'Hook',
            enabled: true,
            pingOwner: false,
            config: { url: 'https://hooks.test/a/secret', secret: 'hmac' },
          },
        ]);

        const { server, port } = await startWebServer({
          configStore: store,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const view = await ky
            .get(`http://127.0.0.1:${port}/api/config`, { retry: 0 })
            .json<any>();
          const discord = view.resolved.destinations.find((d: any) => d.id === 'discord-a');
          const hook = view.resolved.destinations.find((d: any) => d.id === 'hook-b');
          assert.equal(discord.config.token, '••••••••');
          assert.equal(discord.config.channelId, '4242');
          assert.equal(hook.config.url, '••••••••');
          assert.equal(hook.config.secret, '••••••••');
          assert.equal(view.destinationsMeta['discord-a'].token.isSet, true);
          assert.equal(view.destinationsMeta['hook-b'].secret.isSet, true);
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('preserves a stored destination secret when the masked view is saved back', async () => {
      return withTempDir('web_dest_merge_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        store.setOverride('destinations', [
          {
            id: 'discord-a',
            type: 'discord',
            label: 'Discord Bot',
            enabled: true,
            pingOwner: true,
            config: { token: 'bot-token', channelId: '111' },
          },
        ]);

        const { server, port } = await startWebServer({
          configStore: store,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const view = await ky
            .get(`http://127.0.0.1:${port}/api/config`, { retry: 0 })
            .json<any>();
          const masked = view.resolved.destinations;
          masked[0].config.channelId = '222';

          await ky
            .post(`http://127.0.0.1:${port}/api/config`, {
              json: { destinations: masked },
              retry: 0,
            })
            .json<any>();

          const after = store.resolveConfig().destinations[0];
          assert.equal(after?.config.token, 'bot-token');
          assert.equal(after?.config.channelId, '222');
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('tests a stored destination by id without touching the persisted instances', async () => {
      return withTempDir('web_dest_test_id_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});

        let received = 0;
        const hookServer = http.createServer((req, res) => {
          received += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          req.resume();
        });
        await new Promise<void>((r) => hookServer.listen(0, '127.0.0.1', () => r()));
        const hookPort = (hookServer.address() as { port: number }).port;

        store.setOverride('destinations', [
          {
            id: 'hook-1',
            type: 'webhook',
            label: 'Hook',
            enabled: true,
            pingOwner: false,
            config: { url: `http://127.0.0.1:${hookPort}/deliver` },
          },
        ]);
        const before = JSON.stringify(store.getAllOverrides().destinations);

        const { server, port } = await startWebServer({
          configStore: store,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const res = await ky
            .post(`http://127.0.0.1:${port}/api/notify/test`, {
              json: { destinationId: 'hook-1' },
              retry: 0,
            })
            .json<any>();
          assert.equal(res.success, true);
          assert.equal(res.channel, 'webhook:hook-1');
          assert.equal(received, 1);
          assert.equal(JSON.stringify(store.getAllOverrides().destinations), before);
        } finally {
          await closeWebServer(server);

          await new Promise<void>((r) => hookServer.close(() => r()));

          store.close();
        }
      });
    });

    it('tests a draft destination payload without persisting it', async () => {
      return withTempDir('web_dest_draft_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});

        let received = 0;
        const hookServer = http.createServer((req, res) => {
          received += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          req.resume();
        });
        await new Promise<void>((r) => hookServer.listen(0, '127.0.0.1', () => r()));
        const hookPort = (hookServer.address() as { port: number }).port;

        const { server, port } = await startWebServer({
          configStore: store,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const res = await ky
            .post(`http://127.0.0.1:${port}/api/notify/test`, {
              json: {
                destination: {
                  id: 'draft-1',
                  type: 'webhook',
                  label: 'Draft',
                  enabled: true,
                  pingOwner: false,
                  config: { url: `http://127.0.0.1:${hookPort}/draft` },
                },
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(res.success, true);
          assert.equal(res.channel, 'webhook:draft-1');
          assert.equal(received, 1);
          assert.equal(store.getAllOverrides().destinations, undefined);
        } finally {
          await closeWebServer(server);

          await new Promise<void>((r) => hookServer.close(() => r()));

          store.close();
        }
      });
    });
  });

  describe('5c. Env-seeded and draft destinations', () => {
    it('keeps env-seeded secrets when the masked list is saved from the UI', async () => {
      return withWebServer(
        'web_dest_env_seed_',
        {
          config: {
            notificationChannels: ['webhook'],
            notificationWebhookUrl: 'https://env.test/hook',
            webhookSecret: 'env-secret',
          } as any,
        },
        async ({ store, port }) => {
          const view = await ky
            .get(`http://127.0.0.1:${port}/api/config`, { retry: 0 })
            .json<any>();
          const list = view.resolved.destinations;
          assert.equal(list.length, 1);
          assert.equal(list[0].id, 'webhook-seed');
          assert.equal(list[0].config.url, '••••••••');
          assert.equal(list[0].config.secret, '••••••••');

          list[0].label = 'Renamed hook';
          await ky
            .post(`http://127.0.0.1:${port}/api/config`, {
              json: { destinations: list },
              retry: 0,
            })
            .json<any>();

          const after = store.resolveConfig().destinations[0];
          assert.equal(after?.label, 'Renamed hook');
          assert.equal(after?.config.url, 'https://env.test/hook');
          assert.equal(after?.config.secret, 'env-secret');
        }
      );
    });

    it('rejects an invalid draft destination with 400 instead of 500', async () => {
      return withWebServer('web_dest_invalid_draft_', { config: {} }, async ({ port }) => {
        const res = await ky.post(`http://127.0.0.1:${port}/api/notify/test`, {
          json: {
            destination: {
              id: '',
              type: 'webhook',
              label: '',
              enabled: true,
              pingOwner: false,
              config: {},
            },
          },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(res.status, 400);
        const body = await res.json<any>();
        assert.equal(body.success, false);
        assert.equal(body.channel, 'draft');
        assert.ok(String(body.message).includes('Invalid notification destination'));
      });
    });

    it('resolves a masked secret in a draft from the stored destination', async () => {
      return withTempDir('web_dest_draft_mask_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});

        let received = 0;
        const hookServer = http.createServer((req, res) => {
          received += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          req.resume();
        });
        await new Promise<void>((r) => hookServer.listen(0, '127.0.0.1', () => r()));
        const hookPort = (hookServer.address() as { port: number }).port;

        store.setOverride('destinations', [
          {
            id: 'hook-1',
            type: 'webhook',
            label: 'Hook',
            enabled: true,
            pingOwner: false,
            config: { url: `http://127.0.0.1:${hookPort}/stored` },
          },
        ]);
        const before = JSON.stringify(store.getAllOverrides().destinations);

        const { server, port } = await startWebServer({
          configStore: store,
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const res = await ky
            .post(`http://127.0.0.1:${port}/api/notify/test`, {
              json: {
                destination: {
                  id: 'hook-1',
                  type: 'webhook',
                  label: 'Edited',
                  enabled: true,
                  pingOwner: false,
                  config: { url: '••••••••' },
                },
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(res.success, true);
          assert.equal(res.channel, 'webhook:hook-1');
          assert.equal(received, 1);
          assert.equal(JSON.stringify(store.getAllOverrides().destinations), before);
        } finally {
          await closeWebServer(server);

          await new Promise<void>((r) => hookServer.close(() => r()));

          store.close();
        }
      });
    });
  });

  describe('6. Route Guards (404 & 405)', () => {
    it('hands unknown client routes to the app and 404s unknown assets', async () => {
      return withWebServer('web_test_404_', { config: {} }, async ({ started }) => {
        const shell = await ky.get(`http://127.0.0.1:${started.port}/unknown/path/here`, {
          retry: 0,
          throwHttpErrors: false,
        });
        assert.notEqual(shell.status, 404);

        await assert.rejects(
          async () => {
            await ky.get(`http://127.0.0.1:${started.port}/unknown/asset.js`, { retry: 0 });
          },
          (err: any) => err.response?.status === 404
        );
      });
    });

    it('rejects a malformed path segment with 400 rather than crashing', async () => {
      return withWebServer('web_test_badseg_', { config: {} }, async ({ started }) => {
        // A bare '%' is not a valid escape; decodeURIComponent throws on it.
        const res = await ky.post(`http://127.0.0.1:${started.port}/api/tasks/%/cancel`, {
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(res.status, 400);
      });
    });

    it('returns 405 Method Not Allowed for unsupported verbs on valid routes', async () => {
      return withWebServer('web_test_405_', { config: {} }, async ({ started }) => {
        await assert.rejects(
          async () => {
            await ky.delete(`http://127.0.0.1:${started.port}/api/config`, { retry: 0 });
          },
          (err: any) => err.response?.status === 405
        );

        await assert.rejects(
          async () => {
            await ky.post(`http://127.0.0.1:${started.port}/`, { json: {}, retry: 0 });
          },
          (err: any) => err.response?.status === 405
        );

        await assert.rejects(
          async () => {
            await ky.get(`http://127.0.0.1:${started.port}/api/dispatch`, { retry: 0 });
          },
          (err: any) => err.response?.status === 405
        );

        await assert.rejects(
          async () => {
            await ky.delete(`http://127.0.0.1:${started.port}/api/quota`, { retry: 0 });
          },
          (err: any) => err.response?.status === 405
        );
      });
    });
  });

  describe('8. HTTP Body Bounding & Payload Protection', () => {
    it('POST /api/config rejects bodies exceeding 64 KB with HTTP 413', async () => {
      return withWebServer('web_test_413_config_', { config: {} }, async ({ started }) => {
        const oversizedPayload = JSON.stringify({
          largeData: 'x'.repeat(65 * 1024),
        });

        await assert.rejects(
          () =>
            ky.post(`http://127.0.0.1:${started.port}/api/config`, {
              body: oversizedPayload,
              headers: { 'Content-Type': 'application/json' },
              retry: 0,
            }),
          (err: any) => {
            assert.equal(err.response?.status, 413);
            return true;
          }
        );
      });
    });

    it('POST /api/notify/test rejects bodies exceeding 64 KB with HTTP 413 (not 500)', async () => {
      return withWebServer('web_test_413_notify_', { config: {} }, async ({ started }) => {
        const oversizedPayload = JSON.stringify({
          channel: 'console',
          padding: 'x'.repeat(65 * 1024),
        });

        await assert.rejects(
          () =>
            ky.post(`http://127.0.0.1:${started.port}/api/notify/test`, {
              body: oversizedPayload,
              headers: { 'Content-Type': 'application/json' },
              retry: 0,
            }),
          (err: any) => {
            assert.equal(err.response?.status, 413);
            return true;
          }
        );
      });
    });

    it('streaming chunked body exceeding 64 KB cleanly receives HTTP 413 without socket reset', async () => {
      return withWebServer('web_test_413_streaming_', { config: {} }, async ({ started }) => {
        const responsePromise = new Promise<{
          statusCode: number;
          headers: http.IncomingHttpHeaders;
          body: string;
        }>((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port: started.port,
              path: '/api/config',
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Transfer-Encoding': 'chunked',
              },
            },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                body += chunk;
              });
              res.on('end', () => {
                resolve({
                  statusCode: res.statusCode ?? 0,
                  headers: res.headers,
                  body,
                });
              });
            }
          );

          req.on('error', (err) => {
            reject(err);
          });

          const chunk = Buffer.alloc(16 * 1024, 'a');
          let chunksSent = 0;
          const totalChunks = 8;

          const sendNext = () => {
            if (req.destroyed) return;
            while (chunksSent < totalChunks) {
              chunksSent++;
              const canContinue = req.write(chunk);
              if (!canContinue && chunksSent < totalChunks) {
                req.once('drain', sendNext);
                return;
              }
            }
            req.end();
          };

          sendNext();
        });

        const result = await responsePromise;
        assert.equal(result.statusCode, 413);
        assert.ok(result.headers['content-type']?.includes('application/json'));
        const parsed = JSON.parse(result.body);
        assert.equal(parsed.error, 'Payload Too Large');
        assert.ok(parsed.message.includes('65536 bytes'));
      });
    });
  });

  describe('9. Hardened Security & Edge Protection', () => {
    it('sets standard security headers on API responses', async () => {
      return withWebServer('web_test_sec_headers_', { config: {} }, async ({ started }) => {
        const res = await ky.get(`http://127.0.0.1:${started.port}/api/health`);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      });
    });

    it('locks down all API routes (including quota and models) when webUiAuthToken is set', async () => {
      return withTempDir('web_test_token_lockdown_', async (dir) => {
        const secretToken = 'super_secret_test_token_42';
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          webUiAuthToken: secretToken,
          webUiAuthExemptLocalhost: false,
        });
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const healthRes = await ky.get(`http://127.0.0.1:${started.port}/api/health`);
          assert.equal(healthRes.status, 200);
          const healthData: any = await healthRes.json();
          assert.equal(healthData.authRequired, true);

          const quotaErr = await ky
            .get(`http://127.0.0.1:${started.port}/api/quota`, { throwHttpErrors: false })
            .then((r) => r.status);
          assert.equal(quotaErr, 401);

          const modelsErr = await ky
            .get(`http://127.0.0.1:${started.port}/api/models`, { throwHttpErrors: false })
            .then((r) => r.status);
          assert.equal(modelsErr, 401);

          const validRes = await ky.get(`http://127.0.0.1:${started.port}/api/quota`, {
            headers: { Authorization: `Bearer ${secretToken}` },
          });
          assert.equal(validRes.status, 200);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('engages rate limiter with HTTP 429 after 10 failed auth attempts', async () => {
      return withTempDir('web_test_ratelimit_', async (dir) => {
        // Module-global IP counters use a forwarded address so this test cannot prime other tests.
        const forwarded = { 'x-forwarded-for': '203.0.113.77' };
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          webUiAuthToken: 'correct_token',
          webUiAuthExemptLocalhost: false,
          trustedProxies: true,
        });
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          const base = `http://127.0.0.1:${started.port}`;

          const primed = await ky.get(`${base}/api/quota`, {
            headers: { ...forwarded, Authorization: 'Bearer correct_token' },
            throwHttpErrors: false,
          });
          assert.equal(primed.status, 200);

          for (let i = 0; i < 9; i++) {
            const res = await ky.get(`${base}/api/quota`, {
              headers: { ...forwarded, Authorization: 'Bearer wrong_token' },
              throwHttpErrors: false,
            });
            assert.equal(res.status, 401);
          }

          const tenthRes = await ky.get(`${base}/api/quota`, {
            headers: { ...forwarded, Authorization: 'Bearer wrong_token' },
            throwHttpErrors: false,
          });
          assert.equal(tenthRes.status, 429);
          assert.equal(tenthRes.headers.get('retry-after'), '60');
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('locks out a peer that brute-forces a runner credential without throttling a valid runner', async () => {
      return withTempDir('web_test_runner_lockout_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          runnerSharedSecret: 'runner-shared-secret-777',
          trustedProxies: true,
        });
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          const pollUrl = `http://127.0.0.1:${started.port}/api/tasks/poll`;
          const attacker = { 'x-forwarded-for': '198.51.100.42' };

          for (let i = 0; i < 10; i++) {
            const res = await ky.post(pollUrl, {
              headers: { ...attacker, 'x-agylity-runner-token': 'wrong-runner-token' },
              json: {},
              retry: 0,
              throwHttpErrors: false,
            });
            assert.equal(res.status, 401, `attempt ${i + 1} must be rejected before the lockout`);
          }

          // The runner endpoints are exempt from the control-plane token, so this lockout is their own.
          const blocked = await ky.post(pollUrl, {
            headers: { ...attacker, 'x-agylity-runner-token': 'wrong-runner-token' },
            json: {},
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(blocked.status, 429);
          assert.equal(blocked.headers.get('retry-after'), '60');

          const legit = await ky.post(pollUrl, {
            headers: {
              'x-forwarded-for': '198.51.100.43',
              'x-agylity-runner-token': 'runner-shared-secret-777',
            },
            json: {},
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(legit.status, 200);
        } finally {
          clearAuthFailures('198.51.100.42', 'runner');

          clearAuthFailures('198.51.100.43', 'runner');

          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('leases the coordinator GitHub token in memory and never writes it to the task row', async () => {
      return withTempDir('web_test_lease_token_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          runnerSharedSecret: 'runner-shared-secret-901',
          repositories: [
            {
              id: 'OtterBoops/agylity',
              name: 'OtterBoops/agylity',
              path: path.join(dir, 'repo'),
              cloneUrl: 'https://github.com/OtterBoops/agylity.git',
              defaultBranch: 'main',
            },
          ],
        });
        // Set through the UI path so the at-rest encryption is part of what this asserts.
        store.setOverride('githubToken', 'ghp_lease_me_123456');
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
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          const base = `http://127.0.0.1:${started.port}`;

          const dispatch = await ky
            .post(`${base}/api/dispatch`, {
              json: {
                repositoryId: 'OtterBoops/agylity',
                prompt: 'Lease the credential',
                cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(dispatch.success, true, JSON.stringify(dispatch));

          const lease = await ky
            .post(`${base}/api/tasks/poll`, {
              headers: { 'x-agylity-runner-token': 'runner-shared-secret-901' },
              json: { runnerId: 'runner-lease' },
              retry: 0,
            })
            .json<any>();

          assert.equal(lease.credentialsAvailable, true);
          assert.equal(lease.githubToken, 'ghp_lease_me_123456');
          assert.equal(lease.task?.id, dispatch.taskId);

          // The lease lives in the response only: neither the API nor the row may carry it.
          const listed = await ky.get(`${base}/api/tasks`).json<any>();
          assert.equal(JSON.stringify(listed).includes('ghp_lease_me_123456'), false);
          const rows = store.getDatabase().getRawDb().prepare('SELECT * FROM swarm_tasks').all();
          assert.equal(JSON.stringify(rows).includes('ghp_lease_me_123456'), false);
          // At rest it is ciphertext, like every other secret.
          assert.equal(store.getDatabase().getRaw('githubToken')?.includes('enc:v1:'), true);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('isolates the runner and control-plane brute-force counters', async () => {
      return withTempDir('web_test_domain_isolation_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          runnerSharedSecret: 'runner-shared-secret-888',
          webUiAuthToken: 'control-token-888',
          webUiAuthExemptLocalhost: false,
          trustedProxies: true,
        });
        let server: http.Server | undefined;
        const runnerIp = '198.51.100.51';
        const controlIp = '198.51.100.52';

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          const base = `http://127.0.0.1:${started.port}`;

          for (let i = 0; i < 10; i++) {
            const res = await ky.post(`${base}/api/tasks/poll`, {
              headers: { 'x-forwarded-for': runnerIp, 'x-agylity-runner-token': 'wrong' },
              json: {},
              retry: 0,
              throwHttpErrors: false,
            });
            assert.equal(res.status, 401);
          }
          const runnerBlocked = await ky.post(`${base}/api/tasks/poll`, {
            headers: { 'x-forwarded-for': runnerIp, 'x-agylity-runner-token': 'wrong' },
            json: {},
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(runnerBlocked.status, 429);

          const controlOk = await ky.get(`${base}/api/quota`, {
            headers: { 'x-forwarded-for': runnerIp, Authorization: 'Bearer control-token-888' },
            throwHttpErrors: false,
          });
          assert.equal(controlOk.status, 200);

          for (let i = 0; i < 10; i++) {
            await ky.get(`${base}/api/quota`, {
              headers: { 'x-forwarded-for': controlIp, Authorization: 'Bearer wrong' },
              throwHttpErrors: false,
            });
          }
          const controlBlocked = await ky.get(`${base}/api/quota`, {
            headers: { 'x-forwarded-for': controlIp, Authorization: 'Bearer control-token-888' },
            throwHttpErrors: false,
          });
          assert.equal(controlBlocked.status, 429);

          const runnerOk = await ky.post(`${base}/api/tasks/poll`, {
            headers: {
              'x-forwarded-for': controlIp,
              'x-agylity-runner-token': 'runner-shared-secret-888',
            },
            json: {},
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(runnerOk.status, 200);
        } finally {
          for (const ip of [runnerIp, controlIp]) {
            clearAuthFailures(ip, 'runner');
            clearAuthFailures(ip, 'control');
          }

          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });
  });

  describe('9b. Security diagnostics', () => {
    it('logs the runner-route lockout, control-plane 401s and oversized-body rejections', async () => {
      return withTempDir('web_test_security_logs_', async (dir) => {
        const runnerIp = '203.0.113.91';
        const controlIp = '203.0.113.92';
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          runnerSharedSecret: 'runner-shared-secret-991',
          webUiAuthToken: 'control-token-991',
          webUiAuthExemptLocalhost: false,
          trustedProxies: true,
        });
        let server: http.Server | undefined;
        const previousLevel = logger.getLevel();
        const previousSinks = (logger as DefaultLogger).getSinks();
        const memory = createMemorySink();
        logger.setLevel('debug');
        logger.setSinks([memory.sink]);

        try {
          const started = await startWebServer({
            configStore: store,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          const base = `http://127.0.0.1:${started.port}`;

          for (let i = 0; i < 10; i++) {
            await ky.post(`${base}/api/tasks/poll`, {
              headers: { 'x-forwarded-for': runnerIp, 'x-agylity-runner-token': 'wrong' },
              json: {},
              retry: 0,
              throwHttpErrors: false,
            });
          }
          const locked = await ky.post(`${base}/api/tasks/poll`, {
            headers: { 'x-forwarded-for': runnerIp, 'x-agylity-runner-token': 'wrong' },
            json: {},
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(locked.status, 429);

          const control = await ky.get(`${base}/api/quota`, {
            headers: { 'x-forwarded-for': controlIp, Authorization: 'Bearer wrong' },
            throwHttpErrors: false,
          });
          assert.equal(control.status, 401);

          const oversized = await ky.post(`${base}/api/config`, {
            body: JSON.stringify({ largeData: 'x'.repeat(65 * 1024) }),
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer control-token-991',
            },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(oversized.status, 413);

          const lines = memory.records.map((record) => `${record.level} ${record.formatted}`);
          assert.ok(
            lines.some(
              (line) => line.startsWith('warn') && line.includes('Runner route lockout active')
            ),
            'a runner-route lockout must be logged with its IP'
          );
          assert.ok(
            lines.some(
              (line) =>
                line.startsWith('warn') &&
                line.includes('Rejected unauthorized runner token') &&
                line.includes(runnerIp)
            ),
            'a runner 401 must be logged with the peer IP, never the token'
          );
          assert.ok(
            lines.some(
              (line) => line.startsWith('warn') && line.includes('Runner auth lockout engaged')
            ),
            'the runner auth lockout must be logged when the failure threshold trips'
          );
          assert.ok(
            lines.some(
              (line) =>
                line.startsWith('debug') &&
                line.includes('Rejected control-plane request') &&
                line.includes(controlIp)
            ),
            'each control-plane 401 must be logged at debug, not only the aggregate warn'
          );
          assert.ok(
            lines.some(
              (line) => line.startsWith('warn') && line.includes('Rejected oversized request body')
            ),
            'a 413 must be logged without the rejected body'
          );
        } finally {
          for (const ip of [runnerIp, controlIp]) {
            clearAuthFailures(ip, 'runner');
            clearAuthFailures(ip, 'control');
          }

          if (server) await closeWebServer(server);

          logger.setSinks(previousSinks);

          logger.setLevel(previousLevel);

          store.close();
        }
      });
    });
  });

  describe('10. Backlog Sub-route Guards', () => {
    it('rejects PATCH on the dispatch sub-route with 405 and leaves the row unchanged', async () => {
      return withWebServer(
        'web_backlog_dispatch_patch_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const created = await ky
            .post(`${base}/api/backlog`, {
              json: { title: 'B', prompt: 'P', repositoryId: 'agylity' },
              throwHttpErrors: false,
            })
            .json<{ id: string; status: string }>();
          assert.equal(created.status, 'pending');

          const res = await ky.patch(
            `${base}/api/backlog/${encodeURIComponent(created.id)}/dispatch`,
            {
              json: { status: 'dispatched' },
              retry: 0,
              throwHttpErrors: false,
            }
          );
          assert.equal(res.status, 405);

          const after = await ky
            .get(`${base}/api/backlog/${encodeURIComponent(created.id)}`)
            .json<{ status: string; swarmTaskId?: string | null }>();
          assert.equal(after.status, 'pending');
          assert.equal(after.swarmTaskId ?? null, null);
        }
      );
    });

    it('answers 400 (not 500) for a null body or a non-string title on PATCH', async () => {
      return withWebServer(
        'web_backlog_patch_bad_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const created = await ky
            .post(`${base}/api/backlog`, {
              json: { title: 'B', prompt: 'P', repositoryId: 'agylity' },
              throwHttpErrors: false,
            })
            .json<{ id: string }>();
          const url = `${base}/api/backlog/${encodeURIComponent(created.id)}`;

          for (const body of ['null', '{"title":5}']) {
            const res = await ky.patch(url, {
              body,
              headers: { 'content-type': 'application/json' },
              retry: 0,
              throwHttpErrors: false,
            });
            assert.equal(res.status, 400, `expected 400 for body ${body}, got ${res.status}`);
          }

          const after = await ky.get(url).json<{ title: string }>();
          assert.equal(after.title, 'B');
        }
      );
    });
  });

  describe('10b. Task Text Fields Must Be Strings On POST', () => {
    it('allows manually triggering a disabled routine', async () => {
      return withTempDir('web_test_routine_trigger_', async (dir) => {
        const resetTime = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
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
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState({
          version: 1,
          lastProbeAt: new Date().toISOString(),
          lastProbeSource: 'connect_rpc',
          pools: {
            gemini: {
              resetTime,
              remainingFraction: 0.8,
              firedMilestones: [],
              lastAlertSentAt: null,
            },
          },
        });
        let server: http.Server | undefined;

        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          const base = `http://127.0.0.1:${started.port}`;

          const created = await ky
            .post(`${base}/api/routines`, {
              json: {
                title: 'Disabled routine',
                prompt: 'P',
                repositoryId: 'agylity',
                cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
                enabled: false,
              },
              retry: 0,
            })
            .json<{ id: string; enabled: boolean; eligibility: { state: string } }>();
          assert.equal(created.enabled, false);
          assert.equal(created.eligibility.state, 'disabled');

          const triggered = await ky.post(
            `${base}/api/routines/${encodeURIComponent(created.id)}/dispatch`,
            { retry: 0, throwHttpErrors: false }
          );
          assert.equal(triggered.status, 200);
          const body = await triggered.json<{ success: boolean; taskId?: string }>();
          assert.equal(body.success, true);
          assert.ok(body.taskId);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('keeps a paused row whose run is still in flight', async () => {
      return withWebServer(
        'web_test_backlog_bulk_delete_',
        { config: { coordinatorEnabled: true } },
        async ({ dir, store, started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const created = await ky
            .post(`${base}/api/backlog`, {
              json: { title: 'T', prompt: 'P', repositoryId: 'agylity' },
              retry: 0,
            })
            .json<{ id: string }>();

          const queue = new TaskQueue(store.getDatabase());
          const run = queue.enqueue({
            repositoryName: 'agylity',
            repositoryPath: dir,
            prompt: 'P',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            prPolicy: 'all',
            pushBranch: true,
            autoCreatePr: false,
          });
          store
            .getDatabase()
            .getRawDb()
            .prepare('UPDATE backlog_tasks SET status = ?, swarm_task_id = ? WHERE id = ?')
            .run('paused', run.id, created.id);

          const removed = await ky
            .post(`${base}/api/backlog/bulk`, {
              json: { action: 'delete', ids: [created.id] },
              retry: 0,
            })
            .json<{ deleted: number; skipped: string[] }>();

          assert.equal(removed.deleted, 0, 'a row whose run is still queued may not be deleted');
          assert.deepEqual(removed.skipped, [created.id]);
        }
      );
    });

    it('refuses an unknown backlog status instead of listing every row', async () => {
      return withWebServer('web_test_backlog_status_', { config: {} }, async ({ started }) => {
        const base = `http://127.0.0.1:${started.port}`;

        await ky.post(`${base}/api/backlog`, {
          json: { title: 'T', prompt: 'P', repositoryId: 'agylity' },
          retry: 0,
        });

        const mistyped = await ky.get(`${base}/api/backlog?status=Paused`, {
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(mistyped.status, 400);

        const correct = await ky
          .get(`${base}/api/backlog?status=pending`, { retry: 0 })
          .json<unknown[]>();
        assert.equal(correct.length, 1);
      });
    });

    it('refuses a backlog row whose maxAttempts cannot be read', async () => {
      return withWebServer('web_test_backlog_priority_', { config: {} }, async ({ started }) => {
        const base = `http://127.0.0.1:${started.port}`;

        const rejected = await ky.post(`${base}/api/backlog`, {
          json: { title: 'T', prompt: 'P', repositoryId: 'agylity', maxAttempts: 'urgent' },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(rejected.status, 400);

        const listed = await ky.get(`${base}/api/backlog`, { retry: 0 }).json<unknown[]>();
        assert.deepEqual(listed, [], 'a refused create must not leave a row');
      });
    });

    it('does not let a client bind a new backlog row to a GitHub issue', async () => {
      return withWebServer('web_test_backlog_bind_', { config: {} }, async ({ started }) => {
        const base = `http://127.0.0.1:${started.port}`;

        const created = await ky
          .post(`${base}/api/backlog`, {
            json: {
              title: 'Bound',
              prompt: 'P',
              repositoryId: 'agylity',
              githubIssueNumber: 999,
              githubIssueUrl: 'https://github.com/someone/else/issues/999',
            },
            retry: 0,
            throwHttpErrors: false,
          })
          .json<{ id: string; githubIssueNumber?: number; githubIssueUrl?: string }>();

        assert.equal(created.githubIssueNumber, undefined);
        assert.equal(created.githubIssueUrl, undefined);
      });
    });

    it('rejects POST /api/backlog with a non-string text field and creates no row', async () => {
      return withWebServer(
        'web_backlog_post_nonstring_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          // Non-string payloads must be rejected instead of stored as "[object Object]".
          const rejected: Array<Record<string, unknown>> = [
            { title: { x: 1 }, prompt: 'P', repositoryId: 'agylity' },
            { title: 'Valid title', prompt: [1, 2], repositoryId: 'agylity' },
          ];
          for (const body of rejected) {
            const res = await ky.post(`${base}/api/backlog`, {
              json: body,
              retry: 0,
              throwHttpErrors: false,
            });
            assert.equal(
              res.status,
              400,
              `POST ${JSON.stringify(body)} must be a 400, got ${res.status}`
            );
          }

          const listRes = await ky.get(`${base}/api/backlog`, { retry: 0 });
          assert.equal(listRes.status, 200);
          const list = await listRes.json<any[]>();
          assert.deepEqual(list, [], 'a rejected POST must not leave a backlog row behind');
        }
      );
    });

    it('rejects POST /api/routines with non-string text fields and creates no row', async () => {
      return withWebServer(
        'web_routine_post_nonstring_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const rejected: Array<Record<string, unknown>> = [
            { title: 'Valid title', prompt: [1, 2], repositoryId: 'agylity' },
            { title: 7, prompt: 'Valid prompt', repositoryId: 'agylity' },
          ];
          for (const body of rejected) {
            const res = await ky.post(`${base}/api/routines`, {
              json: body,
              retry: 0,
              throwHttpErrors: false,
            });
            assert.equal(
              res.status,
              400,
              `POST ${JSON.stringify(body)} must be a 400, got ${res.status}`
            );
          }

          const list = await ky.get(`${base}/api/routines`, { retry: 0 }).json<any[]>();
          assert.deepEqual(list, [], 'a rejected POST must not leave a routine row behind');
        }
      );
    });

    it('still accepts a fully valid POST /api/backlog with 201', async () => {
      return withWebServer(
        'web_backlog_post_valid_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const createdRes = await ky.post(`${base}/api/backlog`, {
            json: { title: 'Valid backlog row', prompt: 'Do the thing', repositoryId: 'agylity' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(createdRes.status, 201);
          const created = await createdRes.json<any>();
          assert.equal(created.title, 'Valid backlog row');
          assert.equal(created.prompt, 'Do the thing');
          assert.equal(created.repositoryId, 'agylity');

          const list = await ky.get(`${base}/api/backlog`, { retry: 0 }).json<any[]>();
          assert.equal(list.length, 1);
          assert.equal(list[0].title, 'Valid backlog row');
        }
      );
    });
  });

  describe('10c. Bulk Backlog Actions', () => {
    it('pauses only pending/dispatched rows, reports skipped ids and rejects a bad body', async () => {
      return withWebServer(
        'web_backlog_bulk_pause_',
        { config: { coordinatorEnabled: true } },
        async ({ dir, started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const create = async (title: string) =>
            ky
              .post(`${base}/api/backlog`, {
                json: { title, prompt: 'P', repositoryId: 'agylity' },
                retry: 0,
                throwHttpErrors: false,
              })
              .json<{ id: string }>();

          const pending = await create('Pending row');
          const settled = await create('Completed row');
          // Settling is the coordinator's job: a browser patch may not reach a lifecycle column.
          const direct = new AppDatabase(path.join(dir, 'test.db'));
          try {
            new TaskQueue(direct).updateBacklogTask(settled.id, { status: 'completed' });
          } finally {
            direct.close();
          }

          const missing = 'backlog-does-not-exist';
          const res = await ky.patch(`${base}/api/backlog/bulk`, {
            json: { ids: [pending.id, settled.id, missing], action: 'pause' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 200);
          const body = await res.json<{
            updated: number;
            items: Array<{ id: string; status: string }>;
            skipped: string[];
          }>();
          assert.equal(body.updated, 1);
          assert.deepEqual(
            body.items.map((item) => item.id),
            [pending.id]
          );
          assert.equal(body.items[0]!.status, 'paused');
          assert.deepEqual([...body.skipped].sort(), [settled.id, missing].sort());

          const settledAfter = await ky
            .get(`${base}/api/backlog/${encodeURIComponent(settled.id)}`)
            .json<{ status: string }>();
          assert.equal(settledAfter.status, 'completed');
          const pendingPool = await ky
            .get(`${base}/api/backlog?status=pending`, { retry: 0 })
            .json<any[]>();
          assert.deepEqual(pendingPool, []);
          const pausedPool = await ky
            .get(`${base}/api/backlog?status=paused`, { retry: 0 })
            .json<any[]>();
          assert.deepEqual(
            pausedPool.map((row) => row.id),
            [pending.id]
          );

          const invalidBodies: Array<Record<string, unknown>> = [
            { ids: [], action: 'pause' },
            { ids: 'not-an-array', action: 'pause' },
            { ids: [pending.id], action: 'sideways' },
            { ids: [1, 2], action: 'pause' },
          ];
          for (const invalid of invalidBodies) {
            const badRes = await ky.patch(`${base}/api/backlog/bulk`, {
              json: invalid,
              retry: 0,
              throwHttpErrors: false,
            });
            assert.equal(
              badRes.status,
              400,
              `expected 400 for ${JSON.stringify(invalid)}, got ${badRes.status}`
            );
            const errBody = await badRes.json<{ error?: string }>();
            assert.ok(errBody.error, 'a rejected bulk body must explain itself');
          }

          // The bulk route is PATCH-only: it must not fall through to the /api/backlog/<id> parser.
          const getRes = await ky.get(`${base}/api/backlog/bulk`, {
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(getRes.status, 405);
        }
      );
    });

    it('returns paused rows to pending on resume and counts a repeated id once', async () => {
      return withWebServer(
        'web_backlog_bulk_resume_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const created = await ky
            .post(`${base}/api/backlog`, {
              json: { title: 'Resumable row', prompt: 'P', repositoryId: 'agylity' },
              retry: 0,
              throwHttpErrors: false,
            })
            .json<{ id: string }>();

          const paused = await ky.patch(`${base}/api/backlog/bulk`, {
            json: { ids: [created.id], action: 'pause' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(paused.status, 200);
          assert.equal(
            (await paused.json<{ updated: number }>()).updated,
            1,
            'a pending row must be pausable'
          );

          const resumed = await ky.patch(`${base}/api/backlog/bulk`, {
            json: { ids: [created.id, created.id], action: 'resume' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(resumed.status, 200);
          const body = await resumed.json<{
            updated: number;
            items: Array<{ id: string; status: string }>;
            skipped: string[];
          }>();
          assert.equal(body.updated, 1);
          assert.equal(body.items[0]!.status, 'pending');
          assert.deepEqual(body.skipped, []);

          const after = await ky
            .get(`${base}/api/backlog/${encodeURIComponent(created.id)}`)
            .json<{ status: string }>();
          assert.equal(after.status, 'pending');

          const again = await ky.patch(`${base}/api/backlog/bulk`, {
            json: { ids: [created.id], action: 'resume' },
            retry: 0,
            throwHttpErrors: false,
          });
          const againBody = await again.json<{ updated: number; skipped: string[] }>();
          assert.equal(againBody.updated, 0);
          assert.deepEqual(againBody.skipped, [created.id]);
        }
      );
    });

    it('deletes rows by id on POST, reports unknown ids and 404s the deleted row', async () => {
      return withWebServer(
        'web_backlog_bulk_delete_',
        { config: { coordinatorEnabled: true } },
        async ({ dir, started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const create = async (title: string) =>
            ky
              .post(`${base}/api/backlog`, {
                json: { title, prompt: 'P', repositoryId: 'agylity' },
                retry: 0,
                throwHttpErrors: false,
              })
              .json<{ id: string }>();
          const setStatus = async (id: string, status: BacklogStatusValue) => {
            setBacklogStatus(path.join(dir, 'test.db'), id, status);
          };

          const completed = await create('Completed row');
          await setStatus(completed.id, 'completed');
          const canceled = await create('Canceled row');
          await setStatus(canceled.id, 'canceled');
          const pending = await create('Pending row');

          const missing = 'backlog-does-not-exist';
          const res = await ky.post(`${base}/api/backlog/bulk`, {
            json: { ids: [completed.id, canceled.id, missing], action: 'delete' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 200);
          assert.deepEqual(await res.json(), {
            deleted: 2,
            ids: [completed.id, canceled.id],
            skipped: [missing],
          });

          const list = await ky
            .get(`${base}/api/backlog`, { retry: 0 })
            .json<Array<{ id: string }>>();
          assert.deepEqual(
            list.map((row) => row.id),
            [pending.id]
          );

          const gone = await ky.get(`${base}/api/backlog/${encodeURIComponent(completed.id)}`, {
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(gone.status, 404);
        }
      );
    });

    it('keeps a dispatched row on bulk delete because it is bound to a live run', async () => {
      return withWebServer(
        'web_backlog_bulk_delete_dispatched_',
        { config: { coordinatorEnabled: true } },
        async ({ dir, started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const created = await ky
            .post(`${base}/api/backlog`, {
              json: { title: 'In flight row', prompt: 'P', repositoryId: 'agylity' },
              retry: 0,
              throwHttpErrors: false,
            })
            .json<{ id: string }>();
          const url = `${base}/api/backlog/${encodeURIComponent(created.id)}`;
          setBacklogStatus(path.join(dir, 'test.db'), created.id, 'dispatched');

          const res = await ky.post(`${base}/api/backlog/bulk`, {
            json: { ids: [created.id], action: 'delete' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 200);
          assert.deepEqual(await res.json(), { deleted: 0, ids: [], skipped: [created.id] });

          const after = await ky.get(url, { retry: 0 }).json<{ status: string }>();
          assert.equal(after.status, 'dispatched');
        }
      );
    });

    it('rejects an unknown bulk action with 400 and still accepts PATCH pause', async () => {
      return withWebServer(
        'web_backlog_bulk_unknown_action_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const created = await ky
            .post(`${base}/api/backlog`, {
              json: { title: 'Pausable row', prompt: 'P', repositoryId: 'agylity' },
              retry: 0,
              throwHttpErrors: false,
            })
            .json<{ id: string }>();

          const rejected = await ky.post(`${base}/api/backlog/bulk`, {
            json: { ids: [created.id], action: 'purge' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(rejected.status, 400);
          assert.deepEqual(await rejected.json(), {
            error: "action must be 'pause', 'resume' or 'delete'",
          });

          const paused = await ky.patch(`${base}/api/backlog/bulk`, {
            json: { ids: [created.id], action: 'pause' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(paused.status, 200);
          assert.equal((await paused.json<{ updated: number }>()).updated, 1);
        }
      );
    });
  });

  describe('10d. Finished Backlog Scope & Clearing', () => {
    it('scopes the backlog list, pages it and keeps the bare list whole', async () => {
      return withWebServer(
        'web_backlog_scope_',
        { config: { coordinatorEnabled: true } },
        async ({ dbPath, started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const create = async (title: string) =>
            ky
              .post(`${base}/api/backlog`, {
                json: { title, prompt: 'body', repositoryId: 'agylity' },
                retry: 0,
              })
              .json<{ id: string }>();

          const pending = await create('Pending row');
          const completed = await create('Completed row');
          const canceled = await create('Canceled row');
          const failed = await create('Failed row');
          setBacklogStatus(dbPath, completed.id, 'completed');
          setBacklogStatus(dbPath, canceled.id, 'canceled');
          setBacklogStatus(dbPath, failed.id, 'failed');

          const idsFor = async (query: string): Promise<string[]> => {
            const rows = await ky
              .get(`${base}/api/backlog${query}`, { retry: 0 })
              .json<Array<{ id: string }>>();
            return rows.map((row) => row.id);
          };

          assert.deepEqual(
            [...(await idsFor(''))].sort(),
            [pending.id, completed.id, canceled.id, failed.id].sort()
          );
          assert.deepEqual(
            [...(await idsFor('?scope=active'))].sort(),
            [pending.id, failed.id].sort()
          );
          assert.deepEqual(await idsFor('?scope=finished'), [canceled.id, completed.id]);
          assert.deepEqual(await idsFor('?scope=finished&limit=1&offset=1'), [completed.id]);
          assert.deepEqual(await idsFor('?scope=active&status=failed'), [failed.id]);
          assert.deepEqual(await idsFor('?limit=2&offset=2'), [canceled.id, failed.id]);
          assert.deepEqual(await idsFor('?offset=3'), [failed.id]);

          const bare = await ky.get(`${base}/api/backlog`, { retry: 0 });
          assert.equal(bare.headers.get('cache-control'), 'no-store');
          assert.equal(bare.headers.get('x-finished-count'), '2');

          const finishedPage = await ky.get(`${base}/api/backlog?scope=finished&limit=1`, {
            retry: 0,
          });
          assert.equal(finishedPage.headers.get('x-finished-count'), '2', 'the count is not paged');
        }
      );
    });

    it('searches title, repository and prompt, and treats % as a literal', async () => {
      return withWebServer('web_backlog_search_', { config: {} }, async ({ started }) => {
        const base = `http://127.0.0.1:${started.port}`;

        const create = async (body: Record<string, string>) =>
          ky.post(`${base}/api/backlog`, { json: body, retry: 0 }).json<{ id: string }>();

        const byTitle = await create({
          title: 'Refactor parser',
          prompt: 'move tokens',
          repositoryId: 'agylity',
        });
        const byRepository = await create({
          title: 'Flake hunt',
          prompt: 'nightly sweep',
          repositoryId: 'nebula',
        });
        const literalPercent = await create({
          title: 'Latency 99% regression',
          prompt: 'profile p99',
          repositoryId: 'agylity',
        });

        const idsFor = async (q: string): Promise<string[]> => {
          const rows = await ky
            .get(`${base}/api/backlog?q=${encodeURIComponent(q)}`, { retry: 0 })
            .json<Array<{ id: string }>>();
          return rows.map((row) => row.id);
        };

        assert.deepEqual(await idsFor('PARSER'), [byTitle.id]);
        assert.deepEqual(await idsFor('NEBULA'), [byRepository.id]);
        assert.deepEqual(await idsFor('nightly'), [byRepository.id]);
        assert.deepEqual(await idsFor('%'), [literalPercent.id]);
        assert.deepEqual(await idsFor('_'), [], '_ is a wildcard to LIKE, not to this search');
        assert.equal((await idsFor('   ')).length, 3, 'a blank q filters nothing');
      });
    });

    it('refuses an unknown scope and an unreadable page parameter', async () => {
      return withWebServer('web_backlog_query_guard_', { config: {} }, async ({ started }) => {
        const base = `http://127.0.0.1:${started.port}`;

        await ky.post(`${base}/api/backlog`, {
          json: { title: 'Only row', prompt: 'P', repositoryId: 'agylity' },
          retry: 0,
        });

        for (const query of [
          '?scope=all',
          '?scope=',
          '?limit=0',
          '?limit=501',
          '?limit=1.5',
          '?limit=abc',
          '?offset=-1',
          '?offset=1.5',
        ]) {
          const res = await ky.get(`${base}/api/backlog${query}`, {
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 400, `expected 400 for ${query}`);
          const body = await res.json<{ error?: string }>();
          assert.ok(body.error, `a refused query must explain itself: ${query}`);
        }

        const scopeError = await ky
          .get(`${base}/api/backlog?scope=all`, { retry: 0, throwHttpErrors: false })
          .json<{ error: string }>();
        assert.equal(scopeError.error, 'Unknown backlog scope: all');

        const boundary = await ky.get(`${base}/api/backlog?limit=500`, {
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(boundary.status, 200);
      });
    });

    it('clears only finished rows and refuses a non-DELETE verb', async () => {
      return withWebServer(
        'web_backlog_clear_',
        { config: { coordinatorEnabled: true } },
        async ({ dbPath, started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const create = async (title: string) =>
            ky
              .post(`${base}/api/backlog`, {
                json: { title, prompt: 'P', repositoryId: 'agylity' },
                retry: 0,
              })
              .json<{ id: string }>();

          const active = await create('Still pending');
          const completed = await create('Already completed');
          const canceled = await create('Already canceled');
          setBacklogStatus(dbPath, completed.id, 'completed');
          setBacklogStatus(dbPath, canceled.id, 'canceled');

          const cleared = await ky.delete(`${base}/api/backlog/finished`, {
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(cleared.status, 200);
          assert.deepEqual(await cleared.json(), { success: true, deleted: 2 });

          const remaining = await ky
            .get(`${base}/api/backlog`, { retry: 0 })
            .json<Array<{ id: string }>>();
          assert.deepEqual(
            remaining.map((row) => row.id),
            [active.id],
            'an active row may not be cleared with the finished history'
          );

          const after = await ky.get(`${base}/api/backlog`, { retry: 0 });
          assert.equal(after.headers.get('x-finished-count'), '0');

          // The literal segment must reach the clear route, not the /api/backlog/<id> parser.
          for (const method of ['GET', 'POST'] as const) {
            const res = await ky(`${base}/api/backlog/finished`, {
              method,
              retry: 0,
              throwHttpErrors: false,
            });
            assert.equal(res.status, 405, `${method} /api/backlog/finished must be refused`);
          }

          const secondClear = await ky
            .delete(`${base}/api/backlog/finished`, { retry: 0 })
            .json<{ deleted: number }>();
          assert.equal(secondClear.deleted, 0);
        }
      );
    });
  });

  describe('6. Runner Status Callbacks: Refusals & Token Telemetry', () => {
    const authHeaders = { 'x-agylity-runner-token': 'swarm-secret-token-999' };

    const healthyFlashState = (store: ConfigStore): SentryStateManager => {
      const state = new SentryStateManager({ db: store.getDatabase() });
      state.setState({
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
      return state;
    };

    it('returns 409 with the persisted status and leaves a terminal task untouched', async () => {
      return withWebServer(
        'web_status_terminal_',
        {
          config: {
            coordinatorEnabled: true,
            runnerSharedSecret: 'swarm-secret-token-999',
          },
        },
        async ({ port }) => {
          const baseUrl = `http://127.0.0.1:${port}`;
          const disp = await ky
            .post(`${baseUrl}/api/dispatch`, {
              json: {
                repositoryId: 'agylity',
                prompt: 'Fail then report completed',
                allowOverage: true,
              },
            })
            .json<any>();
          assert.ok(disp.taskId);

          const failed = await ky
            .post(`${baseUrl}/api/tasks/${disp.taskId}/status`, {
              headers: authHeaders,
              json: { status: 'failed', error: 'boom' },
            })
            .json<any>();
          assert.equal(failed.success, true);
          assert.equal(failed.task.status, 'failed');

          await assert.rejects(
            async () => {
              await ky.post(`${baseUrl}/api/tasks/${disp.taskId}/status`, {
                headers: authHeaders,
                json: { status: 'completed', branchName: 'antigravity/late' },
                retry: 0,
              });
            },
            (err: any) => {
              assert.equal(err.response?.status, 409);
              return true;
            }
          );

          const { tasks } = await ky.get(`${baseUrl}/api/tasks`).json<{ tasks: any[] }>();
          const task = tasks.find((t) => t.id === disp.taskId);
          assert.equal(task?.status, 'failed');
          assert.equal(task?.branchName, undefined);
        }
      );
    });

    it('returns 409 when a status patch comes from a different runner', async () => {
      return withWebServer(
        'web_status_crossworker_',
        {
          config: {
            coordinatorEnabled: true,
            runnerSharedSecret: 'swarm-secret-token-999',
          },
          setup: ({ store }) => ({ sentryState: healthyFlashState(store) }),
        },
        async ({ port }) => {
          const baseUrl = `http://127.0.0.1:${port}`;
          const disp = await ky
            .post(`${baseUrl}/api/dispatch`, {
              json: { repositoryId: 'agylity', prompt: 'Owned by runner-a' },
            })
            .json<any>();

          const poll = await ky
            .post(`${baseUrl}/api/tasks/poll`, {
              headers: authHeaders,
              json: { runnerId: 'runner-a', timeoutMs: 0 },
            })
            .json<any>();
          assert.equal(poll.task?.id, disp.taskId);

          await assert.rejects(
            async () => {
              await ky.post(`${baseUrl}/api/tasks/${disp.taskId}/status`, {
                headers: authHeaders,
                json: { status: 'executing', runnerId: 'runner-b' },
                retry: 0,
              });
            },
            (err: any) => {
              assert.equal(err.response?.status, 409);
              return true;
            }
          );

          const accepted = await ky
            .post(`${baseUrl}/api/tasks/${disp.taskId}/status`, {
              headers: authHeaders,
              json: { status: 'executing', runnerId: 'runner-a' },
            })
            .json<any>();
          assert.equal(accepted.success, true);
          assert.equal(accepted.task.status, 'executing');
        }
      );
    });

    it('persists the status report fields a runner returns', async () => {
      return withWebServer(
        'web_status_pr_',
        {
          config: {
            coordinatorEnabled: true,
            runnerSharedSecret: 'swarm-secret-token-999',
          },
        },
        async ({ port }) => {
          const baseUrl = `http://127.0.0.1:${port}`;
          const disp = await ky
            .post(`${baseUrl}/api/dispatch`, {
              json: { repositoryId: 'agylity', prompt: 'PR task', allowOverage: true },
            })
            .json<any>();

          await ky.post(`${baseUrl}/api/tasks/${disp.taskId}/status`, {
            headers: authHeaders,
            json: {
              status: 'completed',
              branchName: 'antigravity/task-pr',
              prUrl: 'https://github.com/OtterBoops/agylity/pull/99',
              numTurns: 4,
              totalTokens: 1670,
              thinkingTokens: 120,
            },
          });

          const { tasks } = await ky.get(`${baseUrl}/api/tasks`).json<{ tasks: any[] }>();
          const task = tasks.find((t) => t.id === disp.taskId);
          assert.equal(task?.prUrl, 'https://github.com/OtterBoops/agylity/pull/99');
          assert.equal(task?.numTurns, 4);
          assert.equal(task?.totalTokens, 1670);
          assert.equal(task?.thinkingTokens, 120);
        }
      );
    });

    it('persists a settled title, issue URLs, and a cleared branch name', async () => {
      return withWebServer(
        'web_status_deliverable_',
        {
          config: {
            coordinatorEnabled: true,
            runnerSharedSecret: 'swarm-secret-token-999',
          },
        },
        async ({ port }) => {
          const baseUrl = `http://127.0.0.1:${port}`;
          const disp = await ky
            .post(`${baseUrl}/api/dispatch`, {
              json: {
                repositoryId: 'agylity',
                prompt: 'Report findings as issues',
                allowOverage: true,
              },
            })
            .json<any>();

          await ky.post(`${baseUrl}/api/tasks/poll`, {
            headers: authHeaders,
            json: { runnerId: 'runner-a', timeoutMs: 0 },
          });

          const executing = await ky
            .post(`${baseUrl}/api/tasks/${disp.taskId}/status`, {
              headers: authHeaders,
              json: {
                status: 'executing',
                runnerId: 'runner-a',
                branchName: 'agy/abc12345-report-findings',
              },
            })
            .json<any>();
          assert.equal(executing.task.branchName, 'agy/abc12345-report-findings');

          const issueUrls = ['https://github.com/OtterBoops/agylity/issues/21'];
          const reported = await ky
            .post(`${baseUrl}/api/tasks/${disp.taskId}/status`, {
              headers: authHeaders,
              json: {
                status: 'completed',
                runnerId: 'runner-a',
                branchName: null,
                title: 'Parser drops the trailing token',
                issueUrls,
              },
            })
            .json<any>();

          assert.equal(reported.success, true);
          assert.equal(reported.task.title, 'Parser drops the trailing token');
          assert.deepEqual(reported.task.issueUrls, issueUrls);
          assert.equal(reported.task.branchName, undefined);

          const { tasks } = await ky.get(`${baseUrl}/api/tasks`).json<{ tasks: any[] }>();
          const task = tasks.find((t) => t.id === disp.taskId);
          assert.equal(task?.title, 'Parser drops the trailing token');
          assert.deepEqual(task?.issueUrls, issueUrls);
          assert.equal(task?.branchName, undefined);
        }
      );
    });
  });

  describe('10. Task Retry, Routine Trigger Stamping & Patch Validation', () => {
    const runnerHeaders = { 'x-agylity-runner-token': 'swarm-secret-token-999' };

    const poolResetTime = () => new Date(Date.now() + 6 * 3600 * 1000).toISOString();

    const healthySentryState = (store: ConfigStore, resetTime: string): SentryStateManager => {
      const state = new SentryStateManager({ db: store.getDatabase() });
      state.setState({
        version: 1,
        lastProbeAt: new Date().toISOString(),
        lastProbeSource: 'connect_rpc',
        pools: {
          gemini: {
            resetTime,
            remainingFraction: 0.8,
            firedMilestones: [],
            lastAlertSentAt: null,
          },
        },
      });
      return state;
    };

    it('POST /api/tasks/:id/retry answers 400 for a safety-floor block and 200 for a real retry', async () => {
      return withTempDir('web_task_retry_', async (dir) => {
        const resetTime = poolResetTime();
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          runnerSharedSecret: 'swarm-secret-token-999',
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
        const { server, port } = await startWebServer({
          configStore: store,
          sentryState: healthySentryState(store, resetTime),
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const base = `http://127.0.0.1:${port}`;
          const disp = await ky
            .post(`${base}/api/dispatch`, {
              json: {
                repositoryId: 'agylity',
                prompt: 'Retry a finished dispatch',
                cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(disp.success, true);
          assert.ok(disp.taskId);

          await ky.post(`${base}/api/tasks/${disp.taskId}/status`, {
            headers: runnerHeaders,
            json: { status: 'completed', branchName: 'antigravity/task-retry' },
            retry: 0,
          });

          store.set('minDispatchHeadroomPercent', 90);
          const blocked = await ky.post(`${base}/api/tasks/${disp.taskId}/retry`, {
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(blocked.status, 400);
          const blockedBody = await blocked.json<any>();
          assert.equal(blockedBody.success, false);
          assert.equal(blockedBody.code, 'OVERAGE_PROTECTION_TRIGGERED');
          assert.match(blockedBody.error, /safety floor/);

          const afterBlock = await ky.get(`${base}/api/tasks`).json<{ tasks: any[] }>();
          assert.equal(afterBlock.tasks.length, 1);

          store.set('minDispatchHeadroomPercent', 10);
          const retried = await ky
            .post(`${base}/api/tasks/${disp.taskId}/retry`, { retry: 0 })
            .json<any>();
          assert.equal(retried.success, true);
          assert.ok(retried.taskId);
          assert.notEqual(retried.taskId, disp.taskId);

          const afterRetry = await ky.get(`${base}/api/tasks`).json<{ tasks: any[] }>();
          assert.equal(afterRetry.tasks.length, 2);
          assert.equal(afterRetry.tasks.find((t) => t.id === retried.taskId)?.status, 'queued');
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/tasks searches title and repository, keeps % literal and reports a full total', async () => {
      return withTempDir('web_task_search_', async (dir) => {
        const resetTime = poolResetTime();
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          runnerSharedSecret: 'swarm-secret-token-999',
          repositories: [
            {
              id: 'agylity',
              name: 'Agylity',
              path: dir,
              cloneUrl: 'https://example.invalid/example.git',
              defaultBranch: 'main',
            },
            {
              id: 'nebula',
              name: 'Nebula',
              path: dir,
              cloneUrl: 'https://example.invalid/nebula.git',
              defaultBranch: 'main',
            },
          ],
        });
        const { server, port } = await startWebServer({
          configStore: store,
          sentryState: healthySentryState(store, resetTime),
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const base = `http://127.0.0.1:${port}`;
          const dispatch = (repositoryId: string, title: string, prompt: string) =>
            ky
              .post(`${base}/api/dispatch`, {
                json: {
                  repositoryId,
                  title,
                  prompt,
                  cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
                },
                retry: 0,
              })
              .json<any>();

          const quarterly = await dispatch('agylity', 'Quarterly migration', 'move the schema');
          const chart = await dispatch('nebula', 'Chart cleanup', 'quarterly prompt-only term');
          const percent = await dispatch('agylity', 'Latency 99% fixup', 'investigate p99');
          for (const disp of [quarterly, chart, percent]) assert.equal(disp.success, true);

          const list = (query: string) =>
            ky.get(`${base}/api/tasks${query}`, { retry: 0 }).json<{
              tasks: any[];
              total: number;
              offset: number;
              limit: number;
            }>();

          const all = await list('?limit=2');
          assert.equal(all.tasks.length, 2);
          assert.equal(all.total, 3);
          assert.equal(all.limit, 2);
          assert.equal(all.offset, 0);

          const paged = await list('?limit=2&offset=2');
          assert.equal(paged.tasks.length, 1);
          assert.equal(paged.total, 3);
          assert.equal(paged.offset, 2);

          const byTitle = await list('?q=quarterly');
          assert.deepEqual(
            byTitle.tasks.map((t) => t.title),
            ['Quarterly migration']
          );
          assert.equal(byTitle.total, 1);

          const byRepo = await list('?q=NEBULA');
          assert.deepEqual(
            byRepo.tasks.map((t) => t.title),
            ['Chart cleanup']
          );
          assert.equal(byRepo.total, 1);

          assert.equal((await list('?q=prompt-only')).total, 0);

          const byPercent = await list('?q=%25');
          assert.deepEqual(
            byPercent.tasks.map((t) => t.title),
            ['Latency 99% fixup']
          );
          assert.equal(byPercent.total, 1);

          const row = all.tasks.find((t) => t.id === percent.taskId) ?? byPercent.tasks[0];
          const byNumber = await list(`?taskNumber=${row.taskNumber}`);
          assert.equal(byNumber.total, 1);
          assert.deepEqual(
            byNumber.tasks.map((t) => t.id),
            [percent.taskId]
          );

          const badStatus = await ky.get(`${base}/api/tasks?status=bogus`, {
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(badStatus.status, 400);
          assert.ok((await badStatus.json<{ error?: string }>()).error);

          const listRes = await ky.get(`${base}/api/tasks`, { retry: 0 });
          assert.equal(listRes.headers.get('cache-control'), 'no-store');

          await ky.post(`${base}/api/tasks/${percent.taskId}/cancel`, { retry: 0 });
          const failedOrAborted = await list('?status=failed,aborted');
          assert.equal(failedOrAborted.total, 1);
          assert.equal(failedOrAborted.tasks[0]?.id, percent.taskId);

          const deleted = await ky
            .delete(`${base}/api/tasks/${percent.taskId}`, { retry: 0 })
            .json<any>();
          assert.equal(deleted.deleted, true);
          assert.equal(deleted.id, percent.taskId);
          assert.equal((await list('?status=failed,aborted')).total, 0);

          const missingDelete = await ky.delete(`${base}/api/tasks/${percent.taskId}`, {
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(missingDelete.status, 404);
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/tasks/:id/retry repoints a backlog origin at the retried task', async () => {
      return withTempDir('web_task_retry_origin_', async (dir) => {
        const resetTime = poolResetTime();
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          runnerSharedSecret: 'swarm-secret-token-999',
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
        const { server, port } = await startWebServer({
          configStore: store,
          sentryState: healthySentryState(store, resetTime),
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const base = `http://127.0.0.1:${port}`;
          const created = await ky
            .post(`${base}/api/backlog`, {
              json: {
                title: 'Retry a backlog row',
                prompt: 'The retried task must replace the origin pointer',
                repositoryId: 'agylity',
                cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
              },
              retry: 0,
            })
            .json<any>();
          assert.ok(created.id);

          const disp = await ky
            .post(`${base}/api/backlog/${created.id}/dispatch`, { retry: 0 })
            .json<any>();
          assert.equal(disp.success, true);
          assert.ok(disp.taskId);

          await ky.post(`${base}/api/tasks/${disp.taskId}/status`, {
            headers: runnerHeaders,
            json: { status: 'failed', error: 'runner crashed' },
            retry: 0,
          });
          const pending = await ky.get(`${base}/api/backlog/${created.id}`).json<any>();
          assert.equal(pending.status, 'pending');

          const retried = await ky
            .post(`${base}/api/tasks/${disp.taskId}/retry`, { retry: 0 })
            .json<any>();
          assert.equal(retried.success, true);
          assert.notEqual(retried.taskId, disp.taskId);

          const row = await ky.get(`${base}/api/backlog/${created.id}`).json<any>();
          assert.equal(row.status, 'dispatched');
          assert.equal(row.swarmTaskId, retried.taskId);
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('POST /api/routines/:id/dispatch stamps lastTriggeredResetTime from the matching active pool', async () => {
      return withTempDir('web_routine_trigger_stamp_', async (dir) => {
        const resetTime = poolResetTime();
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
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
        const { server, port } = await startWebServer({
          configStore: store,
          sentryState: healthySentryState(store, resetTime),
          host: '127.0.0.1',
          port: 0,
        });

        try {
          const base = `http://127.0.0.1:${port}`;
          const routine = await ky
            .post(`${base}/api/routines`, {
              json: {
                title: 'Pre-reset sweep',
                prompt: 'Burn the remaining flash quota before it resets',
                repositoryId: 'agylity',
                cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
                triggerBeforeResetHours: 12,
              },
              retry: 0,
            })
            .json<any>();
          assert.ok(routine.id);
          assert.equal(routine.lastTriggeredResetTime, undefined);

          const triggered = await ky
            .post(`${base}/api/routines/${routine.id}/dispatch`, { retry: 0 })
            .json<any>();
          assert.equal(triggered.success, true);
          assert.ok(triggered.taskId);

          const row = await ky.get(`${base}/api/routines/${routine.id}`).json<any>();
          assert.equal(row.lastTaskId, triggered.taskId);
          assert.equal(row.lastTriggeredResetTime, resetTime);
          // The manual trigger burns the pool cycle so the coordinator cannot re-run it this cycle.
          assert.deepEqual(Object.values(row.lastTriggeredCycles ?? {}), [resetTime]);
        } finally {
          await closeWebServer(server);

          store.close();
        }
      });
    });

    it('PATCH /api/routines/:id rejects blank text and unusable burn limits, then applies a valid edit', async () => {
      return withWebServer(
        'web_routine_patch_guard_',
        { config: { coordinatorEnabled: true } },
        async ({ port }) => {
          const base = `http://127.0.0.1:${port}`;
          const routine = await ky
            .post(`${base}/api/routines`, {
              json: {
                title: 'Guarded routine',
                prompt: 'Original prompt',
                repositoryId: 'agylity',
                cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
                triggerBeforeResetHours: 12,
                minHeadroomPercent: 15,
              },
              retry: 0,
            })
            .json<any>();
          const url = `${base}/api/routines/${routine.id}`;

          const rejected: Array<Record<string, unknown>> = [
            { status: 'dispatched' },
            { attemptCount: 9 },
            { swarmTaskId: 'someone-elses-task' },
            { taskNumber: 99 },
            { title: '   ' },
            { title: '' },
            { title: 42 },
            { prompt: '' },
            { prompt: '  \t ' },
            { repositoryId: '' },
            { repositoryId: 7 },
            { triggerBeforeResetHours: 0 },
            { triggerBeforeResetHours: -1 },
            { triggerBeforeResetHours: 'abc' },
            { minHeadroomPercent: -1 },
            { minHeadroomPercent: 101 },
            { cascade: [] },
            { cascade: 'gemini-4-hydrogen' },
            { cascade: [{}] },
            { cascade: [{ model: 'gemini-9-turbo', effort: 'low' }] },
            // Lifecycle columns belong to the coordinator; a browser patch must not forge them.
            { lastTriggeredResetTime: '2099-01-01T00:00:00.000Z' },
            { lastTriggeredCycles: { gemini: '2099-01-01T00:00:00.000Z' } },
            { lastTaskId: 'task-elsewhere' },
            { prPolicy: 'bogus-policy' },
          ];
          for (const patch of rejected) {
            const res = await ky.patch(url, { json: patch, retry: 0, throwHttpErrors: false });
            assert.equal(
              res.status,
              400,
              `PATCH ${JSON.stringify(patch)} must be a 400, got ${res.status}`
            );
          }

          // 1e999 parses to Infinity, which is never a usable burn window.
          const infinite = await ky.patch(url, {
            headers: { 'Content-Type': 'application/json' },
            body: '{"triggerBeforeResetHours": 1e999}',
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(infinite.status, 400);

          // JSON has no NaN literal, so a client sending one fails to parse: still a 400, not a 200.
          const nan = await ky.patch(url, {
            headers: { 'Content-Type': 'application/json' },
            body: '{"minHeadroomPercent": NaN}',
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(nan.status, 400);

          const untouched = await ky.get(url).json<any>();
          assert.equal(untouched.title, 'Guarded routine');
          assert.equal(untouched.triggerBeforeResetHours, 12);
          assert.equal(untouched.minHeadroomPercent, 15);

          const updated = await ky
            .patch(url, {
              json: {
                title: 'Renamed routine',
                triggerBeforeResetHours: 6,
                minHeadroomPercent: 25,
                cascade: [
                  { model: 'gemini-4-hydrogen', effort: 'low' },
                  { model: 'claude-sonnet-5-5', effort: 'high' },
                ],
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(updated.title, 'Renamed routine');
          assert.equal(updated.triggerBeforeResetHours, 6);
          assert.equal(updated.minHeadroomPercent, 25);
          assert.deepEqual(updated.cascade, [
            { model: 'gemini-4-hydrogen', effort: 'low' },
            { model: 'claude-sonnet-5-5', effort: 'high' },
          ]);

          const reread = await ky.get(url).json<any>();
          assert.equal(reread.title, 'Renamed routine');
          assert.equal(reread.prompt, 'Original prompt');
          assert.deepEqual(reread.cascade, [
            { model: 'gemini-4-hydrogen', effort: 'low' },
            { model: 'claude-sonnet-5-5', effort: 'high' },
          ]);
        }
      );
    });

    it('PATCH /api/routines/:id clears a pinned PR policy back to inherit with null', async () => {
      return withWebServer(
        'web_routine_pr_policy_',
        { config: { coordinatorEnabled: true } },
        async ({ port }) => {
          const base = `http://127.0.0.1:${port}`;
          const routine = await ky
            .post(`${base}/api/routines`, {
              json: {
                title: 'Pinned policy routine',
                prompt: 'Keep the policy round-tripping',
                repositoryId: 'agylity',
                cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
                prPolicy: 'all',
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(routine.prPolicy, 'all');
          const url = `${base}/api/routines/${routine.id}`;

          const cleared = await ky.patch(url, { json: { prPolicy: null }, retry: 0 }).json<any>();
          assert.equal('prPolicy' in cleared, false, 'null means inherit, so no policy is stored');

          const reread = await ky.get(url).json<any>();
          assert.equal('prPolicy' in reread, false);

          const repinned = await ky
            .patch(url, { json: { prPolicy: 'docs_only' }, retry: 0 })
            .json<any>();
          assert.equal(repinned.prPolicy, 'docs_only');
        }
      );
    });

    it('PATCH /api/backlog/:id rejects blank text fields and still applies a valid edit', async () => {
      return withWebServer(
        'web_backlog_patch_guard_',
        { config: { coordinatorEnabled: true } },
        async ({ port }) => {
          const base = `http://127.0.0.1:${port}`;
          const backlog = await ky
            .post(`${base}/api/backlog`, {
              json: {
                title: 'Guarded backlog row',
                prompt: 'Original backlog prompt',
                repositoryId: 'agylity',
                cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
              },
              retry: 0,
            })
            .json<any>();
          const url = `${base}/api/backlog/${backlog.id}`;

          for (const patch of [
            { title: '   ' },
            { title: '' },
            { prompt: '' },
            { prompt: ' \t ' },
            { repositoryId: '' },
            { title: 7 },
            { cascade: [] },
            { cascade: 'gemini-4-hydrogen' },
            { cascade: [{}] },
            { cascade: [{ model: 'gemini-9-turbo', effort: 'low' }] },
          ]) {
            const res = await ky.patch(url, { json: patch, retry: 0, throwHttpErrors: false });
            assert.equal(
              res.status,
              400,
              `PATCH ${JSON.stringify(patch)} must be a 400, got ${res.status}`
            );
          }

          const untouched = await ky.get(url).json<any>();
          assert.equal(untouched.title, 'Guarded backlog row');
          assert.equal(untouched.prompt, 'Original backlog prompt');
          assert.equal(untouched.repositoryId, 'agylity');
          assert.deepEqual(untouched.cascade, [{ model: 'gemini-3.8-flash', effort: 'medium' }]);

          const updated = await ky
            .patch(url, {
              json: {
                title: 'Renamed backlog row',
                prompt: 'Rewritten prompt',
                cascade: [{ model: 'gemini-4-hydrogen', effort: 'low' }],
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(updated.title, 'Renamed backlog row');
          assert.equal(updated.prompt, 'Rewritten prompt');
          assert.deepEqual(updated.cascade, [{ model: 'gemini-4-hydrogen', effort: 'low' }]);
        }
      );
    });
  });

  describe('11. Routine Eligibility & Runner Heartbeat', () => {
    const runnerToken = 'swarm-secret-token-999';
    const runnerHeaders = { 'x-agylity-runner-token': runnerToken };
    const HEARTBEAT_TAIL_CAP = 16384;
    const ELIGIBILITY_STATES = new Set([
      'disabled',
      'running',
      'ready',
      'waiting_window',
      'cycle_complete',
      'cycle_failed',
      'pool_disabled',
      'low_headroom',
      'no_telemetry',
    ]);

    // The dashboard renders label/detail verbatim: a blank one is a broken card, not a style nit.
    const assertEligibility = (value: any, where: string): void => {
      assert.ok(value && typeof value === 'object', `${where}: eligibility must be an object`);
      assert.ok(
        ELIGIBILITY_STATES.has(value.state),
        `${where}: unexpected eligibility state ${String(value.state)}`
      );
      assert.equal(typeof value.label, 'string', `${where}: label must be a string`);
      assert.ok(value.label.length > 0, `${where}: label must not be empty`);
      assert.equal(typeof value.detail, 'string', `${where}: detail must be a string`);
      assert.ok(value.detail.length > 0, `${where}: detail must not be empty`);
    };

    it('returns an eligibility block alongside the routine on list, create, GET by id and PATCH', async () => {
      return withWebServer(
        'web_routine_eligibility_',
        { config: { coordinatorEnabled: true } },
        async ({ port }) => {
          const base = `http://127.0.0.1:${port}`;
          const createdRes = await ky.post(`${base}/api/routines`, {
            json: {
              title: 'Eligibility list routine',
              prompt: 'Audit the dispatch queue',
              repositoryId: 'agylity',
              cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
            },
            retry: 0,
          });
          assert.equal(createdRes.status, 201);
          const created = await createdRes.json<any>();
          const url = `${base}/api/routines/${created.id}`;

          assertEligibility(created.eligibility, 'POST /api/routines');
          assert.equal(created.title, 'Eligibility list routine');
          assert.equal(created.prompt, 'Audit the dispatch queue');
          assert.equal(created.repositoryId, 'agylity');
          assert.equal(created.enabled, true);
          assert.deepEqual(created.cascade, [{ model: 'gemini-3.8-flash', effort: 'medium' }]);

          const listRes = await ky.get(`${base}/api/routines`, { retry: 0 });
          assert.equal(listRes.status, 200);
          const list = await listRes.json<any[]>();
          assert.equal(list.length, 1);
          const listed = list[0];
          assertEligibility(listed.eligibility, 'GET /api/routines');
          assert.equal(listed.id, created.id);
          assert.equal(listed.taskNumber, created.taskNumber);
          assert.equal(listed.title, 'Eligibility list routine');
          assert.equal(listed.repositoryId, 'agylity');
          assert.deepEqual(listed.cascade, [{ model: 'gemini-3.8-flash', effort: 'medium' }]);

          const fetched = await ky.get(url, { retry: 0 }).json<any>();
          assertEligibility(fetched.eligibility, 'GET /api/routines/:id');
          assert.equal(fetched.id, created.id);
          assert.equal(fetched.title, 'Eligibility list routine');

          const patchedRes = await ky.patch(url, {
            json: { title: 'Renamed eligibility routine', minHeadroomPercent: 30 },
            retry: 0,
          });
          assert.equal(patchedRes.status, 200);
          const patched = await patchedRes.json<any>();
          assertEligibility(patched.eligibility, 'PATCH /api/routines/:id');
          assert.equal(patched.id, created.id);
          assert.equal(patched.title, 'Renamed eligibility routine');
          assert.equal(patched.minHeadroomPercent, 30);
        }
      );
    });

    it("reports 'disabled' for a disabled routine and 'no_telemetry' when no quota telemetry is live", async () => {
      return withWebServer(
        'web_routine_eligibility_states_',
        { config: { coordinatorEnabled: true } },
        async ({ port }) => {
          const base = `http://127.0.0.1:${port}`;
          const disabled = await ky
            .post(`${base}/api/routines`, {
              json: {
                title: 'Paused routine',
                prompt: 'Never dispatch me',
                repositoryId: 'agylity',
                cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
                enabled: false,
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(disabled.enabled, false);
          assertEligibility(disabled.eligibility, 'POST disabled routine');
          assert.equal(disabled.eligibility.state, 'disabled');

          const live = await ky
            .post(`${base}/api/routines`, {
              json: {
                title: 'Live routine',
                prompt: 'Dispatch me when telemetry exists',
                repositoryId: 'agylity',
                cascade: [{ model: 'gemini-3.8-flash', effort: 'medium' }],
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(live.enabled, true);
          assertEligibility(live.eligibility, 'POST enabled routine');
          assert.equal(live.eligibility.state, 'no_telemetry');

          const list = await ky.get(`${base}/api/routines`, { retry: 0 }).json<any[]>();
          const byId = new Map(list.map((rt) => [rt.id, rt]));
          assert.equal(byId.get(disabled.id)?.eligibility.state, 'disabled');
          assert.equal(byId.get(live.id)?.eligibility.state, 'no_telemetry');
          for (const rt of list) assertEligibility(rt.eligibility, 'GET /api/routines');
        }
      );
    });

    it('accepts a claimed task heartbeat, streams the output tail and truncates it to the last 16384 chars', async () => {
      return withWebServer(
        'web_heartbeat_output_',
        {
          config: {
            coordinatorEnabled: true,
            runnerSharedSecret: runnerToken,
          },
        },
        async ({ port }) => {
          const base = `http://127.0.0.1:${port}`;
          const disp = await ky
            .post(`${base}/api/dispatch`, {
              json: { repositoryId: 'agylity', prompt: 'Stream your output', allowOverage: true },
              retry: 0,
            })
            .json<any>();
          assert.ok(disp.taskId);

          const poll = await ky
            .post(`${base}/api/tasks/poll`, {
              headers: runnerHeaders,
              json: { runnerId: 'runner-hb', timeoutMs: 0 },
              retry: 0,
            })
            .json<any>();
          assert.equal(poll.task?.id, disp.taskId);
          assert.equal(poll.task?.status, 'claimed');

          const first = await ky
            .post(`${base}/api/runners/heartbeat`, {
              headers: runnerHeaders,
              json: {
                taskId: disp.taskId,
                runnerId: 'runner-hb',
                leaseDurationMs: 60000,
                outputTail: 'compiling...\nok',
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(first.leaseOk, true);
          assert.equal(first.status, 'claimed');
          assert.equal(first.task?.id, disp.taskId);
          assert.equal(first.task?.output, 'compiling...\nok');

          // 20000 chars: only the last 16384 may be persisted.
          const longTail = 'H'.repeat(5000) + 'T'.repeat(15000);
          const second = await ky
            .post(`${base}/api/runners/heartbeat`, {
              headers: runnerHeaders,
              json: {
                taskId: disp.taskId,
                runnerId: 'runner-hb',
                leaseDurationMs: 60000,
                outputTail: longTail,
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(second.leaseOk, true);
          assert.equal(second.task.output.length, HEARTBEAT_TAIL_CAP);
          assert.equal(second.task.output, longTail.slice(-HEARTBEAT_TAIL_CAP));
          assert.notEqual(second.task.output, longTail);

          const row = await ky.get(`${base}/api/tasks/${disp.taskId}`, { retry: 0 }).json<any>();
          assert.equal(row.status, 'claimed');
          assert.equal(row.output.length, HEARTBEAT_TAIL_CAP);
          assert.equal(row.output, longTail.slice(-HEARTBEAT_TAIL_CAP));
        }
      );
    });

    it('answers 409 leaseOk:false for a terminal task and leaves its output untouched', async () => {
      return withWebServer(
        'web_heartbeat_terminal_',
        {
          config: {
            coordinatorEnabled: true,
            runnerSharedSecret: runnerToken,
          },
        },
        async ({ port }) => {
          const base = `http://127.0.0.1:${port}`;
          const disp = await ky
            .post(`${base}/api/dispatch`, {
              json: { repositoryId: 'agylity', prompt: 'Dies mid-run', allowOverage: true },
              retry: 0,
            })
            .json<any>();

          await ky.post(`${base}/api/tasks/poll`, {
            headers: runnerHeaders,
            json: { runnerId: 'runner-hb', timeoutMs: 0 },
            retry: 0,
          });

          const warm = await ky
            .post(`${base}/api/runners/heartbeat`, {
              headers: runnerHeaders,
              json: {
                taskId: disp.taskId,
                runnerId: 'runner-hb',
                leaseDurationMs: 60000,
                outputTail: 'before-terminal',
              },
              retry: 0,
            })
            .json<any>();
          assert.equal(warm.leaseOk, true);
          assert.equal(warm.task.output, 'before-terminal');

          const failed = await ky
            .post(`${base}/api/tasks/${disp.taskId}/status`, {
              headers: runnerHeaders,
              json: { status: 'failed', error: 'runner crashed', runnerId: 'runner-hb' },
              retry: 0,
            })
            .json<any>();
          assert.equal(failed.task.status, 'failed');

          const refusedRes = await ky.post(`${base}/api/runners/heartbeat`, {
            headers: runnerHeaders,
            json: {
              taskId: disp.taskId,
              runnerId: 'runner-hb',
              leaseDurationMs: 60000,
              outputTail: 'after-terminal-must-not-land',
            },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(refusedRes.status, 409);
          const refused = await refusedRes.json<any>();
          assert.equal(refused.leaseOk, false);
          assert.equal(refused.status, 'failed');
          assert.equal(refused.task.status, 'failed');
          assert.equal(refused.task.output, 'before-terminal');

          const row = await ky.get(`${base}/api/tasks/${disp.taskId}`, { retry: 0 }).json<any>();
          assert.equal(row.status, 'failed');
          assert.equal(row.error, 'runner crashed');
          assert.equal(row.output, 'before-terminal');
        }
      );
    });

    it('rejects heartbeats without a runner token, without a taskId, or for an unknown task', async () => {
      return withWebServer(
        'web_heartbeat_guards_',
        {
          config: {
            coordinatorEnabled: true,
            runnerSharedSecret: runnerToken,
          },
        },
        async ({ port }) => {
          const base = `http://127.0.0.1:${port}`;
          const url = `${base}/api/runners/heartbeat`;

          const anonymous = await ky.post(url, {
            json: { taskId: 'any-task' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(anonymous.status, 401);

          const wrongToken = await ky.post(url, {
            headers: { 'x-agylity-runner-token': 'not-the-secret' },
            json: { taskId: 'any-task' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(wrongToken.status, 401);

          const missingTask = await ky.post(url, {
            headers: runnerHeaders,
            json: { runnerId: 'runner-hb' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(missingTask.status, 400);

          const unknown = await ky.post(url, {
            headers: runnerHeaders,
            json: { taskId: 'nope', runnerId: 'runner-hb' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(unknown.status, 404);
        }
      );
    });

    it('serves a single task by id without shadowing poll, status, cancel or retry', async () => {
      return withWebServer(
        'web_task_by_id_',
        {
          config: {
            coordinatorEnabled: true,
            runnerSharedSecret: runnerToken,
          },
        },
        async ({ port }) => {
          const base = `http://127.0.0.1:${port}`;
          const disp = await ky
            .post(`${base}/api/dispatch`, {
              json: { repositoryId: 'agylity', prompt: 'Inspect me by id', allowOverage: true },
              retry: 0,
            })
            .json<any>();
          assert.ok(disp.taskId);

          const fetchedRes = await ky.get(`${base}/api/tasks/${disp.taskId}`, { retry: 0 });
          assert.equal(fetchedRes.status, 200);
          const fetched = await fetchedRes.json<any>();
          assert.equal(fetched.id, disp.taskId);
          assert.equal(fetched.repositoryId, 'agylity');
          assert.equal(fetched.prompt, 'Inspect me by id');
          assert.equal(fetched.status, 'queued');

          const missingRes = await ky.get(`${base}/api/tasks/nope`, {
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(missingRes.status, 404);
          const missing = await missingRes.json<any>();
          assert.match(String(missing.error), /nope/);

          // Route-order regression guard: the id route must not swallow the runner subroutes.
          const poll = await ky
            .post(`${base}/api/tasks/poll`, {
              headers: runnerHeaders,
              json: { runnerId: 'runner-hb', timeoutMs: 0 },
              retry: 0,
            })
            .json<any>();
          assert.equal(poll.task?.id, disp.taskId);
          assert.equal(poll.task?.status, 'claimed');

          const statusRes = await ky.post(`${base}/api/tasks/${disp.taskId}/status`, {
            headers: runnerHeaders,
            json: { status: 'executing', runnerId: 'runner-hb' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(statusRes.status, 200);

          const afterStatus = await ky
            .get(`${base}/api/tasks/${disp.taskId}`, { retry: 0 })
            .json<any>();
          assert.equal(afterStatus.status, 'executing');

          const cancelRes = await ky.post(`${base}/api/tasks/${disp.taskId}/cancel`, {
            headers: runnerHeaders,
            json: {},
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(cancelRes.status, 200);

          const retryRes = await ky.post(`${base}/api/tasks/${disp.taskId}/retry`, {
            headers: runnerHeaders,
            json: {},
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(retryRes.status, 200);
          const retried = await retryRes.json<any>();
          assert.equal(retried.success, true);
          assert.notEqual(retried.task?.id, disp.taskId);
        }
      );
    });
  });
  describe('12. Alert History & Dispatch Eligibility Preview', () => {
    const runnerToken = 'swarm-secret-token-999';

    const poolState = (remainingFraction: number, resetTime: string) => ({
      version: 1 as const,
      lastProbeAt: new Date().toISOString(),
      lastProbeSource: 'connect_rpc' as const,
      pools: {
        gemini: {
          resetTime,
          remainingFraction,
          firedMilestones: [],
          lastAlertSentAt: null,
        },
      },
    });

    it('GET /api/alerts/events paginates the ledger newest-first with a keyset cursor', async () => {
      return withTempDir('web_alert_events_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {});
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        const resetTime = new Date(Date.now() + 6 * 3600 * 1000).toISOString();

        let server: http.Server | undefined;
        try {
          for (let i = 0; i < 3; i++) {
            sentryState.recordDeliveredAlert({
              poolId: i === 1 ? 'claude' : 'gemini',
              resetTime,
              milestoneHours: 12 - i,
              headroomPercent: 40 + i,
              channels: { console: { success: true } },
              firedAt: `2026-11-20T1${i}:00:00.000Z`,
            });
          }

          const started = await startWebServer({
            configStore: store,
            sentryState,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          const baseUrl = `http://127.0.0.1:${started.port}`;

          const firstPage = await ky.get(`${baseUrl}/api/alerts/events?limit=2`).json<any>();
          assert.equal(firstPage.events.length, 2);
          assert.equal(firstPage.events[0].kind, 'milestone');
          assert.equal(firstPage.events[0].milestoneHours, 10);
          assert.equal(firstPage.events[0].poolId, 'gemini');
          assert.equal(firstPage.events[0].firedAt, '2026-11-20T12:00:00.000Z');
          assert.equal(firstPage.events[0].headroomPercent, 42);
          assert.equal(firstPage.events[0].resetTime, resetTime);
          assert.deepEqual(firstPage.events[0].channels, { console: { success: true } });
          assert.equal(typeof firstPage.events[0].id, 'number');
          assert.ok(firstPage.nextBefore);

          const secondPage = await ky
            .get(
              `${baseUrl}/api/alerts/events?limit=2&before=${encodeURIComponent(firstPage.nextBefore)}`
            )
            .json<any>();
          assert.equal(secondPage.events.length, 1);
          assert.equal(secondPage.events[0].milestoneHours, 12);
          assert.equal(secondPage.nextBefore, null);

          const filtered = await ky.get(`${baseUrl}/api/alerts/events?pool=claude`).json<any>();
          assert.deepEqual(
            filtered.events.map((event: any) => event.poolId),
            ['claude']
          );

          const clamped = await ky.get(`${baseUrl}/api/alerts/events?limit=9999`).json<any>();
          assert.equal(clamped.events.length, 3);

          const cleared = await ky.delete(`${baseUrl}/api/alerts/events`).json<any>();
          assert.equal(cleared.cleared, 3);
          const afterClear = await ky.get(`${baseUrl}/api/alerts/events`).json<any>();
          assert.equal(afterClear.events.length, 0);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/dispatch/eligibility refuses while the coordinator is disabled', async () => {
      return withTempDir('web_eligibility_coordinator_off_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: false,
          defaultDispatchModel: 'gemini-3.8-flash',
        });
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        sentryState.setState(poolState(0.95, new Date(Date.now() + 6 * 3600 * 1000).toISOString()));

        let server: http.Server | undefined;
        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          // allowOverage clears the floor, so only the coordinator gate can refuse this.
          const verdict = await ky
            .get(`http://127.0.0.1:${started.port}/api/dispatch/eligibility?allowOverage=1`)
            .json<any>();
          assert.equal(verdict.accepts, false);
          assert.equal(verdict.code, 'COORDINATOR_DISABLED');
          assert.match(verdict.reason, /alerting-only mode/);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/dispatch/eligibility reports the safety-floor block and an online runner', async () => {
      return withTempDir('web_eligibility_blocked_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          runnerSharedSecret: runnerToken,
          minDispatchHeadroomPercent: 10,
          defaultDispatchModel: 'gemini-4-hydrogen',
        });
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        const resetTime = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
        sentryState.setState(poolState(0.05, resetTime));

        let server: http.Server | undefined;
        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;
          const baseUrl = `http://127.0.0.1:${started.port}`;

          // A poll registers the runner as idle, which is what makes it "online".
          const pollRes = await ky.post(`${baseUrl}/api/tasks/poll`, {
            headers: { 'x-agylity-runner-token': runnerToken },
            json: { runnerId: 'runner-online-1', runnerName: 'Online Runner' },
          });
          assert.equal(pollRes.status, 200);

          const blocked = await ky.get(`${baseUrl}/api/dispatch/eligibility`).json<any>();
          assert.equal(blocked.accepts, false);
          assert.equal(blocked.code, 'OVERAGE_PROTECTION_TRIGGERED');
          assert.ok(blocked.reason);
          assert.equal(blocked.model, 'gemini-4-hydrogen');
          assert.equal(blocked.poolGroup, 'gemini');
          assert.equal(blocked.floorPercent, 10);
          assert.equal(blocked.allowOverage, false);
          assert.equal(blocked.willRunNow, true);
          assert.equal(blocked.runners.online, 1);
          assert.deepEqual(blocked.warnings, []);
          assert.equal(blocked.pool.poolId, 'gemini');
          assert.equal(blocked.pool.effectivePercent, 5);
          assert.equal(blocked.pool.limitingWindow, 'weekly');
          assert.equal(blocked.pool.resetTime, resetTime);
          assert.equal(blocked.pool.weeklyPercent, 5);
          assert.equal(blocked.pool.shortTermPercent, null);
          assert.equal(blocked.telemetry.probeSource, 'connect_rpc');
          assert.equal(blocked.autonomy.quenched, false);
          assert.equal(blocked.autonomy.remainingMs, 0);
          assert.ok(blocked.evaluatedAt);

          // allowOverage is the documented override for the safety floor.
          const overridden = await ky
            .get(`${baseUrl}/api/dispatch/eligibility?allowOverage=1`)
            .json<any>();
          assert.equal(overridden.accepts, true);
          assert.equal(overridden.allowOverage, true);
          assert.equal(overridden.code, null);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });

    it('GET /api/dispatch/eligibility keeps accepts=true when no runner is online', async () => {
      return withTempDir('web_eligibility_no_runner_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          minDispatchHeadroomPercent: 10,
          defaultDispatchModel: 'gemini-3.8-flash',
        });
        const sentryState = new SentryStateManager({ db: store.getDatabase() });
        const resetTime = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
        sentryState.setState(poolState(0.8, resetTime));

        let server: http.Server | undefined;
        try {
          const started = await startWebServer({
            configStore: store,
            sentryState,
            host: '127.0.0.1',
            port: 0,
          });
          server = started.server;

          const preview = await ky
            .get(`http://127.0.0.1:${started.port}/api/dispatch/eligibility`)
            .json<any>();
          // Runner availability must never influence the gate: the task queues, it is still accepted.
          assert.equal(preview.accepts, true);
          assert.equal(preview.code, null);
          assert.equal(preview.willRunNow, false);
          assert.equal(preview.runners.online, 0);
          assert.deepEqual(preview.warnings, ['No runner online: the task will queue, not run.']);
          assert.equal(preview.pool.effectivePercent, 80);
        } finally {
          if (server) await closeWebServer(server);

          store.close();
        }
      });
    });
  });
});

describe('Web: Antigravity CLI version reporting', () => {
  const agyUpdaterStub = (version: string | null) => ({
    getVersion: async () => version,
    getCachedVersion: () => version,
    invalidate: () => {},
    update: async () => ({ before: version, after: version, updated: false }),
  });

  it('keeps /api/health strictly cache-only without calling agyUpdater.getVersion()', async () => {
    return withTempDir('web_agy_health_cache_only_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), {});
      let server: http.Server | undefined;
      let getVersionCalls = 0;

      try {
        const started = await startWebServer({
          configStore: store,
          host: '127.0.0.1',
          port: 0,
          agyUpdater: {
            getVersion: async () => {
              getVersionCalls += 1;
              return '0.9.9';
            },
            getCachedVersion: () => '0.4.2',
            invalidate: () => {},
            update: async () => ({ before: '0.4.2', after: '0.4.2', updated: false }),
          },
        });
        server = started.server;

        const health = await ky.get(`http://127.0.0.1:${started.port}/api/health`).json<any>();
        assert.equal(health.status, 'ok');
        assert.equal(health.agyVersion, '0.4.2');
        assert.equal(getVersionCalls, 0);
      } finally {
        if (server) await closeWebServer(server);

        store.close();
      }
    });
  });

  it('answers /api/health with a null version when agy could not be probed', async () => {
    return withWebServer(
      'web_agy_version_unknown_',
      { config: {}, server: { agyUpdater: agyUpdaterStub(null) } },
      async ({ started }) => {
        const health = await ky.get(`http://127.0.0.1:${started.port}/api/health`).json<any>();
        assert.equal(health.status, 'ok');
        assert.equal(health.agyVersion, null);
      }
    );
  });

  it('serves flat pool-group percentages and agyVersion on GET /api/summary', async () => {
    return withTempDir('web_summary_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), {});
      const state = new SentryStateManager(path.join(dir, 'state.json'));
      const resetTime = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
      // Gemini's former hydrogen/argon pools now report as one merged pool group.
      state.updatePoolQuota('gemini', 0.876, resetTime);
      state.updatePoolQuota('claude', 0.25, resetTime);
      let server: http.Server | undefined;

      try {
        const started = await startWebServer({
          configStore: store,
          sentryState: state,
          host: '127.0.0.1',
          port: 0,
          agyUpdater: agyUpdaterStub('1.5.11'),
        });
        server = started.server;

        const summary = await ky.get(`http://127.0.0.1:${started.port}/api/summary`).json<any>();
        assert.equal(summary.geminiPercent, 87);
        assert.equal(summary.claudePercent, 25);
        assert.equal(summary.agyVersion, '1.5.11');
        assert.equal(summary.geminiResetTime, resetTime);
        assert.equal(summary.claudeResetTime, resetTime);
        assert.equal(summary.nextResetTime, resetTime);
        assert.ok(summary.nextResetHours > 23.5 && summary.nextResetHours <= 24);
        assert.equal(summary.runnersOnline, 0);
        assert.equal(summary.tasksActive, 0);
        assert.equal(summary.backlogPending, 0);
        assert.equal(summary.remainingCredits, null);
        assert.equal(summary.autonomyQuenched, false);
      } finally {
        if (server) await closeWebServer(server);

        store.close();
      }
    });
  });

  it('reports runner, queue, credit and autonomy metrics on GET /api/summary', async () => {
    return withTempDir('web_summary_metrics_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), {
        coordinatorEnabled: true,
        routinesEnabled: true,
      });
      const coordinator = new Coordinator({ configStore: store });
      const queue = coordinator.queue;
      queue.runners.registerRunnerHeartbeat({
        runnerId: 'r-online',
        name: 'online',
        status: 'busy',
        activeTaskId: 'task-x',
      });
      queue.runners.registerRunnerHeartbeat({ runnerId: 'r-idle', name: 'idle', status: 'idle' });
      queue.runners.registerRunnerHeartbeat({
        runnerId: 'r-offline',
        name: 'offline',
        status: 'offline',
      });
      const enqueue = (prompt: string) =>
        queue.enqueue({
          repositoryName: 'agylity',
          repositoryPath: '/repos/agylity',
          prompt,
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          prPolicy: 'all',
          pushBranch: false,
          autoCreatePr: false,
        });
      const claimed = enqueue('claimed');
      const executing = enqueue('executing');
      enqueue('queued');
      const rawDb = store.getDatabase().getRawDb();
      rawDb.prepare("UPDATE swarm_tasks SET status = 'claimed' WHERE id = ?").run(claimed.id);
      rawDb.prepare("UPDATE swarm_tasks SET status = 'executing' WHERE id = ?").run(executing.id);
      queue.createBacklogTask({ title: 'Pending item', prompt: 'p', repositoryId: 'agylity' });
      const paused = queue.createBacklogTask({
        title: 'Paused item',
        prompt: 'p',
        repositoryId: 'agylity',
      });
      queue.updateBacklogTask(paused.id, { status: 'paused' });
      coordinator.setLastManualDispatchAt(Date.now());
      const resetTime = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
      const quotaClient: QuotaClient = {
        fetchQuota: async () => [],
        getCachedSnapshots: () => [
          {
            poolId: 'gemini',
            poolGroup: 'gemini',
            displayName: 'Gemini Models',
            remainingFraction: 0.5,
            resetTime,
            hoursUntilReset: 5,
            models: ['gemini-4-hydrogen'],
            remainingCredits: 17,
          },
        ],
      };
      let server: http.Server | undefined;

      try {
        const started = await startWebServer({
          configStore: store,
          coordinator,
          quotaClient,
          host: '127.0.0.1',
          port: 0,
        });
        server = started.server;

        const summary = await ky.get(`http://127.0.0.1:${started.port}/api/summary`).json<any>();
        assert.equal(summary.runnersOnline, 2);
        assert.equal(summary.runnersBusy, 1);
        assert.equal(summary.runnersTotal, 3);
        assert.equal(summary.tasksActive, 2);
        assert.equal(summary.tasksQueued, 1);
        assert.equal(summary.backlogPending, 1);
        assert.equal(summary.backlogPaused, 1);
        assert.equal(summary.remainingCredits, 17);
        assert.equal(summary.coordinatorEnabled, true);
        assert.equal(summary.routinesEnabled, true);
        assert.equal(summary.autonomyQuenched, true);
        assert.ok(summary.autonomyRemainingMs > 0);
      } finally {
        if (server) await closeWebServer(server);

        store.close();
      }
    });
  });

  it('sets and clears autonomy quench via POST/DELETE /api/coordinator/quench', async () => {
    return withWebServer(
      'web_quench_',
      { config: { coordinatorEnabled: true } },
      async ({ started }) => {
        const baseUrl = `http://127.0.0.1:${started.port}`;

        const badRes = await ky.post(`${baseUrl}/api/coordinator/quench`, {
          json: { durationMinutes: 0 },
          throwHttpErrors: false,
        });
        assert.equal(badRes.status, 400);

        const setRes = await ky
          .post(`${baseUrl}/api/coordinator/quench`, { json: { durationMinutes: 90 } })
          .json<any>();
        assert.equal(setRes.quenched, true);
        assert.ok(setRes.remainingMs > 89 * 60_000);
        assert.equal(typeof setRes.until, 'string');

        const quenchedForecast = await ky.get(`${baseUrl}/api/dispatch/forecast`).json<any>();
        assert.equal(quenchedForecast.state, 'quenched');

        const clearRes = await ky.delete(`${baseUrl}/api/coordinator/quench`).json<any>();
        assert.equal(clearRes.quenched, false);
        assert.equal(clearRes.remainingMs, 0);
        assert.equal(clearRes.until, null);

        const resumedForecast = await ky.get(`${baseUrl}/api/dispatch/forecast`).json<any>();
        assert.notEqual(resumedForecast.state, 'quenched');
      }
    );
  });

  it('serves the synthesized dispatch forecast on GET /api/dispatch/forecast', async () => {
    return withWebServer(
      'web_forecast_',
      { config: { coordinatorEnabled: true } },
      async ({ started }) => {
        const forecast = await ky
          .get(`http://127.0.0.1:${started.port}/api/dispatch/forecast`)
          .json<any>();
        assert.equal(typeof forecast.headline, 'string');
        assert.equal(forecast.state, 'holding');
        assert.equal(forecast.tone, 'holding');
        assert.deepEqual(Object.keys(forecast.gates).sort(), ['backlog', 'manual', 'routines']);
        assert.equal(typeof forecast.gates.manual.reason, 'string');
        assert.equal(forecast.overageAllowed, false);
        assert.ok(Array.isArray(forecast.warnings));
        assert.ok(forecast.warnings.includes('0 runners online'));
      }
    );
  });

  describe('GitHub Backlog Sync (#14)', () => {
    it('resolves repoSlug from cloneUrl, id, name, or local git origin remote', async () => {
      // Unused: these cases resolve before the origin-remote fallback runs.
      const unusedExec = async () => {
        throw new Error('unused');
      };
      assert.equal(
        await resolveGithubRepoSlug(
          {
            id: 'agylity',
            name: 'agylity',
            path: '/repos/agylity',
            cloneUrl: 'https://github.com/OtterBoops/agylity.git',
          },
          unusedExec
        ),
        'OtterBoops/agylity'
      );

      assert.equal(
        await resolveGithubRepoSlug(
          {
            id: 'agylity',
            name: 'agylity',
            path: '/repos/agylity',
            cloneUrl: 'git@github.com:OtterBoops/agylity.git',
          },
          unusedExec
        ),
        'OtterBoops/agylity'
      );

      assert.equal(
        await resolveGithubRepoSlug(
          {
            id: 'OtterBoops/agylity',
            name: 'agylity',
            path: '/repos/agylity',
          },
          unusedExec
        ),
        'OtterBoops/agylity'
      );

      assert.equal(
        await resolveGithubRepoSlug(
          {
            id: 'agylity',
            name: 'OtterBoops/agylity',
            path: '/repos/agylity',
          },
          unusedExec
        ),
        'OtterBoops/agylity'
      );

      const fromGitOrigin = await resolveGithubRepoSlug(
        {
          id: 'agylity',
          name: 'agylity',
          path: '/repos/agylity',
        },
        async () => ({ stdout: 'https://github.com/OtterBoops/agylity.git\n', stderr: '' })
      );
      assert.equal(fromGitOrigin, 'OtterBoops/agylity');

      const unresolvable = await resolveGithubRepoSlug(
        {
          id: 'agylity',
          name: 'agylity',
          path: '/repos/agylity',
        },
        async () => {
          throw new Error('not a git repo');
        }
      );
      assert.equal(unresolvable, undefined);
    });

    it('reports unresolvable repos in failedRepos via POST /api/backlog/sync-github', async () => {
      return withWebServer(
        'web_backlog_sync_unresolvable_',
        {
          config: (dir) => ({
            coordinatorEnabled: true,
            repositories: [
              {
                id: 'local-only',
                name: 'local-only',
                path: path.join(dir, 'missing'),
                defaultBranch: 'main',
              },
            ],
          }),
        },
        async ({ started }) => {
          const body = await ky
            .post(`http://127.0.0.1:${started.port}/api/backlog/sync-github`, { retry: 0 })
            .json<any>();

          assert.equal(body.success, false);
          assert.equal(body.importedCount, 0);
          assert.deepEqual(body.failedRepos, ['local-only']);
          assert.equal(body.failures.length, 1);
          assert.equal(body.failures[0].repositoryId, 'local-only');
          assert.match(body.failures[0].reason, /cannot resolve GitHub owner\/repo/);
        }
      );
    });

    it('imports issues via repo.name / git origin and re-imports previously canceled issues', async () => {
      return withTempDir('web_backlog_sync_canceled_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          githubBacklogLabel: 'backlog',
          repositories: [
            {
              id: 'repo-by-name',
              name: 'OtterBoops/repo-one',
              path: path.join(dir, 'one'),
              defaultBranch: 'main',
            },
            {
              id: 'repo-by-git',
              name: 'repo-two',
              path: path.join(dir, 'two'),
              defaultBranch: 'main',
            },
          ],
        });
        const coordinator = new Coordinator({ configStore: store });

        try {
          const canceledRow = coordinator.queue.createBacklogTask({
            title: '[GH #10] Previously canceled',
            prompt: 'Old prompt',
            repositoryId: 'repo-by-name',
            githubIssueNumber: 10,
          });
          coordinator.queue.updateBacklogTask(canceledRow.id, { status: 'canceled' });

          coordinator.queue.createBacklogTask({
            title: '[GH #11] Still pending',
            prompt: 'Active prompt',
            repositoryId: 'repo-by-name',
            githubIssueNumber: 11,
          });

          const requestedSlugs: string[] = [];
          const mockRes = createMockResponse();
          await handleSyncGithubBacklog(
            {} as http.IncomingMessage,
            mockRes.res,
            { configStore: store, coordinator },
            'POST',
            {
              execFileAsync: async () => ({
                stdout: 'git@github.com:OtterBoops/repo-two.git\n',
                stderr: '',
              }),
              listOpenIssues: async (slug) => {
                requestedSlugs.push(slug);
                if (slug === 'OtterBoops/repo-one') {
                  return {
                    ok: true,
                    truncated: false,
                    issues: [
                      { number: 10, title: 'Reopened issue', body: 'Should re-import' },
                      { number: 11, title: 'Already active', body: 'Should skip' },
                    ],
                  };
                }
                return {
                  ok: true,
                  truncated: false,
                  issues: [{ number: 20, title: 'From git origin', body: 'Origin body' }],
                };
              },
            }
          );

          assert.equal(mockRes.getStatus(), 200);
          assert.deepEqual(requestedSlugs, ['OtterBoops/repo-one', 'OtterBoops/repo-two']);
          assert.deepEqual(mockRes.getBody(), {
            success: true,
            importedCount: 2,
            canceledCount: 0,
            label: 'backlog',
            failedRepos: [],
            failures: [],
          });

          const tasks = coordinator.queue.listBacklogTasks();
          const reimported = tasks.filter(
            (t) =>
              t.repositoryId === 'repo-by-name' &&
              t.githubIssueNumber === 10 &&
              t.status === 'pending'
          );
          assert.equal(reimported.length, 1);
          assert.equal(reimported[0]?.title, '[GH #10] Reopened issue');

          const activeDuplicates = tasks.filter(
            (t) => t.repositoryId === 'repo-by-name' && t.githubIssueNumber === 11
          );
          assert.equal(activeDuplicates.length, 1);

          const fromOrigin = tasks.filter(
            (t) => t.repositoryId === 'repo-by-git' && t.githubIssueNumber === 20
          );
          assert.equal(fromOrigin.length, 1);
        } finally {
          store.close();
        }
      });
    });

    it('carries issue relationships into the imported prompt and drops a stale directive on refresh', async () => {
      return withTempDir('web_backlog_sync_relations_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          repositories: [
            {
              id: 'repo-one',
              name: 'OtterBoops/agylity',
              path: path.join(dir, 'one'),
              defaultBranch: 'main',
            },
          ],
        });
        const coordinator = new Coordinator({ configStore: store });

        try {
          const stale = coordinator.queue.createBacklogTask({
            title: '[GH #31] Waited on a blocker',
            prompt:
              'Base body\n\n[Relationships: #31 is blocked by #49 ("old", open). Treat this as context only: nothing.]',
            repositoryId: 'repo-one',
            githubIssueNumber: 31,
          });
          const unread = coordinator.queue.createBacklogTask({
            title: '[GH #32] Relationship read fails',
            prompt:
              'Other body\n\n[Relationships: #32 is blocked by #50 ("kept", open). Treat this as context only: nothing.]',
            repositoryId: 'repo-one',
            githubIssueNumber: 32,
          });

          const mockRes = createMockResponse();
          await handleSyncGithubBacklog(
            {} as http.IncomingMessage,
            mockRes.res,
            { configStore: store, coordinator },
            'POST',
            {
              listOpenIssues: async () => ({
                ok: true,
                truncated: false,
                issues: [
                  { number: 30, title: 'Relationships', body: 'Body 30' },
                  { number: 31, title: 'Waited on a blocker', body: 'Base body' },
                  { number: 32, title: 'Relationship read fails', body: 'Other body' },
                ],
              }),
              listIssueRelations: async (_slug: string, issueNumber: number) => {
                if (issueNumber === 32) return { ok: false, reason: 'dependency read exploded' };
                if (issueNumber === 31) {
                  return { ok: true, relations: { blockedBy: [], blocking: [], subIssues: [] } };
                }
                return {
                  ok: true,
                  relations: {
                    blockedBy: [{ number: 49, title: 'Credential leak', state: 'open' }],
                    blocking: [{ number: 53, title: 'Mirror race', state: 'open' }],
                    parent: { number: 40, title: 'Runner hardening', state: 'open' },
                    subIssues: [{ number: 60, title: 'Sibling', state: 'closed' }],
                  },
                };
              },
            }
          );

          assert.equal(mockRes.getStatus(), 200);
          const tasks = coordinator.queue.listBacklogTasks();

          const imported = tasks.find((task) => task.githubIssueNumber === 30);
          assert.ok(imported, 'expected the issue to be imported');
          assert.ok(imported.prompt.startsWith('Body 30'));
          assert.match(imported.prompt, /#30 is blocked by #49 \("Credential leak", open\)/);
          assert.match(imported.prompt, /blocking #53 \("Mirror race", open\)/);
          assert.match(imported.prompt, /a sub-issue of #40 \("Runner hardening", open\)/);
          assert.match(imported.prompt, /the parent of #60 \("Sibling", closed\)/);

          assert.equal(
            tasks.find((task) => task.id === stale.id)?.prompt,
            'Base body',
            'a row whose relationships are gone must not keep a stale directive'
          );

          assert.match(
            tasks.find((task) => task.id === unread.id)?.prompt ?? '',
            /#32 is blocked by #50/,
            'a failed relationship read must leave the stored directive intact'
          );
        } finally {
          store.close();
        }
      });
    });

    it('skips relationship refreshes for pending backlog rows absent from a non-truncated listing', async () => {
      return withTempDir('web_backlog_sync_skip_closed_refresh_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          repositories: [
            {
              id: 'repo-one',
              name: 'OtterBoops/agylity',
              path: path.join(dir, 'one'),
              defaultBranch: 'main',
            },
          ],
        });
        const coordinator = new Coordinator({ configStore: store });

        try {
          const openRow = coordinator.queue.createBacklogTask({
            title: '[GH #31] Still open',
            prompt: 'Open body',
            repositoryId: 'repo-one',
            githubIssueNumber: 31,
          });
          const closedRow = coordinator.queue.createBacklogTask({
            title: '[GH #32] Closed on GitHub',
            prompt:
              'Closed body\n\n[Relationships: #32 is blocked by #50 ("old", open). Treat this as context only: nothing.]',
            repositoryId: 'repo-one',
            githubIssueNumber: 32,
          });

          const relationLookups: number[] = [];
          const mockRes = createMockResponse();
          await handleSyncGithubBacklog(
            {} as http.IncomingMessage,
            mockRes.res,
            { configStore: store, coordinator },
            'POST',
            {
              listOpenIssues: async () => ({
                ok: true,
                truncated: false,
                issues: [{ number: 31, title: 'Still open', body: 'Open body' }],
              }),
              listIssueRelations: async (_slug: string, issueNumber: number) => {
                relationLookups.push(issueNumber);
                return { ok: true, relations: { blockedBy: [], blocking: [], subIssues: [] } };
              },
            }
          );

          assert.equal(mockRes.getStatus(), 200);
          const body = mockRes.getBody() as {
            importedCount: number;
            canceledCount: number;
          };
          assert.equal(body.importedCount, 0);
          assert.equal(body.canceledCount, 1);
          assert.deepEqual(relationLookups, [31]);
          assert.equal(coordinator.queue.getBacklogTask(openRow.id)?.status, 'pending');
          const canceled = coordinator.queue.getBacklogTask(closedRow.id);
          assert.equal(canceled?.status, 'canceled');
          assert.match(canceled?.prompt ?? '', /#32 is blocked by #50/);
        } finally {
          store.close();
        }
      });
    });

    it('POST /api/backlog/sync-github passes the coordinator config token to the issue listing', async () => {
      return withTempDir('web_backlog_sync_config_token_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          repositories: [
            {
              id: 'OtterBoops/agylity',
              name: 'OtterBoops/agylity',
              path: path.join(dir, 'agylity'),
              defaultBranch: 'main',
            },
          ],
        });
        store.setOverride('githubToken', 'ghp_coordinator_token');
        const coordinator = new Coordinator({ configStore: store });
        const savedEnvToken = process.env.GITHUB_TOKEN;
        delete process.env.GITHUB_TOKEN;

        try {
          const receivedTokens: Array<string | undefined> = [];
          const mockRes = createMockResponse();
          await handleSyncGithubBacklog(
            {} as http.IncomingMessage,
            mockRes.res,
            { configStore: store, coordinator },
            'POST',
            {
              listOpenIssues: async (_slug, _label, ghToken) => {
                receivedTokens.push(ghToken);
                return { ok: true, truncated: false, issues: [] };
              },
            }
          );

          assert.equal(mockRes.getStatus(), 200);
          assert.deepEqual(receivedTokens, ['ghp_coordinator_token']);
        } finally {
          if (savedEnvToken === undefined) delete process.env.GITHUB_TOKEN;
          else process.env.GITHUB_TOKEN = savedEnvToken;

          store.close();
        }
      });
    });

    it('cancels only active rows when an issue leaves the open listing', async () => {
      return withTempDir('web_backlog_sync_closed_issue_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          githubBacklogLabel: 'backlog',
          repositories: [
            {
              id: 'OtterBoops/repo-closed',
              name: 'repo-closed',
              path: path.join(dir, 'closed'),
              defaultBranch: 'main',
            },
          ],
        });
        const coordinator = new Coordinator({ configStore: store });

        try {
          const create = (title: string, githubIssueNumber: number) =>
            coordinator.queue.createBacklogTask({
              title,
              prompt: 'P',
              repositoryId: 'OtterBoops/repo-closed',
              githubIssueNumber,
            });

          const completedRow = create('[GH #10] Completed', 10);
          coordinator.queue.updateBacklogTask(completedRow.id, {
            status: 'completed',
            lastError: 'settled attempt output',
          });
          const canceledRow = create('[GH #11] Canceled', 11);
          coordinator.queue.updateBacklogTask(canceledRow.id, { status: 'canceled' });
          const pendingRow = create('[GH #12] Pending', 12);

          const mockRes = createMockResponse();
          const { logger, infos } = makeLoggerStub();
          await handleSyncGithubBacklog(
            {} as http.IncomingMessage,
            mockRes.res,
            { configStore: store, coordinator, logger },
            'POST',
            {
              listOpenIssues: async () => ({ ok: true, truncated: false, issues: [] }),
            }
          );

          assert.equal(mockRes.getStatus(), 200);
          assert.equal(mockRes.getBody().canceledCount, 1);
          assert.equal(infos.length, 1);
          assert.match(String(infos[0]?.[0]), /GitHub backlog sync/);
          // printf args: imported, canceled, failed repos.
          assert.equal(infos[0]?.[2], 1);

          const completedAfter = coordinator.queue.getBacklogTask(completedRow.id);
          assert.equal(completedAfter?.status, 'completed');
          assert.equal(completedAfter?.lastError, 'settled attempt output');
          assert.equal(coordinator.queue.getBacklogTask(canceledRow.id)?.status, 'canceled');

          const pendingAfter = coordinator.queue.getBacklogTask(pendingRow.id);
          assert.equal(pendingAfter?.status, 'canceled');
          assert.equal(pendingAfter?.lastError, undefined);
        } finally {
          store.close();
        }
      });
    });

    const makeLoggerStub = () => {
      const warns: unknown[][] = [];
      const infos: unknown[][] = [];
      const logger = {
        namespace: undefined,
        debug: () => {},
        info: (...args: unknown[]) => {
          infos.push(args);
        },
        warn: (...args: unknown[]) => {
          warns.push(args);
        },
        error: () => {},
        child: () => logger,
        setLevel: () => {},
        getLevel: () => 'info',
        addSink: () => () => {},
        removeSink: () => {},
        clearSinks: () => {},
        setSinks: () => {},
      } as unknown as Logger;
      return { logger, warns, infos };
    };

    it('uses the authenticated GitHub REST API when a token is supplied', async () => {
      const originalFetch = globalThis.fetch;
      let capturedAuth: string | null = null;
      let ghCliCalls = 0;
      globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        capturedAuth = req.headers.get('authorization');
        return new Response(
          JSON.stringify([
            {
              number: 42,
              title: 'Real issue',
              body: 'body',
              html_url: 'https://github.com/OtterBoops/agylity/issues/42',
            },
            {
              number: 43,
              title: 'Pull request item',
              pull_request: { url: 'https://api.github.com/repos/OtterBoops/agylity/pulls/43' },
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      };

      try {
        const result = await listOpenIssues(
          'OtterBoops/agylity',
          'backlog',
          'ghp_test',
          undefined,
          async () => {
            ghCliCalls++;
            throw new Error('gh should not run when the REST call succeeds');
          }
        );

        assert.equal(capturedAuth, 'Bearer ghp_test');
        assert.equal(result.ok, true);
        if (!result.ok) return;
        assert.equal(result.truncated, false);
        assert.deepEqual(
          result.issues.map((issue) => issue.number),
          [42]
        );
        assert.equal(ghCliCalls, 0);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('falls back to the gh CLI when the authenticated REST call fails', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ message: 'Bad credentials' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });

      let ghArgs: readonly string[] = [];
      try {
        const result = await listOpenIssues(
          'OtterBoops/agylity',
          'backlog',
          'ghp_expired',
          undefined,
          async (cmd: string, args: readonly string[]) => {
            assert.equal(cmd, 'gh');
            ghArgs = args;
            return {
              stdout: JSON.stringify([{ number: 7, title: 'From CLI', body: 'body', url: 'u' }]),
              stderr: '',
            };
          }
        );

        assert.deepEqual(ghArgs.slice(0, 4), ['issue', 'list', '--repo', 'OtterBoops/agylity']);
        assert.equal(result.ok, true);
        if (!result.ok) return;
        assert.deepEqual(
          result.issues.map((issue) => issue.number),
          [7]
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('reports a reason when no GitHub token is configured and the gh CLI is unavailable', async () => {
      const originalFetch = globalThis.fetch;
      let restCalls = 0;
      globalThis.fetch = async () => {
        restCalls++;
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const { logger, warns } = makeLoggerStub();

      try {
        const result = await listOpenIssues(
          'OtterBoops/agylity',
          'backlog',
          undefined,
          logger,
          async () => {
            throw new Error('spawn gh ENOENT');
          }
        );

        assert.equal(result.ok, false);
        if (result.ok) return;
        assert.match(result.reason, /no GitHub token is configured on the coordinator/);
        assert.match(result.reason, /spawn gh ENOENT/);
        assert.equal(restCalls, 0, 'must not call GitHub REST without a token');
        assert.equal(warns.length, 1, 'the failure must be logged at warn level');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('reports both REST and gh CLI errors when both fail with a token', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ message: 'Bad credentials' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });

      try {
        const result = await listOpenIssues(
          'OtterBoops/agylity',
          'backlog',
          'ghp_expired',
          undefined,
          async () => {
            throw new Error('gh: not authenticated');
          }
        );

        assert.equal(result.ok, false);
        if (result.ok) return;
        assert.match(result.reason, /GitHub REST API failed/);
        assert.match(result.reason, /gh: not authenticated/);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('surfaces per-repo failure reasons from POST /api/backlog/sync-github', async () => {
      return withTempDir('web_backlog_sync_failures_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          githubBacklogLabel: 'backlog',
          repositories: [
            {
              id: 'OtterBoops/broken',
              name: 'OtterBoops/broken',
              path: path.join(dir, 'broken'),
              defaultBranch: 'main',
            },
            {
              id: 'local-only',
              name: 'local-only',
              path: path.join(dir, 'missing'),
              defaultBranch: 'main',
            },
          ],
        });
        const coordinator = new Coordinator({ configStore: store });
        const { logger, warns } = makeLoggerStub();

        try {
          const mockRes = createMockResponse();
          await handleSyncGithubBacklog(
            {} as http.IncomingMessage,
            mockRes.res,
            { configStore: store, coordinator, logger },
            'POST',
            {
              execFileAsync: async () => {
                throw new Error('not a git repo');
              },
              listOpenIssues: async () => ({
                ok: false,
                reason:
                  'no GitHub token is configured on the coordinator and the gh CLI is unavailable (spawn gh ENOENT)',
              }),
            }
          );

          assert.equal(mockRes.getStatus(), 200);
          assert.deepEqual(mockRes.getBody(), {
            success: false,
            importedCount: 0,
            canceledCount: 0,
            label: 'backlog',
            failedRepos: ['OtterBoops/broken', 'local-only'],
            failures: [
              {
                repositoryId: 'OtterBoops/broken',
                reason:
                  'no GitHub token is configured on the coordinator and the gh CLI is unavailable (spawn gh ENOENT)',
              },
              {
                repositoryId: 'local-only',
                reason:
                  'cannot resolve GitHub owner/repo from repository name, clone URL, or git origin remote',
              },
            ],
          });
          assert.ok(warns.length >= 1, 'slug resolution failures must be logged at warn level');
        } finally {
          store.close();
        }
      });
    });

    it('filters sync to a single repositoryId and leaves imported backlog items inheriting global default at dispatch time', async () => {
      return withTempDir('web_backlog_sync_per_repo_', async (dir) => {
        const store = new ConfigStore(path.join(dir, 'test.db'), {
          coordinatorEnabled: true,
          githubBacklogLabel: 'backlog',
          defaultDispatchModel: 'gemini-4-hydrogen',
          defaultDispatchEffort: 'medium',
          repositories: [
            {
              id: 'repo-a',
              name: 'OtterBoops/repo-a',
              path: path.join(dir, 'repo-a'),
              defaultBranch: 'main',
            },
            {
              id: 'repo-b',
              name: 'OtterBoops/repo-b',
              path: path.join(dir, 'repo-b'),
              defaultBranch: 'main',
            },
          ],
        });
        const coordinator = new Coordinator({ configStore: store });
        const { logger } = makeLoggerStub();
        const syncedSlugs: string[] = [];
        const { Readable } = await import('node:stream');
        const jsonReq = (body: unknown): http.IncomingMessage =>
          Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage;

        const deps = {
          listOpenIssues: async (slug: string) => {
            syncedSlugs.push(slug);
            return {
              ok: true as const,
              truncated: false,
              issues: [
                {
                  number: slug.endsWith('repo-a') ? 10 : 20,
                  title: `Issue in ${slug}`,
                  body: 'Fix the thing',
                  html_url: `https://github.com/${slug}/issues/1`,
                },
              ],
            };
          },
          listIssueRelations: async () => ({
            ok: true as const,
            relations: { blockedBy: [], blocking: [], subIssues: [] },
          }),
        };

        try {
          // Reject unknown repo ID with 400
          const badRes = createMockResponse();
          await handleSyncGithubBacklog(
            jsonReq({ repositoryId: 'does-not-exist' }),
            badRes.res,
            { configStore: store, coordinator, logger },
            'POST',
            deps
          );
          assert.equal(badRes.getStatus(), 400);

          // Sync only repo-a -> skips repo-b and stores empty cascade (resolved at dispatch time)
          const repoARes = createMockResponse();
          await handleSyncGithubBacklog(
            jsonReq({ repositoryId: 'repo-a' }),
            repoARes.res,
            { configStore: store, coordinator, logger },
            'POST',
            deps
          );
          assert.equal(repoARes.getStatus(), 200);
          assert.deepEqual(syncedSlugs, ['OtterBoops/repo-a']);
          const afterA = coordinator.queue.listBacklogTasks();
          assert.equal(afterA.length, 1);
          assert.equal(afterA[0]?.repositoryId, 'repo-a');
          assert.deepEqual(afterA[0]?.cascade, []);

          // Explicit cascade on pull stamps onto newly imported rows without overwriting existing ones
          const repoBRes = createMockResponse();
          await handleSyncGithubBacklog(
            jsonReq({
              repositoryId: 'repo-b',
              cascade: [{ model: 'gemini-helium', effort: 'high' }],
            }),
            repoBRes.res,
            { configStore: store, coordinator, logger },
            'POST',
            deps
          );
          assert.equal(repoBRes.getStatus(), 200);
          const afterB = coordinator.queue.listBacklogTasks();
          assert.equal(afterB.length, 2);
          const repoARow = afterB.find((row) => row.repositoryId === 'repo-a');
          const repoBRow = afterB.find((row) => row.repositoryId === 'repo-b');
          assert.deepEqual(repoARow?.cascade, []);
          assert.deepEqual(repoBRow?.cascade, [{ model: 'gemini-helium', effort: 'high' }]);

          // Invalid cascade model returns 400
          const badCascadeRes = createMockResponse();
          await handleSyncGithubBacklog(
            jsonReq({
              repositoryId: 'repo-b',
              cascade: [{ model: 'nonexistent-model', effort: 'medium' }],
            }),
            badCascadeRes.res,
            { configStore: store, coordinator, logger },
            'POST',
            deps
          );
          assert.equal(badCascadeRes.getStatus(), 400);
        } finally {
          store.close();
        }
      });
    });
  });
});

describe('Web: build channel reporting', () => {
  const withBuildEnv = async (
    channel: string | undefined,
    commit: string | undefined,
    fn: (port: number) => Promise<void>
  ): Promise<void> => {
    const { dir, cleanup } = makeTempDir('web_build_channel_');
    const store = new ConfigStore(path.join(dir, 'test.db'), {});
    const previous = { channel: process.env.BUILD_CHANNEL, commit: process.env.BUILD_COMMIT };
    let server: http.Server | undefined;

    try {
      if (channel === undefined) delete process.env.BUILD_CHANNEL;
      else process.env.BUILD_CHANNEL = channel;
      if (commit === undefined) delete process.env.BUILD_COMMIT;
      else process.env.BUILD_COMMIT = commit;

      const started = await startWebServer({ configStore: store, host: '127.0.0.1', port: 0 });
      server = started.server;
      await fn(started.port);
    } finally {
      if (server) await closeWebServer(server);
      if (previous.channel === undefined) delete process.env.BUILD_CHANNEL;
      else process.env.BUILD_CHANNEL = previous.channel;
      if (previous.commit === undefined) delete process.env.BUILD_COMMIT;
      else process.env.BUILD_COMMIT = previous.commit;
      store.close();
      cleanup();
    }
  };

  it('reports a main build channel with a seven-character commit on /api/health', async () => {
    await withBuildEnv('main', '32789fb995558b4a3f017182ed58bbef2c41ed06', async (port) => {
      const health = await ky.get(`http://127.0.0.1:${port}/api/health`).json<any>();
      assert.equal(health.status, 'ok');
      assert.equal(health.buildChannel, 'main');
      assert.equal(health.buildCommit, '32789fb');
    });
  });

  it('reports the release channel unchanged', async () => {
    await withBuildEnv('release', 'abc1234', async (port) => {
      const health = await ky.get(`http://127.0.0.1:${port}/api/health`).json<any>();
      assert.equal(health.buildChannel, 'release');
      assert.equal(health.buildCommit, 'abc1234');
    });
  });

  it('falls back to the dev channel and a null commit when the build args are absent', async () => {
    await withBuildEnv(undefined, undefined, async (port) => {
      const health = await ky.get(`http://127.0.0.1:${port}/api/health`).json<any>();
      assert.equal(health.buildChannel, 'dev');
      assert.equal(health.buildCommit, null);
    });
  });
});

describe('Shared: build channel helpers', () => {
  it('accepts only the three known channels and fails open to dev', () => {
    assert.equal(resolveBuildChannel('release'), 'release');
    assert.equal(resolveBuildChannel('MAIN'), 'main');
    assert.equal(resolveBuildChannel('dev'), 'dev');
    assert.equal(resolveBuildChannel('nightly'), 'dev');
    assert.equal(resolveBuildChannel(''), 'dev');
    assert.equal(resolveBuildChannel(undefined), 'dev');
  });

  it('normalises a commit to seven lowercase hex characters', () => {
    assert.equal(normalizeBuildCommit('32789FB995558B4A3F017182ED58BBEF2C41ED06'), '32789fb');
    assert.equal(normalizeBuildCommit('32789fb'), '32789fb');
    assert.equal(normalizeBuildCommit('32789f'), null);
    assert.equal(normalizeBuildCommit('not-a-sha'), null);
    assert.equal(normalizeBuildCommit(null), null);
  });

  it('labels a main build with its short SHA and every other channel with the version', () => {
    assert.equal(formatBuildLabel('main', '0.6.6', '32789fb'), 'main · 32789fb');
    assert.equal(formatBuildLabel('main', '0.6.6', null), 'v0.6.6');
    assert.equal(formatBuildLabel('release', '0.6.6', '32789fb'), 'v0.6.6');
    assert.equal(formatBuildLabel('dev', '0.6.6', '32789fb'), 'v0.6.6');
  });

  it('treats any different main commit as newer, never as an ordering', () => {
    assert.equal(isNewerMainCommit('32789fb', '9e1c0aa'), true);
    assert.equal(isNewerMainCommit('9e1c0aa', '32789fb'), true);
    assert.equal(isNewerMainCommit('32789fb', '32789fb'), false);
    assert.equal(isNewerMainCommit('32789fb', '32789fb0000000000'), false);
    assert.equal(isNewerMainCommit('32789fb', null), false);
    assert.equal(isNewerMainCommit(null, '9e1c0aa'), false);
  });
});

describe('Control plane: every documented setting is writable', () => {
  it('accepts its own default for every registry key when not env-locked', async () => {
    return withWebServer('web_settings_matrix_', { config: {} }, async ({ port }) => {
      const base = `http://127.0.0.1:${port}`;
      const refused: string[] = [];

      for (const entry of CONFIG_REGISTRY) {
        if (entry.key === undefined) continue;
        const res = await ky.post(`${base}/api/config`, {
          json: { [entry.key]: entry.value },
          retry: 0,
          throwHttpErrors: false,
          timeout: 10000,
        });
        if (res.status !== 200) {
          refused.push(`${entry.key} (${entry.group}) -> ${res.status} ${await res.text()}`);
        }
      }

      assert.deepEqual(refused, [], `settings the API refuses: ${refused.join(' | ')}`);
    });
  });

  it('rejects dashboard writes to env-controlled keys with 409', async () => {
    return withWebServer(
      'web_settings_env_lock_',
      { config: { coordinatorEnabled: true } },
      async ({ port }) => {
        const res = await ky.post(`http://127.0.0.1:${port}/api/config`, {
          json: { coordinatorEnabled: false },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(res.status, 409);
      }
    );
  });
});

describe('Control plane: malformed bodies never crash a route', () => {
  it('answers every state-changing route with a 4xx, never a 500', async () => {
    return withWebServer(
      'web_body_matrix_',
      { config: { coordinatorEnabled: true } },
      async ({ port }) => {
        try {
          const base = `http://127.0.0.1:${port}`;
          const bodies = [
            '{}',
            '[]',
            '"hello"',
            '42',
            'null',
            '{"title":5,"prompt":[],"cascade":"x","status":1,"enabled":"yes","ids":{},"action":9}',
            '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}}}',
          ];
          const targets: Array<[string, string]> = [
            ['POST', '/api/config'],
            ['POST', '/api/dispatch'],
            ['POST', '/api/backlog'],
            ['PATCH', '/api/backlog/probe-id'],
            ['POST', '/api/backlog/bulk'],
            ['POST', '/api/routines'],
            ['PATCH', '/api/routines/probe-id'],
            ['POST', '/api/alerts/early-reset/dismiss'],
            ['POST', '/api/notify/test'],
            ['POST', '/api/tasks/probe-id/cancel'],
            ['POST', '/api/tasks/probe-id/retry'],
            ['POST', '/api/tasks/poll'],
            ['POST', '/api/runners/register'],
            ['PATCH', '/api/runners/probe-id'],
            ['POST', '/api/routines/probe-id/dispatch'],
          ];

          for (const [method, path] of targets) {
            for (const body of bodies) {
              const res = await ky(`${base}${path}`, {
                method,
                body,
                headers: { 'Content-Type': 'application/json' },
                retry: 0,
                throwHttpErrors: false,
                timeout: 10000,
              });
              assert.notEqual(res.status, 500, `${method} ${path} crashed on ${body.slice(0, 40)}`);
            }
          }
        } finally {
          // The runner targets above count as auth failures, so clear the lockout the matrix earned.
          clearAuthFailures('127.0.0.1', 'runner');

          clearAuthFailures('127.0.0.1', 'control');
        }
      }
    );
  });
});

describe('Control plane: GET /api/config masks legacy credential clone URLs', () => {
  it('does not echo embedded clone URL credentials in resolved or override repositories', async () => {
    return withWebServer(
      'web_config_clone_cred_',
      {
        config: (dir) => ({
          repositories: [
            {
              id: 'legacy',
              name: 'legacy',
              path: path.join(dir, 'legacy'),
              cloneUrl: 'https://user:secret@github.com/OtterBoops/agylity.git',
              defaultBranch: 'main',
            },
          ],
        }),
      },
      async ({ port }) => {
        const res = await ky.get(`http://127.0.0.1:${port}/api/config`);
        const text = await res.text();
        assert.equal(text.includes('user:secret'), false);
        assert.equal(text.includes('https://***@github.com/OtterBoops/agylity.git'), true);
      }
    );
  });
});

describe('Control plane: malformed request target', () => {
  it('answers 400 instead of 500 for an unparsable request target', async () => {
    return withWebServer('web_bad_target_', { config: {} }, async ({ port }) => {
      const response = await new Promise<string>((resolve, reject) => {
        const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
          socket.write('GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
        });
        let data = '';
        socket.on('data', (chunk) => {
          data += chunk.toString();
        });
        socket.on('end', () => resolve(data));
        socket.on('error', reject);
      });
      assert.match(response, /^HTTP\/1\.1 400/);
    });
  });
});

describe('Control plane: /api/models never probes on the request path', () => {
  it('answers with unquotad models instead of spawning a quota probe', async () => {
    return withTempDir('web_models_no_probe_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), { coordinatorEnabled: true });
      let probes = 0;
      const quotaClient: QuotaClient = {
        fetchQuota: async () => {
          probes += 1;
          return [];
        },
      };
      const { server, port } = await startWebServer({
        configStore: store,
        quotaClient,
        host: '127.0.0.1',
        port: 0,
      });

      try {
        const res = await ky.get(`http://127.0.0.1:${port}/api/models`);
        assert.equal(res.status, 200);
        const body = await res.json<any>();
        assert.ok(Array.isArray(body.models) && body.models.length > 0);
        assert.equal(probes, 0, 'the request path must not call fetchQuota');
      } finally {
        await closeWebServer(server);

        store.close();
      }
    });
  });
});

describe('Control plane: cross-site write protection', () => {
  it('refuses a browser write from another origin but serves same-origin and non-browser clients', async () => {
    return withWebServer('web_csrf_', { config: {} }, async ({ store, port }) => {
      const base = `http://127.0.0.1:${port}`;
      const post = (headers: Record<string, string>) =>
        ky.post(`${base}/api/config`, {
          headers,
          body: '{"quotaAlertThresholdPercent": 42}',
          retry: 0,
          throwHttpErrors: false,
        });

      const foreignOrigin = await post({ Origin: 'https://evil.example' });
      assert.equal(foreignOrigin.status, 403);

      const foreignFetchSite = await post({ 'Sec-Fetch-Site': 'cross-site' });
      assert.equal(foreignFetchSite.status, 403);

      // Another service on loopback is a different origin, so the port matters without Sec-Fetch-Site.
      const otherPort = await post({ Origin: 'http://127.0.0.1:1' });
      assert.equal(otherPort.status, 403);

      const sameSite = await post({ 'Sec-Fetch-Site': 'same-site' });
      assert.equal(sameSite.status, 403);

      assert.equal('quotaAlertThresholdPercent' in store.getAllOverrides(), false);

      const browserSameOrigin = await post({ 'Sec-Fetch-Site': 'same-origin', Origin: base });
      assert.notEqual(browserSameOrigin.status, 403);
      assert.equal(store.getAllOverrides().quotaAlertThresholdPercent, 42);

      const sameOrigin = await post({ Origin: base });
      assert.notEqual(sameOrigin.status, 403);
      assert.equal(store.getAllOverrides().quotaAlertThresholdPercent, 42);

      const nonBrowser = await post({});
      assert.notEqual(nonBrowser.status, 403);
    });
  });
});

describe('Route registry: advertised verbs match the handlers', () => {
  const PROBED_METHODS = ['GET', 'POST', 'PATCH', 'DELETE'] as const;

  it('serves every registered method and refuses every other one', async () => {
    return withWebServer('web_test_route_verbs_', { config: {} }, async ({ started }) => {
      const base = `http://127.0.0.1:${started.port}`;

      for (const route of ROUTES) {
        const target = `${base}${route.path.replace(/\{[^}]+\}/g, 'route-verb-probe')}`;
        for (const method of PROBED_METHODS) {
          const res = await ky(target, {
            method,
            body: method === 'GET' || method === 'DELETE' ? undefined : '',
            retry: 0,
            throwHttpErrors: false,
            timeout: 15000,
          });

          if (route.methods.includes(method)) {
            assert.notEqual(
              res.status,
              405,
              `${method} ${route.path} is registered but the handler answered 405`
            );
          } else {
            assert.equal(
              res.status,
              405,
              `${method} ${route.path} is not registered but the handler served it`
            );
          }
        }
      }
    });
  });
});

describe('Request body reading', () => {
  it('reads a body that arrived while the handler was busy', async () => {
    const received: string[] = [];
    const server = http.createServer((req, res) => {
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        received.push(await readBody(req));
        res.writeHead(200).end('ok');
      })();
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as net.AddressInfo).port;

      const response = await ky.post(`http://127.0.0.1:${port}/anything`, {
        body: '{"title":"x"}',
        headers: { 'content-type': 'application/json' },
      });

      assert.equal(response.status, 200);
      assert.deepEqual(received, ['{"title":"x"}']);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Control plane: audited regressions', () => {
  it('aborts active runner long-polls on shutdown without stalling for the 5s grace window', async () => {
    return withTempDir('web_shutdown_longpoll_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), {
        coordinatorEnabled: true,
        runnerSharedSecret: 'runner-secret',
      });
      const started = await startWebServer({ configStore: store, host: '127.0.0.1', port: 0 });
      let closed = false;

      try {
        let settled = false;
        const pollPromise = ky
          .post(`http://127.0.0.1:${started.port}/api/tasks/poll`, {
            headers: { Authorization: 'Bearer runner-secret' },
            json: { runnerId: 'r-shutdown', timeoutMs: 25_000 },
            retry: 0,
            throwHttpErrors: false,
          })
          .then((res) => {
            settled = true;
            return res;
          })
          .catch(() => {
            settled = true;
            return null;
          });

        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(settled, false, 'long-poll must still be waiting before shutdown');

        const t0 = Date.now();
        await closeWebServer(started.server);
        closed = true;
        const elapsedMs = Date.now() - t0;
        const pollRes = await pollPromise;

        assert.ok(elapsedMs < 1500, `expected fast shutdown, took ${elapsedMs}ms`);
        if (pollRes) {
          assert.equal(pollRes.status, 200);
        }
      } finally {
        if (!closed) await closeWebServer(started.server).catch(() => {});

        store.close();
      }
    });
  });

  it('refuses DELETE /api/backlog/{id} with 409 when a run is in flight', async () => {
    return withTempDir('web_backlog_delete_guard_', async (dir) => {
      const dbPath = path.join(dir, 'test.db');
      const store = new ConfigStore(dbPath, {});
      const coordinator = new Coordinator({ configStore: store });
      const started = await startWebServer({
        configStore: store,
        coordinator,
        host: '127.0.0.1',
        port: 0,
      });

      try {
        const base = `http://127.0.0.1:${started.port}`;
        const dispatchedItem = coordinator.queue.createBacklogTask({
          title: 'Dispatched item',
          prompt: 'Work',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        });
        coordinator.queue.updateBacklogTask(dispatchedItem.id, { status: 'dispatched' });

        const pausedWithLiveRun = coordinator.queue.createBacklogTask({
          title: 'Paused with live run',
          prompt: 'Work',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        });
        const liveTask = coordinator.queue.enqueue({
          repositoryId: 'agylity',
          repositoryName: 'agylity',
          repositoryPath: '/repos/agylity',
          prompt: 'Work',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          prPolicy: 'all',
          tier: 'backlog',
          originId: pausedWithLiveRun.id,
        });
        coordinator.queue.updateBacklogTask(pausedWithLiveRun.id, {
          status: 'paused',
          swarmTaskId: liveTask.id,
        });

        const r1 = await ky.delete(`${base}/api/backlog/${dispatchedItem.id}`, {
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(r1.status, 409);
        assert.ok(coordinator.queue.getBacklogTask(dispatchedItem.id));

        const r2 = await ky.delete(`${base}/api/backlog/${pausedWithLiveRun.id}`, {
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(r2.status, 409);
        assert.ok(coordinator.queue.getBacklogTask(pausedWithLiveRun.id));

        coordinator.queue.updateTaskStatus(liveTask.id, { status: 'completed' });
        const r3 = await ky.delete(`${base}/api/backlog/${pausedWithLiveRun.id}`, {
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(r3.status, 200);
        assert.equal(coordinator.queue.getBacklogTask(pausedWithLiveRun.id), undefined);
      } finally {
        await closeWebServer(started.server);

        store.close();
      }
    });
  });

  it('validates maxAttempts on PATCH /api/backlog/{id}', async () => {
    return withTempDir('web_backlog_patch_nums_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), {});
      const coordinator = new Coordinator({ configStore: store });
      const started = await startWebServer({
        configStore: store,
        coordinator,
        host: '127.0.0.1',
        port: 0,
      });

      try {
        const base = `http://127.0.0.1:${started.port}`;
        const item = coordinator.queue.createBacklogTask({
          title: 'Patch target',
          prompt: 'Prompt',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        });

        for (const badPatch of [{ maxAttempts: '3' }, { maxAttempts: null }]) {
          const res = await ky.patch(`${base}/api/backlog/${item.id}`, {
            json: badPatch,
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 400);
        }

        const ok = await ky
          .patch(`${base}/api/backlog/${item.id}`, {
            json: { maxAttempts: 4 },
            retry: 0,
          })
          .json<any>();
        assert.equal(ok.maxAttempts, 4);
      } finally {
        await closeWebServer(started.server);

        store.close();
      }
    });
  });

  it('rejects unconfigured repositoryPath with 400 and maps ORIGIN_NOT_DISPATCHABLE to 409 on POST /api/dispatch', async () => {
    return withTempDir('web_dispatch_guards_', async (dir) => {
      const configuredPath = path.join(dir, 'configured-repo');
      const store = new ConfigStore(path.join(dir, 'test.db'), { coordinatorEnabled: true });
      store.setOverride('repositories', [{ id: 'agylity', name: 'agylity', path: configuredPath }]);
      const coordinator = new Coordinator({ configStore: store });
      const started = await startWebServer({
        configStore: store,
        coordinator,
        host: '127.0.0.1',
        port: 0,
      });

      try {
        const base = `http://127.0.0.1:${started.port}`;

        for (const badPath of ['/etc', '/repos/../../foo']) {
          const res = await ky.post(`${base}/api/dispatch`, {
            json: { repositoryId: 'agylity', repositoryPath: badPath, prompt: 'Inspect' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 400);
        }

        for (const badCloneUrl of [
          'file:///etc/passwd',
          '/repos/local-secret',
          'ext::sh -c id',
          'http://github.com/OtterBoops/agylity.git',
        ]) {
          const res = await ky.post(`${base}/api/dispatch`, {
            json: { repositoryId: 'agylity', cloneUrl: badCloneUrl, prompt: 'Inspect' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 400, badCloneUrl);
          const body = await res.json<Record<string, unknown>>();
          assert.equal(body.success, false);
          assert.equal(body.code, 'EXECUTION_FAILED');
          assert.equal(typeof body.error, 'string');
        }

        // Configured repositoryPath passes validation (allowOverage bypasses telemetry gate).
        const okRes = await ky.post(`${base}/api/dispatch`, {
          json: {
            repositoryId: 'agylity',
            repositoryPath: configuredPath,
            prompt: 'Inspect',
            allowOverage: true,
          },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(okRes.status, 200);

        const backlogItem = coordinator.queue.createBacklogTask({
          title: 'Already completed',
          prompt: 'Work',
          repositoryId: 'agylity',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        });
        coordinator.queue.updateBacklogTask(backlogItem.id, { status: 'completed' });

        const conflictRes = await ky.post(`${base}/api/dispatch`, {
          json: {
            repositoryId: 'agylity',
            prompt: 'Work',
            tier: 'backlog',
            originId: backlogItem.id,
            allowOverage: true,
          },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(conflictRes.status, 409);
        const conflictBody = await conflictRes.json<{ code?: string }>();
        assert.equal(conflictBody.code, 'ORIGIN_NOT_DISPATCHABLE');
      } finally {
        await closeWebServer(started.server);

        store.close();
      }
    });
  });

  it('serves AGYLITY_VERSION on /api/openapi.json and returns JSON 405 with security headers', async () => {
    return withWebServer('web_openapi_live_', { config: {} }, async ({ started }) => {
      const base = `http://127.0.0.1:${started.port}`;
      const doc = await ky.get(`${base}/api/openapi.json`, { retry: 0 }).json<any>();
      assert.equal(doc.info.version, AGYLITY_VERSION);
      assert.equal(doc.paths['/api/runners/register'].post.security, undefined);

      const badMethod = await ky.post(`${base}/api/openapi.json`, {
        retry: 0,
        throwHttpErrors: false,
      });
      assert.equal(badMethod.status, 405);
      assert.equal(badMethod.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(badMethod.headers.get('content-type'), 'application/json');
      assert.deepEqual(await badMethod.json(), { error: 'Method Not Allowed' });
    });
  });

  it('normalizes explicit default ports (:80/:443) in Origin vs Host cross-site checks', async () => {
    return withWebServer('web_csrf_default_ports_', { config: {} }, async ({ started }) => {
      const body = '{"quotaAlertThresholdPercent": 45}';
      const httpsDefault = await sendRawRequest(
        started.port,
        'POST',
        '/api/config',
        {
          Host: 'example.com:443',
          Origin: 'https://example.com',
          'Content-Type': 'application/json',
        },
        body
      );
      assert.notEqual(httpsDefault.status, 403);

      const httpDefault = await sendRawRequest(
        started.port,
        'POST',
        '/api/config',
        {
          Host: 'example.com:80',
          Origin: 'http://example.com',
          'Content-Type': 'application/json',
        },
        body
      );
      assert.notEqual(httpDefault.status, 403);

      const portMismatch = await sendRawRequest(
        started.port,
        'POST',
        '/api/config',
        {
          Host: 'example.com:80',
          Origin: 'http://example.com:8080',
          'Content-Type': 'application/json',
        },
        body
      );
      assert.equal(portMismatch.status, 403);
    });
  });

  describe('Multi-repository routine targeting', () => {
    it('accepts repositoryIds with a repoStrategy and reports both back', async () => {
      return withWebServer(
        'web_routine_multi_repo_post_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const res = await ky.post(`${base}/api/routines`, {
            json: {
              title: 'Parallel sweep',
              prompt: 'Sweep every repository',
              repositoryIds: ['agylity', 'repo-b'],
              repoStrategy: 'parallel',
            },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 201);
          const body = await res.json<any>();
          assert.equal(body.repositoryId, 'agylity');
          assert.deepEqual(body.repositoryIds, ['agylity', 'repo-b']);
          assert.equal(body.repoStrategy, 'parallel');
        }
      );
    });

    it('folds a legacy repositoryId into a one-element list with the first_only default', async () => {
      return withWebServer(
        'web_routine_multi_repo_legacy_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const res = await ky.post(`${base}/api/routines`, {
            json: { title: 'Legacy', prompt: 'Sweep one repository', repositoryId: 'agylity' },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(res.status, 201);
          const body = await res.json<any>();
          assert.equal(body.repositoryId, 'agylity');
          assert.deepEqual(body.repositoryIds, ['agylity']);
          assert.equal(body.repoStrategy, 'first_only');
          assert.equal(body.repoCursor, 0);
        }
      );
    });

    it('rejects an empty or non-string repositoryIds and an unknown repoStrategy', async () => {
      return withWebServer(
        'web_routine_multi_repo_reject_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const rejected: Array<Record<string, unknown>> = [
            { title: 'Empty list', prompt: 'P', repositoryIds: [] },
            { title: 'Mixed list', prompt: 'P', repositoryIds: ['ok', 5] },
            { title: 'Bad strategy', prompt: 'P', repositoryId: 'agylity', repoStrategy: 'bogus' },
          ];
          for (const body of rejected) {
            const res = await ky.post(`${base}/api/routines`, {
              json: body,
              retry: 0,
              throwHttpErrors: false,
            });
            assert.equal(
              res.status,
              400,
              `POST ${JSON.stringify(body)} must be a 400, got ${res.status}`
            );
          }

          const list = await ky.get(`${base}/api/routines`, { retry: 0 }).json<any[]>();
          assert.deepEqual(list, [], 'a rejected POST must not leave a routine row behind');
        }
      );
    });

    it('retargets an existing routine through a PATCH and refuses an empty repositoryIds', async () => {
      return withWebServer(
        'web_routine_multi_repo_patch_',
        { config: { coordinatorEnabled: true } },
        async ({ started }) => {
          const base = `http://127.0.0.1:${started.port}`;

          const created = await ky
            .post(`${base}/api/routines`, {
              json: { title: 'Retarget', prompt: 'P', repositoryId: 'agylity' },
              retry: 0,
            })
            .json<any>();
          const url = `${base}/api/routines/${created.id}`;

          const patchedRes = await ky.patch(url, {
            json: { repositoryIds: ['repo-b', 'repo-c'] },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(patchedRes.status, 200);
          const patched = await patchedRes.json<any>();
          assert.equal(patched.repositoryId, 'repo-b');
          assert.deepEqual(patched.repositoryIds, ['repo-b', 'repo-c']);

          const emptyRes = await ky.patch(url, {
            json: { repositoryIds: [] },
            retry: 0,
            throwHttpErrors: false,
          });
          assert.equal(emptyRes.status, 400);

          const unchanged = await ky.get(url, { retry: 0 }).json<any>();
          assert.deepEqual(unchanged.repositoryIds, ['repo-b', 'repo-c']);
        }
      );
    });
  });
});

describe('Web hardening', () => {
  it('refuses the loopback auth exemption when Host is not a loopback name', async () => {
    return withWebServer(
      'hardening_loopback_host_',
      {
        config: {
          webUiAuthToken: 'secret-token-12345',
        },
      },
      async ({ started }) => {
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
      }
    );
  });

  it('refuses clearing or placeholder-setting webUiAuthToken on a non-loopback listener', async () => {
    return withWebServer(
      'hardening_nonloopback_token_',
      {
        config: {
          webUiAuthToken: 'bound-secret-token',
        },
        server: { host: '0.0.0.0' },
      },
      async ({ store, started }) => {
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

        // Env-var alias WEB_UI_AUTH_TOKEN must also be blocked on every POST and DELETE form.
        const clearAliasEnvelope = await ky.post(`${base}/api/config`, {
          headers,
          json: { clear: ['WEB_UI_AUTH_TOKEN'] },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(clearAliasEnvelope.status, 400);

        const emptyAliasKv = await ky.post(`${base}/api/config`, {
          headers,
          json: { key: 'WEB_UI_AUTH_TOKEN', value: '' },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(emptyAliasKv.status, 400);

        const nullAliasPatch = await ky.post(`${base}/api/config`, {
          headers,
          json: { WEB_UI_AUTH_TOKEN: null },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(nullAliasPatch.status, 400);

        const placeholderAliasPatch = await ky.post(`${base}/api/config`, {
          headers,
          json: { WEB_UI_AUTH_TOKEN: 'your_web_ui_auth_token_here' },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(placeholderAliasPatch.status, 400);

        const mixedCanonicalAndEmptyAlias = await ky.post(`${base}/api/config`, {
          headers,
          json: { webUiAuthToken: 'valid-token-value', WEB_UI_AUTH_TOKEN: '' },
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(mixedCanonicalAndEmptyAlias.status, 400);

        const deletedAlias = await ky.delete(`${base}/api/config/WEB_UI_AUTH_TOKEN`, {
          headers,
          retry: 0,
          throwHttpErrors: false,
        });
        assert.equal(deletedAlias.status, 400);

        assert.equal(store.resolveConfig().webUiAuthToken, 'bound-secret-token');
      }
    );
  });

  it('rejects a dispatch whose repositoryPath does not belong to the resolved repositoryId', async () => {
    return withTempDir('hardening_dispatch_path_', async (dir) => {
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
      }
    });
  });

  it('rejects a concurrent duplicate retry for the same task id', async () => {
    return withTempDir('hardening_retry_race_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), { coordinatorEnabled: true });
      const coordinator = new Coordinator({ configStore: store });
      const task = coordinator.queue.enqueue({
        repositoryId: 'agylity',
        repositoryName: 'agylity',
        repositoryPath: '/repos/agylity',
        prompt: 'Duplicate retry test',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      coordinator.queue.updateTaskStatus(task.id, { status: 'completed' });
      let releaseRetry: () => void = () => {};
      const retryGate = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      let retryCalls = 0;
      coordinator.dispatch = async () => {
        retryCalls += 1;
        await retryGate;
        return { success: true, repo: 'agylity', taskId: 'task-retried', status: 'queued' };
      };
      const started = await startWebServer({
        configStore: store,
        coordinator,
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
        const secondBody = await second.json<{ code?: string; status?: string }>();
        assert.equal(secondBody.code, 'retry_in_progress');
        assert.equal(secondBody.status, 'completed');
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
      }
    });
  });

  it('triggers an immediate PR poll on POST /api/tracked-prs/refresh', async () => {
    return withTempDir('tracked_prs_refresh_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), { coordinatorEnabled: true });
      const coordinator = new Coordinator({ configStore: store });
      const prTask = coordinator.queue.enqueue({
        repositoryId: 'agylity',
        repositoryName: 'agylity',
        repositoryPath: '/repos/agylity',
        prompt: 'Fix PR refresh',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      });
      const completed = coordinator.queue.updateTaskStatus(prTask.id, {
        status: 'completed',
        branchName: 'agy/abcd1234-fix',
        prUrl: 'https://github.com/org/agylity/pull/42',
      })!;
      coordinator.queue.upsertTrackedPrFromTask(completed.task);
      let refreshCalls = 0;
      const started = await startWebServer({
        configStore: store,
        coordinator,
        refreshTrackedPrs: async () => {
          refreshCalls += 1;
          return {
            skipped: false,
            pruned: 1,
            polled: 1,
            healed: 0,
            failedRepos: [],
          };
        },
        host: '127.0.0.1',
        port: 0,
      });

      try {
        const res = await ky
          .post(`http://127.0.0.1:${started.port}/api/tracked-prs/refresh`, { retry: 0 })
          .json<{
            skipped: boolean;
            pruned: number;
            polled: number;
            healed: number;
            failedRepos: string[];
            prs: Array<{ prNumber: number; state: string }>;
          }>();
        assert.equal(refreshCalls, 1);
        assert.equal(res.skipped, false);
        assert.equal(res.pruned, 1);
        assert.equal(res.polled, 1);
        assert.equal(res.healed, 0);
        assert.deepEqual(res.failedRepos, []);
        assert.equal(res.prs.length, 1);
        assert.equal(res.prs[0]?.prNumber, 42);
      } finally {
        await closeWebServer(started.server);
        store.close();
      }
    });
  });

  it('bulk resume skips a paused row that still has an in-flight run', async () => {
    return withTempDir('hardening_bulk_resume_', async (dir) => {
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
      }
    });
  });

  it('gates on_reset cycle seeding on the updated trigger mode when cascade changes too', async () => {
    return withTempDir('hardening_routine_seed_', async (dir) => {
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
      }
    });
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
    return withTempDir('hardening_sync_paused_', async (dir) => {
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
      }
    });
  });

  it('persists open blockers on import and clears them when upstream issues close', async () => {
    return withTempDir('backlog_sync_blocked_by_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), repoConfig(dir));
      const coordinator = new Coordinator({ configStore: store });
      let blockerState = 'open';

      try {
        const deps = {
          listOpenIssues: async () => ({
            ok: true as const,
            truncated: false,
            issues: [
              {
                number: 10,
                title: 'Downstream task',
                body: 'Wait for #9',
                html_url: 'https://github.com/OtterBoops/repo/issues/10',
              },
            ],
          }),
          listIssueRelations: async () => ({
            ok: true as const,
            relations: {
              blockedBy: [{ number: 9, title: 'Upstream task', state: blockerState }],
              blocking: [],
              subIssues: [],
            },
          }),
        };

        const firstRes = createMockResponse();
        await handleSyncGithubBacklog(
          {} as http.IncomingMessage,
          firstRes.res,
          { configStore: store, coordinator },
          'POST',
          deps
        );
        assert.equal(firstRes.getStatus(), 200);
        const imported = coordinator.queue.listBacklogTasks()[0]!;
        assert.deepEqual(imported.blockedBy, [9]);

        blockerState = 'closed';
        const secondRes = createMockResponse();
        await handleSyncGithubBacklog(
          {} as http.IncomingMessage,
          secondRes.res,
          { configStore: store, coordinator },
          'POST',
          deps
        );
        assert.equal(secondRes.getStatus(), 200);
        assert.deepEqual(coordinator.queue.getBacklogTask(imported.id)?.blockedBy, []);
      } finally {
        store.close();
      }
    });
  });

  it('re-reads a pending row before rewriting its prompt after an async relationship fetch', async () => {
    return withTempDir('hardening_sync_reread_', async (dir) => {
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
      }
    });
  });

  it('serializes concurrent GitHub backlog syncs into one in-flight run', async () => {
    return withTempDir('hardening_sync_concurrent_', async (dir) => {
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
          coordinator.queue.listBacklogTasks().filter((task) => task.githubIssueNumber === 1)
            .length,
          1
        );
      } finally {
        releaseIssues();

        store.close();
      }
    });
  });

  it('does not coalesce concurrent GitHub backlog syncs with different cascades', async () => {
    return withTempDir('hardening_sync_cascade_concurrent_', async (dir) => {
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
            const callNumber = issueCalls;
            await issuesGate;
            return {
              ok: true as const,
              truncated: false,
              issues: [{ number: callNumber, title: `Issue ${callNumber}`, body: 'Body' }],
            };
          },
          listIssueRelations: async () => ({
            ok: true as const,
            relations: { blockedBy: [], blocking: [], subIssues: [] },
          }),
        };
        const { Readable } = await import('node:stream');
        const jsonReq = (body: unknown): http.IncomingMessage =>
          Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage;
        const options = { configStore: store, coordinator };
        const res1 = createMockResponse();
        const res2 = createMockResponse();
        const req1 = jsonReq({
          cascade: [{ model: 'gemini-helium', effort: 'high' }],
        });
        const req2 = jsonReq({
          cascade: [{ model: 'gemini-helium', effort: 'low' }],
        });
        const first = handleSyncGithubBacklog(req1, res1.res, options, 'POST', deps);

        while (issueCalls === 0) await sleep(5);

        const second = handleSyncGithubBacklog(req2, res2.res, options, 'POST', deps);
        while (issueCalls < 2) await sleep(5);

        releaseIssues();
        await Promise.all([first, second]);

        assert.equal(res1.getStatus(), 200);
        assert.equal(res2.getStatus(), 200);
        assert.equal(issueCalls, 2, 'concurrent syncs with different cascades must run separately');
        const tasks = coordinator.queue.listBacklogTasks();
        const task1 = tasks.find((task) => task.githubIssueNumber === 1);
        const task2 = tasks.find((task) => task.githubIssueNumber === 2);
        assert.deepEqual(task1?.cascade, [{ model: 'gemini-helium', effort: 'high' }]);
        assert.deepEqual(task2?.cascade, [{ model: 'gemini-helium', effort: 'low' }]);
      } finally {
        releaseIssues();

        store.close();
      }
    });
  });
});

describe('GET /api/quota/history', () => {
  it('returns cycle_roll transitions, early_reset markers, clamped days, and empty tasks when coordinator is absent', async () => {
    await withWebServer(
      'quota-history-',
      {
        config: { webUiAuthToken: 'test-token' },
        setup: ({ dbPath }) => {
          const db = new AppDatabase(dbPath);
          const sentryState = new SentryStateManager({ db });
          const nowMs = Date.now();
          const cycle1 = new Date(nowMs - 2 * 24 * 3600 * 1000).toISOString();
          const cycle2 = new Date(nowMs + 5 * 24 * 3600 * 1000).toISOString();
          const t1 = new Date(nowMs - 3 * 24 * 3600 * 1000).toISOString();
          const t2 = new Date(nowMs - 2 * 24 * 3600 * 1000 + 60_000).toISOString();
          const earlyAt = new Date(nowMs - 36 * 3600 * 1000).toISOString();

          const raw = db.getRawDb();
          const insertSample = raw.prepare(
            'INSERT INTO pool_samples (pool_id, at, remaining_fraction, reset_time) VALUES (?, ?, ?, ?)'
          );
          insertSample.run('gemini', t1, 0.8, cycle1);
          insertSample.run('gemini', t2, 1.0, cycle2);

          sentryState.recordCycleAlert({
            poolId: 'gemini',
            resetTime: cycle1,
            kind: 'early_reset',
            headroomPercent: 35,
            firedAt: earlyAt,
          });

          return { sentryState };
        },
      },
      async ({ port }) => {
        const res = await ky.get(`http://127.0.0.1:${port}/api/quota/history?days=99`, {
          headers: { Authorization: 'Bearer test-token' },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const body = (await res.json()) as any;
        assert.equal(body.days, 30, 'days must clamp to 30');
        assert.deepEqual(body.tasks, [], 'tasks must default to [] when coordinator is absent');
        assert.equal(body.pools.length, 1);
        assert.equal(body.pools[0].poolId, 'gemini');
        assert.equal(body.pools[0].samples.length, 2);
        assert.equal(body.resets.length, 2);
        assert.equal(body.resets[0].kind, 'cycle_roll');
        assert.equal(body.resets[1].kind, 'early_reset');
      }
    );
  });
});

describe('POST /api/backlog/import-issue', () => {
  const makeJsonReq = async (body: unknown): Promise<http.IncomingMessage> => {
    const { Readable } = await import('node:stream');
    const req = Readable.from([
      Buffer.from(JSON.stringify(body)),
    ]) as unknown as http.IncomingMessage;
    (req as any).headers = { 'content-type': 'application/json' };
    return req;
  };

  it('imports a single open issue with relationships, blockers, and coordinator token', async () => {
    await withTempDir('web_import_issue_ok_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), {
        coordinatorEnabled: true,
        githubToken: 'ghp_coord_secret',
        repositories: [
          {
            id: 'repo-one',
            name: 'OtterBoops/agylity',
            path: path.join(dir, 'repo-one'),
            defaultBranch: 'main',
          },
        ],
      });
      const coordinator = new Coordinator({ configStore: store });
      let seenIssueToken: string | undefined;
      let seenRelationToken: string | undefined;
      let seenSlug: string | undefined;
      let seenNumber: number | undefined;

      try {
        const mockRes = createMockResponse();
        await handleImportGithubIssue(
          await makeJsonReq({ repositoryId: 'repo-one', issueNumber: 42 }),
          mockRes.res,
          { configStore: store, coordinator },
          'POST',
          {
            getIssue: async (slug, issueNumber, token) => {
              seenSlug = slug;
              seenNumber = issueNumber;
              seenIssueToken = token;
              return {
                ok: true,
                issue: {
                  number: 42,
                  title: 'Fix race in scheduler',
                  body: 'Details here.',
                  html_url: 'https://github.com/OtterBoops/agylity/issues/42',
                  state: 'open',
                },
              };
            },
            listIssueRelations: async (_slug, _num, token) => {
              seenRelationToken = token;
              return {
                ok: true,
                relations: {
                  blockedBy: [
                    { number: 10, title: 'Open blocker', state: 'open' },
                    { number: 7, title: 'Closed blocker', state: 'closed' },
                  ],
                  blocking: [],
                  subIssues: [],
                  parent: { number: 3, title: 'Parent epic', state: 'open' },
                },
              };
            },
          }
        );

        assert.equal(mockRes.getStatus(), 201);
        assert.equal(seenSlug, 'OtterBoops/agylity');
        assert.equal(seenNumber, 42);
        assert.equal(seenIssueToken, 'ghp_coord_secret');
        assert.equal(seenRelationToken, 'ghp_coord_secret');

        const body = mockRes.getBody();
        assert.equal(body.imported, true);
        assert.equal(body.alreadyExists, false);
        assert.equal(body.item.title, '[GH #42] Fix race in scheduler');
        assert.equal(body.item.repositoryId, 'repo-one');
        assert.equal(body.item.githubIssueNumber, 42);
        assert.equal(body.item.githubIssueUrl, 'https://github.com/OtterBoops/agylity/issues/42');
        assert.equal(body.item.maxAttempts, 2);
        assert.equal(body.item.autoCreatePr, true);
        assert.deepEqual(body.item.blockedBy, [10]);
        assert.match(body.item.prompt, /^Details here\./);
        assert.match(body.item.prompt, /\[Relationships: #42 is blocked by #10/);
        assert.match(body.item.prompt, /a sub-issue of #3/);
      } finally {
        store.close();
      }
    });
  });

  it('prevents duplicating an active issue while allowing re-import of a canceled one', async () => {
    await withTempDir('web_import_issue_dup_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), {
        coordinatorEnabled: true,
        repositories: [
          {
            id: 'repo-one',
            name: 'OtterBoops/agylity',
            path: path.join(dir, 'repo-one'),
            defaultBranch: 'main',
          },
        ],
      });
      const coordinator = new Coordinator({ configStore: store });

      try {
        const canceled = coordinator.queue.createBacklogTask({
          title: '[GH #15] Old canceled',
          prompt: 'old',
          repositoryId: 'repo-one',
          githubIssueNumber: 15,
        });
        coordinator.queue.updateBacklogTask(canceled.id, { status: 'canceled' });

        const active = coordinator.queue.createBacklogTask({
          title: '[GH #16] Already pending',
          prompt: 'active',
          repositoryId: 'repo-one',
          githubIssueNumber: 16,
        });

        let fetchCalls = 0;
        const dupRes = createMockResponse();
        await handleImportGithubIssue(
          await makeJsonReq({ repositoryId: 'repo-one', issueNumber: 16 }),
          dupRes.res,
          { configStore: store, coordinator },
          'POST',
          {
            getIssue: async () => {
              fetchCalls += 1;
              return { ok: false, reason: 'must not fetch' };
            },
          }
        );

        assert.equal(fetchCalls, 0);
        assert.equal(dupRes.getStatus(), 409);
        assert.equal(dupRes.getBody().imported, false);
        assert.equal(dupRes.getBody().alreadyExists, true);
        assert.equal(dupRes.getBody().item.id, active.id);

        const reimportRes = createMockResponse();
        await handleImportGithubIssue(
          await makeJsonReq({ repositoryId: 'repo-one', issueNumber: 15 }),
          reimportRes.res,
          { configStore: store, coordinator },
          'POST',
          {
            getIssue: async () => ({
              ok: true,
              issue: { number: 15, title: 'Reopened', body: 'New body', state: 'open' },
            }),
            listIssueRelations: async () => ({
              ok: true,
              relations: { blockedBy: [], blocking: [], subIssues: [] },
            }),
          }
        );
        assert.equal(reimportRes.getStatus(), 201);
        assert.equal(reimportRes.getBody().imported, true);
        assert.notEqual(reimportRes.getBody().item.id, canceled.id);
      } finally {
        store.close();
      }
    });
  });

  it('rejects pull requests, closed issues, unknown repos, non-GitHub repos, and invalid numbers', async () => {
    await withTempDir('web_import_issue_reject_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), {
        coordinatorEnabled: true,
        repositories: [
          {
            id: 'repo-gh',
            name: 'OtterBoops/agylity',
            path: path.join(dir, 'repo-gh'),
            defaultBranch: 'main',
          },
          {
            id: 'repo-local',
            name: 'local-only',
            path: path.join(dir, 'repo-local'),
            defaultBranch: 'main',
          },
        ],
      });
      const coordinator = new Coordinator({ configStore: store });

      try {
        const prRes = createMockResponse();
        await handleImportGithubIssue(
          await makeJsonReq({ repositoryId: 'repo-gh', issueNumber: 99 }),
          prRes.res,
          { configStore: store, coordinator },
          'POST',
          {
            getIssue: async () => ({
              ok: true,
              issue: {
                number: 99,
                title: 'A pull request',
                state: 'open',
                pull_request: { url: 'https://api.github.com/repos/OtterBoops/agylity/pulls/99' },
              },
            }),
          }
        );
        assert.equal(prRes.getStatus(), 400);
        assert.match(prRes.getBody().error, /pull request/i);

        const closedRes = createMockResponse();
        await handleImportGithubIssue(
          await makeJsonReq({ repositoryId: 'repo-gh', issueNumber: 88 }),
          closedRes.res,
          { configStore: store, coordinator },
          'POST',
          {
            getIssue: async () => ({
              ok: true,
              issue: { number: 88, title: 'Done already', state: 'closed' },
            }),
          }
        );
        assert.equal(closedRes.getStatus(), 409);
        assert.match(closedRes.getBody().error, /closed/i);

        const missingRepoRes = createMockResponse();
        await handleImportGithubIssue(
          await makeJsonReq({ repositoryId: 'no-such-repo', issueNumber: 1 }),
          missingRepoRes.res,
          { configStore: store, coordinator },
          'POST'
        );
        assert.equal(missingRepoRes.getStatus(), 404);

        const nonGhRes = createMockResponse();
        await handleImportGithubIssue(
          await makeJsonReq({ repositoryId: 'repo-local', issueNumber: 1 }),
          nonGhRes.res,
          { configStore: store, coordinator },
          'POST',
          {
            execFileAsync: async () => {
              throw new Error('not a git repo');
            },
          }
        );
        assert.equal(nonGhRes.getStatus(), 400);
        assert.match(nonGhRes.getBody().error, /GitHub/i);

        for (const badNumber of [0, -5, 1.5, '42']) {
          const badRes = createMockResponse();
          await handleImportGithubIssue(
            await makeJsonReq({ repositoryId: 'repo-gh', issueNumber: badNumber }),
            badRes.res,
            { configStore: store, coordinator },
            'POST'
          );
          assert.equal(badRes.getStatus(), 400);
        }

        assert.deepEqual(coordinator.queue.listBacklogTasks(), []);
      } finally {
        store.close();
      }
    });
  });

  it('guards against concurrent duplicate creation while reading issue relationships', async () => {
    await withTempDir('web_import_issue_race_', async (dir) => {
      const store = new ConfigStore(path.join(dir, 'test.db'), {
        coordinatorEnabled: true,
        repositories: [
          {
            id: 'repo-one',
            name: 'OtterBoops/agylity',
            path: path.join(dir, 'repo-one'),
            defaultBranch: 'main',
          },
        ],
      });
      const coordinator = new Coordinator({ configStore: store });

      try {
        const mockRes = createMockResponse();
        let insertedId = '';
        await handleImportGithubIssue(
          await makeJsonReq({ repositoryId: 'repo-one', issueNumber: 55 }),
          mockRes.res,
          { configStore: store, coordinator },
          'POST',
          {
            getIssue: async () => ({
              ok: true,
              issue: { number: 55, title: 'Raced issue', body: 'Body', state: 'open' },
            }),
            listIssueRelations: async () => {
              const row = coordinator.queue.createBacklogTask({
                title: '[GH #55] Winner',
                prompt: 'Winner',
                repositoryId: 'repo-one',
                githubIssueNumber: 55,
              });
              insertedId = row.id;
              return {
                ok: true,
                relations: { blockedBy: [], blocking: [], subIssues: [] },
              };
            },
          }
        );

        assert.equal(mockRes.getStatus(), 409);
        assert.equal(mockRes.getBody().alreadyExists, true);
        assert.equal(mockRes.getBody().item.id, insertedId);
        assert.equal(coordinator.queue.listBacklogTasks().length, 1);
      } finally {
        store.close();
      }
    });
  });

  it('routes POST /api/backlog/import-issue ahead of /api/backlog/{id}', async () => {
    await withWebServer(
      'web_import_issue_route_',
      {
        config: {
          coordinatorEnabled: true,
          webUiAuthToken: 'test-token',
          repositories: [],
        },
      },
      async ({ port }) => {
        const res = await ky.post(`http://127.0.0.1:${port}/api/backlog/import-issue`, {
          headers: { Authorization: 'Bearer test-token' },
          json: { repositoryId: 'missing', issueNumber: 12 },
          throwHttpErrors: false,
          retry: 0,
        });
        assert.equal(res.status, 404);
        const body = await res.json<{ error: string }>();
        assert.match(body.error, /Unknown repository ID: missing/);
      }
    );
  });

  it('sends Bearer token to GitHub REST issue endpoint and flags 404 as notFound', async () => {
    const originalFetch = globalThis.fetch;
    let seenUrl = '';
    let seenAuth = '';

    try {
      globalThis.fetch = async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        seenUrl = req.url;
        seenAuth = req.headers.get('authorization') ?? '';
        return new Response(JSON.stringify({ message: 'Not Found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      };

      const result = await getGithubIssue(
        'OtterBoops/agylity',
        777,
        'ghp_test_token',
        undefined,
        async () => {
          throw new Error('gh not installed');
        }
      );

      assert.equal(seenUrl, 'https://api.github.com/repos/OtterBoops/agylity/issues/777');
      assert.equal(seenAuth, 'Bearer ghp_test_token');
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.notFound, true);
      assert.match(result.reason, /Issue #777 not found/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
