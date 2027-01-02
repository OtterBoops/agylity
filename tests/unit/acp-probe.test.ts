import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import {
  AcpQuotaProbe,
  parseAcpResetTime,
  parseAcpUsageMarkdown,
  type SpawnAcpFn,
} from '../../src/sentry/acpProbe.js';
import { ConnectRpcQuotaClient, LanguageServerError } from '../../src/sentry/client.js';
import { computeBurnProjection } from '../../src/sentry/models.js';
import {
  routineMayTriggerAgain,
  routineRepoMayTriggerInCycle,
  type RoutinePolicyDeps,
} from '../../src/coordinator/routinePolicy.js';
import type { RoutineTaskRecord } from '../../src/shared/contracts.js';
import { createLogger } from '../../src/logs/logger.js';

const SAMPLE_USAGE_MARKDOWN = [
  '### Session',
  '- Context: 0 / 1048576 tokens (0%)',
  '- Total tokens: 0',
  '',
  '### Quota',
  '- **Gemini Models**',
  '  - Weekly Limit Remaining: 58% (resets 2027-01-03 00:49 UTC)',
  '  - Five Hour Limit Remaining: 98% (resets 2026-12-30 21:11 UTC)',
  '- **Claude and GPT models**',
  '  - Weekly Limit Remaining: 100% (resets 2027-01-03 02:47 UTC)',
  '  - Five Hour Limit Remaining: 100%',
].join('\n');

interface FakeAcpServerOptions {
  advertiseUsage?: boolean;
  usageText?: string | (() => string);
  onPrompt?: (promptText: string) => void;
  onCloseRpc?: () => void;
}

class FakeChildProcess extends EventEmitter {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public killed = false;
  public exitCode: number | null = null;

  public kill(): boolean {
    if (!this.killed) {
      this.killed = true;
      this.exitCode = 0;
      this.stdout.end();
      this.stderr.end();
      queueMicrotask(() => this.emit('exit', 0, null));
    }
    return true;
  }
}

const createFakeAcpSpawn = (
  options: FakeAcpServerOptions = {}
): { spawnFn: SpawnAcpFn; getSpawnCount: () => number; getProcesses: () => FakeChildProcess[] } => {
  const advertiseUsage = options.advertiseUsage ?? true;
  let spawnCount = 0;
  const processes: FakeChildProcess[] = [];

  const spawnFn: SpawnAcpFn = () => {
    spawnCount += 1;
    const child = new FakeChildProcess();
    processes.push(child);

    let buffer = '';
    child.stdin.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (!line) continue;

        const msg = JSON.parse(line) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
        };
        const writeMsg = (payload: Record<string, unknown>): void => {
          if (!child.killed) child.stdout.write(`${JSON.stringify(payload)}\n`);
        };

        if (msg.method === 'initialize') {
          writeMsg({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          writeMsg({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: `sess-${spawnCount}` },
          });
          writeMsg({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: `sess-${spawnCount}`,
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: advertiseUsage
                  ? [{ name: 'usage', description: 'Show session token usage and account quota' }]
                  : [{ name: 'help', description: 'Show help' }],
              },
            },
          });
        } else if (msg.method === 'session/prompt') {
          const prompt = msg.params?.prompt as Array<{ text?: string }> | undefined;
          const text = prompt?.[0]?.text ?? '';
          options.onPrompt?.(text);
          const reply =
            typeof options.usageText === 'function'
              ? options.usageText()
              : (options.usageText ?? SAMPLE_USAGE_MARKDOWN);
          writeMsg({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: `sess-${spawnCount}`,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: reply },
              },
            },
          });
          writeMsg({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') {
          options.onCloseRpc?.();
          writeMsg({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }
    });

    return child as unknown as ChildProcess;
  };

  return {
    spawnFn,
    getSpawnCount: () => spawnCount,
    getProcesses: () => processes,
  };
};

describe('ACP /usage quota probe', () => {
  it('parses UTC, offset, ISO, and host-local reset timestamps', () => {
    assert.equal(parseAcpResetTime('2027-01-02 22:49 UTC'), '2027-01-02T22:49:00.000Z');
    assert.equal(parseAcpResetTime('2027-01-02 22:49 GMT'), '2027-01-02T22:49:00.000Z');
    assert.equal(parseAcpResetTime('2027-01-03 00:49 +0200'), '2027-01-02T22:49:00.000Z');
    assert.equal(parseAcpResetTime('2027-01-02T22:49:34Z'), '2027-01-02T22:49:34.000Z');
    assert.equal(
      parseAcpResetTime('2027-01-03 00:49 EET'),
      new Date(2027, 0, 3, 0, 49, 0, 0).toISOString()
    );
    assert.equal(parseAcpResetTime(''), '');
    assert.equal(parseAcpResetTime('not a date'), '');
  });

  it('parses multi-group /usage markdown and ignores non-percentage lines', () => {
    const markdown = [
      SAMPLE_USAGE_MARKDOWN,
      '  - Extra Bucket: Quota info unavailable',
      '### Plan',
      '- **Ignored Section**',
      '  - Weekly Limit Remaining: 10%',
    ].join('\n');

    const groups = parseAcpUsageMarkdown(markdown);
    assert.equal(groups.length, 2);
    assert.equal(groups[0]?.displayName, 'Gemini Models');
    assert.equal(groups[0]?.buckets.length, 2);
    assert.equal(groups[0]?.buckets[0]?.window, 'weekly');
    assert.equal(groups[0]?.buckets[0]?.remainingFraction, 0.58);
    assert.equal(groups[0]?.buckets[0]?.resetTime, '2027-01-03T00:49:00.000Z');
    assert.equal(groups[0]?.buckets[1]?.window, '5h');
    assert.equal(groups[0]?.buckets[1]?.remainingFraction, 0.98);
    assert.equal(groups[1]?.displayName, 'Claude and GPT models');
    assert.equal(groups[1]?.buckets[1]?.resetTime, undefined);
  });

  it('reuses a single warm agy acp process across repeated probes and closes cleanly', async (t) => {
    let closeRpcCalled = false;
    let pollNumber = 0;
    const fake = createFakeAcpSpawn({
      usageText: () => {
        pollNumber += 1;
        return SAMPLE_USAGE_MARKDOWN.replace('58%', `${58 - pollNumber}%`);
      },
      onCloseRpc: () => {
        closeRpcCalled = true;
      },
    });
    const probe = new AcpQuotaProbe({
      agyBinPath: 'agy',
      logger: createLogger('test'),
      spawnFn: fake.spawnFn,
    });
    t.after(async () => {
      await probe.close();
    });

    const deps = {
      getRemainingCredits: async () => 42,
      logUnusableResetTimes: () => {},
      logQuotaStatus: () => {},
      nowMs: Date.parse('2026-12-30T14:00:00Z'),
    };

    const first = await probe.probe(deps);
    const second = await probe.probe(deps);

    assert.equal(fake.getSpawnCount(), 1);
    assert.equal(first.find((s) => s.poolGroup === 'gemini')?.remainingFraction, 0.57);
    assert.equal(second.find((s) => s.poolGroup === 'gemini')?.remainingFraction, 0.56);
    assert.equal(second[0]?.remainingCredits, 42);

    await probe.close();
    assert.equal(closeRpcCalled, true);
    assert.equal(fake.getProcesses()[0]?.killed, true);
  });

  it('refuses to send /usage when available_commands_update omits usage (agy < 1.5.31 guard)', async (t) => {
    let promptSent = false;
    const fake = createFakeAcpSpawn({
      advertiseUsage: false,
      onPrompt: () => {
        promptSent = true;
      },
    });
    const probe = new AcpQuotaProbe({
      agyBinPath: 'agy',
      logger: createLogger('test'),
      spawnFn: fake.spawnFn,
      commandAdvertiseWaitMs: 50,
    });
    t.after(async () => {
      await probe.close();
    });

    await assert.rejects(
      () =>
        probe.probe({
          getRemainingCredits: async () => null,
          logUnusableResetTimes: () => {},
          logQuotaStatus: () => {},
        }),
      (err: unknown) => err instanceof LanguageServerError && err.code === 'ACP_USAGE_UNSUPPORTED'
    );

    assert.equal(promptSent, false);
    assert.equal(probe.isUnsupported(), true);
    assert.equal(fake.getProcesses()[0]?.killed, true);

    await probe.close();
    assert.equal(probe.isUnsupported(), false);
  });

  it('respawns cleanly after an unexpected ACP child exit', async (t) => {
    const fake = createFakeAcpSpawn();
    const probe = new AcpQuotaProbe({
      agyBinPath: 'agy',
      logger: createLogger('test'),
      spawnFn: fake.spawnFn,
    });
    t.after(async () => {
      await probe.close();
    });

    const deps = {
      getRemainingCredits: async () => null,
      logUnusableResetTimes: () => {},
      logQuotaStatus: () => {},
    };

    await probe.probe(deps);
    assert.equal(fake.getSpawnCount(), 1);

    fake.getProcesses()[0]!.kill();
    await new Promise((resolve) => setImmediate(resolve));

    const recovered = await probe.probe(deps);
    assert.equal(fake.getSpawnCount(), 2);
    assert.equal(recovered.length, 2);
  });

  it('falls back from unsupported ACP to CLI /usage in ConnectRpcQuotaClient without respawning ACP', async (t) => {
    let cliUsageCalls = 0;
    const fake = createFakeAcpSpawn({ advertiseUsage: false });
    const client = new ConnectRpcQuotaClient({
      enableCli: true,
      enableAcp: true,
      enableProcessDiscovery: false,
      minRefreshIntervalMs: 0,
      spawnAcpFn: fake.spawnFn,
      execFileFn: async (_file, args) => {
        if (args.includes('/credits')) {
          return {
            stdout: JSON.stringify({ command: { data: { remaining_credits: 10 } } }),
            stderr: '',
          };
        }
        cliUsageCalls += 1;
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [
                      {
                        id: 'gemini-weekly',
                        name: 'Weekly Limit Remaining',
                        window: 'weekly',
                        remaining_fraction: 0.72,
                        reset_time: '2027-01-03T00:49:34Z',
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      },
      logger: createLogger('test'),
    });
    t.after(async () => {
      await client.close();
    });

    const first = await client.fetchQuota(true);
    const second = await client.fetchQuota(true);

    assert.equal(first[0]?.remainingFraction, 0.72);
    assert.equal(second[0]?.remainingFraction, 0.72);
    assert.equal(client.getLastProbeSource(), 'cli');
    assert.equal(fake.getSpawnCount(), 1);
    assert.equal(cliUsageCalls, 2);
  });

  it('preserves prior second-precision resetTime when ACP rounds down within the same minute', async (t) => {
    let acpEnabledNow = false;
    const fake = createFakeAcpSpawn({
      usageText: () =>
        [
          '### Quota',
          '- **Gemini Models**',
          '  - Weekly Limit Remaining: 58% (resets 2027-01-02 22:49 UTC)',
        ].join('\n'),
    });
    const client = new ConnectRpcQuotaClient({
      enableCli: true,
      enableAcp: true,
      enableProcessDiscovery: false,
      minRefreshIntervalMs: 0,
      spawnAcpFn: (...args) => {
        if (!acpEnabledNow) {
          throw new Error('transient ACP startup error');
        }
        return fake.spawnFn(...args);
      },
      execFileFn: async (_file, args) => {
        if (args.includes('/credits')) {
          return {
            stdout: JSON.stringify({ command: { data: { remaining_credits: 10 } } }),
            stderr: '',
          };
        }
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [
                      {
                        id: 'gemini-weekly',
                        name: 'Weekly Limit Remaining',
                        window: 'weekly',
                        remaining_fraction: 0.6,
                        reset_time: '2027-01-02T22:49:34.000Z',
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      },
      logger: createLogger('test'),
    });
    t.after(async () => {
      await client.close();
    });

    const fromCli = await client.fetchQuota(true);
    assert.equal(fromCli[0]?.resetTime, '2027-01-02T22:49:34.000Z');
    assert.equal(client.getLastProbeSource(), 'cli');

    acpEnabledNow = true;
    const fromAcp = await client.fetchQuota(true);
    assert.equal(fromAcp[0]?.remainingFraction, 0.58);
    assert.equal(fromAcp[0]?.resetTime, '2027-01-02T22:49:34.000Z');
    assert.equal(fromAcp[0]?.weekly?.resetTime, '2027-01-02T22:49:34.000Z');
    assert.equal(client.getLastProbeSource(), 'acp');
  });

  it('preserves stored second-precision resetTime on cold boot via priorResetTimeProvider', async (t) => {
    const fake = createFakeAcpSpawn({
      usageText: () =>
        [
          '### Quota',
          '- **Claude and GPT models**',
          '  - Weekly Limit Remaining: 100% (resets 2027-01-03 00:47 UTC)',
        ].join('\n'),
    });
    const client = new ConnectRpcQuotaClient({
      enableCli: true,
      enableAcp: true,
      enableProcessDiscovery: false,
      minRefreshIntervalMs: 0,
      spawnAcpFn: fake.spawnFn,
      priorResetTimeProvider: (poolId) =>
        poolId === 'claude' ? '2027-01-03T00:47:51.000Z' : undefined,
      logger: createLogger('test'),
    });
    t.after(async () => {
      await client.close();
    });

    const snapshots = await client.fetchQuota(true);
    assert.equal(snapshots[0]?.poolId, 'claude');
    assert.equal(snapshots[0]?.resetTime, '2027-01-03T00:47:51.000Z');
    assert.equal(snapshots[0]?.weekly?.resetTime, '2027-01-03T00:47:51.000Z');
  });

  it('treats routine cycle stamps within 2 minutes as the same cycle across ACP and CLI', () => {
    const deps = {
      config: { resolveConfig: () => ({}) as never },
      queue: {
        hasActiveTaskForOrigin: () => false,
        getLatestTaskForOrigin: () => undefined,
        getTask: () => undefined,
      },
      getActivePools: () => [],
      resolveDispatchModel: (m: string | undefined, d: string) => m ?? d,
    } satisfies RoutinePolicyDeps;

    const rt = {
      id: 'rt-1',
      taskNumber: 9,
      title: 'Open Claude pool',
      prompt: 'ping',
      repositoryId: 'repo-1',
      repositoryIds: ['repo-1'],
      repoStrategy: 'first_only',
      repoCursor: 0,
      cascade: [{ model: 'claude-sonnet-5-5', effort: 'medium' }],
      enabled: true,
      autoCreatePr: false,
      prPolicy: 'none',
      prMode: 'per_run',
      triggerMode: 'on_reset',
      triggerBeforeResetHours: null,
      minHeadroomPercent: null,
      lastTriggeredResetTime: '2027-01-03T00:47:51.000Z',
      lastTriggeredCycles: { claude: '2027-01-03T00:47:51.000Z' },
      lastTaskId: undefined,
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
    } satisfies RoutineTaskRecord;

    // Minute-truncated ACP stamp (51s earlier) is the same cycle.
    assert.equal(routineMayTriggerAgain(rt, 'claude', '2027-01-03T00:47:00.000Z', deps), false);
    assert.equal(
      routineRepoMayTriggerInCycle(rt, 'repo-1', 'claude', '2027-01-03T00:47:00.000Z', deps),
      false
    );
    // Minute-boundary jitter (+10s across :59 -> :00) is also the same cycle.
    assert.equal(routineMayTriggerAgain(rt, 'claude', '2027-01-03T00:48:01.000Z', deps), false);
    // A genuinely new reset window (> 2m) still triggers.
    assert.equal(routineMayTriggerAgain(rt, 'claude', '2027-01-10T00:47:00.000Z', deps), true);
  });

  it('merges mixed second-precision and minute-precision samples in computeBurnProjection', () => {
    const nowMs = Date.parse('2026-12-30T15:00:00.000Z');
    const projection = computeBurnProjection({
      nowMs,
      resetTime: '2027-01-02T22:49:00.000Z',
      samples: [
        {
          at: '2026-12-27T15:00:00.000Z',
          remainingFraction: 1.0,
          resetTime: '2027-01-02T22:49:34.000Z',
        },
        {
          at: '2026-12-30T14:40:00.000Z',
          remainingFraction: 0.54,
          resetTime: '2027-01-02T22:49:34.000Z',
        },
        {
          at: '2026-12-30T15:00:00.000Z',
          remainingFraction: 0.52,
          resetTime: '2027-01-02T22:49:00.000Z',
        },
      ],
    });
    assert.ok(projection, 'projection should be computed across mixed second/minute stamps');
    // 48% burned over 72h (~0.667%/hr) with ~79.8h left -> projects ~0%, not a damped 40%+.
    assert.equal(projection.projectedRemainingAtResetPercent, 0);
  });

  it('scrubs host credential env vars when spawning agy acp', async (t) => {
    const capturedEnvs: NodeJS.ProcessEnv[] = [];
    const fake = createFakeAcpSpawn();
    const probe = new AcpQuotaProbe({
      agyBinPath: 'agy',
      logger: createLogger('test'),
      spawnFn: (cmd, args, options) => {
        capturedEnvs.push(options.env);
        return fake.spawnFn(cmd, args, options);
      },
    });
    t.after(async () => {
      await probe.close();
    });

    const prevGithub = process.env.GITHUB_TOKEN;
    const prevWeb = process.env.WEB_UI_AUTH_TOKEN;
    const prevSecret = process.env.AGYLITY_SECRET_KEY;
    process.env.GITHUB_TOKEN = 'ghp_secret_leak_check';
    process.env.WEB_UI_AUTH_TOKEN = 'web_secret_leak_check';
    process.env.AGYLITY_SECRET_KEY = 'enc_secret_leak_check';
    try {
      await probe.probe({
        getRemainingCredits: async () => null,
        logUnusableResetTimes: () => {},
        logQuotaStatus: () => {},
      });
    } finally {
      if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGithub;
      if (prevWeb === undefined) delete process.env.WEB_UI_AUTH_TOKEN;
      else process.env.WEB_UI_AUTH_TOKEN = prevWeb;
      if (prevSecret === undefined) delete process.env.AGYLITY_SECRET_KEY;
      else process.env.AGYLITY_SECRET_KEY = prevSecret;
    }

    assert.equal(capturedEnvs.length, 1);
    assert.equal(capturedEnvs[0]!.TZ, 'UTC');
    assert.equal(capturedEnvs[0]!.GITHUB_TOKEN, undefined);
    assert.equal(capturedEnvs[0]!.WEB_UI_AUTH_TOKEN, undefined);
    assert.equal(capturedEnvs[0]!.AGYLITY_SECRET_KEY, undefined);
  });

  it('does not latch unsupported=true when startup fails before available_commands_update', async (t) => {
    let attempts = 0;
    const healthy = createFakeAcpSpawn();
    const probe = new AcpQuotaProbe({
      agyBinPath: 'agy',
      logger: createLogger('test'),
      commandAdvertiseWaitMs: 30,
      spawnFn: (cmd, args, options) => {
        attempts += 1;
        if (attempts === 1) {
          // Responds to initialize and session/new but never sends available_commands_update.
          const silentChild = new FakeChildProcess();
          let buf = '';
          silentChild.stdin.on('data', (chunk: Buffer | string) => {
            buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            let nl = buf.indexOf('\n');
            while (nl !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              nl = buf.indexOf('\n');
              if (!line) continue;
              const msg = JSON.parse(line) as { id?: number; method?: string };
              if (msg.method === 'initialize') {
                silentChild.stdout.write(
                  `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`
                );
              } else if (msg.method === 'session/new') {
                silentChild.stdout.write(
                  `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-silent' } })}\n`
                );
              }
            }
          });
          return silentChild as unknown as ChildProcess;
        }
        return healthy.spawnFn(cmd, args, options);
      },
    });
    t.after(async () => {
      await probe.close();
    });

    const deps = {
      getRemainingCredits: async () => null,
      logUnusableResetTimes: () => {},
      logQuotaStatus: () => {},
    };

    await assert.rejects(
      () => probe.probe(deps),
      (err: unknown) => err instanceof LanguageServerError && err.code === 'ACP_START_ERROR'
    );
    assert.equal(probe.isUnsupported(), false);

    const recovered = await probe.probe(deps);
    assert.equal(recovered.length, 2);
    assert.equal(attempts, 2);
  });

  it('handles proc.stdin EPIPE errors without crashing and recovers on next probe', async (t) => {
    const fake = createFakeAcpSpawn();
    const probe = new AcpQuotaProbe({
      agyBinPath: 'agy',
      logger: createLogger('test'),
      spawnFn: fake.spawnFn,
    });
    t.after(async () => {
      await probe.close();
    });

    const deps = {
      getRemainingCredits: async () => null,
      logUnusableResetTimes: () => {},
      logQuotaStatus: () => {},
    };

    await probe.probe(deps);
    const firstProc = fake.getProcesses()[0]!;
    firstProc.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    assert.equal(firstProc.killed, true);

    const recovered = await probe.probe(deps);
    assert.equal(recovered.length, 2);
    assert.equal(fake.getSpawnCount(), 2);
  });

  it('does not let a slow close() tear down a newer ACP process started concurrently', async (t) => {
    let releaseCloseRpc = (): void => {};
    let spawnCount = 0;
    const procs: FakeChildProcess[] = [];

    const spawnFn: SpawnAcpFn = () => {
      spawnCount += 1;
      const mySpawn = spawnCount;
      const child = new FakeChildProcess();
      procs.push(child);
      let buf = '';
      child.stdin.on('data', (chunk: Buffer | string) => {
        buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number; method?: string };
          const writeMsg = (payload: Record<string, unknown>) => {
            if (!child.killed) child.stdout.write(`${JSON.stringify(payload)}\n`);
          };
          if (msg.method === 'initialize') {
            writeMsg({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === 'session/new') {
            writeMsg({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sess-${mySpawn}` } });
            writeMsg({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: `sess-${mySpawn}`,
                update: {
                  sessionUpdate: 'available_commands_update',
                  availableCommands: [{ name: 'usage' }],
                },
              },
            });
          } else if (msg.method === 'session/prompt') {
            writeMsg({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: `sess-${mySpawn}`,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: SAMPLE_USAGE_MARKDOWN },
                },
              },
            });
            writeMsg({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          } else if (msg.method === 'session/close') {
            if (mySpawn === 1) {
              releaseCloseRpc = () => writeMsg({ jsonrpc: '2.0', id: msg.id, result: {} });
            } else {
              writeMsg({ jsonrpc: '2.0', id: msg.id, result: {} });
            }
          }
        }
      });
      return child as unknown as ChildProcess;
    };

    const probe = new AcpQuotaProbe({
      agyBinPath: 'agy',
      logger: createLogger('test'),
      spawnFn,
    });
    t.after(async () => {
      await probe.close();
    });

    const deps = {
      getRemainingCredits: async () => null,
      logUnusableResetTimes: () => {},
      logQuotaStatus: () => {},
    };

    await probe.probe(deps);
    assert.equal(spawnCount, 1);

    // Start close() which pauses on session/close RPC.
    const closing = probe.close();
    // Simulate first process dying and a new probe starting while close() is still awaiting.
    procs[0]!.kill();
    await new Promise((resolve) => setImmediate(resolve));
    await probe.probe(deps);
    assert.equal(spawnCount, 2);

    releaseCloseRpc();
    await closing;

    // The second process must still be alive.
    assert.equal(procs[1]!.killed, false);
  });
});
