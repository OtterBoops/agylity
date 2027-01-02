import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { createMemorySink, makeTempDir, withTempDir } from '../e2e/harness/index.js';
import { createLogger } from '../../src/logs/logger.js';
import { AppDatabase } from '../../src/storage/db.js';
import { TaskQueue, type SwarmTask } from '../../src/coordinator/queue.js';
import { buildPullRequestBody } from '../../src/runner/prompt.js';
import { cloneRepository, ensureRepository, syncMirror } from '../../src/runner/repository.js';
import {
  applyPrPolicy,
  discardBranch,
  discardWorkingTree,
  pushTaskBranch,
} from '../../src/runner/publish.js';
import { commitWorkingTree } from '../../src/runner/commit.js';
import {
  hasCoAuthorTrailer,
  isUnownedIdentity,
  parseBranchCommitLog,
  stripCoAuthorTrailers,
} from '../../src/runner/attribution.js';
import { defaultExecFileAsync, type ExecFileAsyncFn } from '../../src/sentry/discovery.js';
import { parseRunnerCliArgs } from '../../src/runner-cli.js';
import {
  RemoteSwarmRunner,
  STATUS_BODY_MAX_BYTES,
  TaskExecutor,
  buildContinuationBranchName,
  fitStatusPayload,
  isCapacityExhaustedOutput,
  isDocumentationFile,
  normalizePrPolicy,
  parseAgyTelemetry,
  redactGitSecrets,
  sumAgyTelemetry,
  type SpawnFn,
} from '../../src/runner/index.js';
import { GITHUB_ISSUE_TITLE_PREFIX } from '../../src/runner/policy.js';
import { writeRunnerStateAtomic, type PersistedRunnerState } from '../../src/runner/remote.js';
import {
  BoundedOutputBuffer,
  STREAM_MAX_BUFFER,
  runStreamedCommand,
} from '../../src/runner/exec.js';
import { HEARTBEAT_TAIL_BYTES } from '../../src/shared/contracts.js';

const TELEMETRY_LINE = '{"num_turns":4,"usage":{"total_tokens":1234,"thinking_tokens":321}}';

const createBarrier = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const stripRunnerGitConfig = (args: readonly string[]): string[] => {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '-c' && index + 1 < args.length) {
      const value = args[index + 1] ?? '';
      if (
        value === 'commit.gpgsign=false' ||
        value === 'core.fsmonitor=false' ||
        value.startsWith('core.hooksPath=')
      ) {
        index += 1;
        continue;
      }
    }
    if (arg !== undefined) result.push(arg);
  }
  return result;
};

type ExecResult = { stdout: string; stderr: string };
type ExecOptions = Parameters<typeof defaultExecFileAsync>[2];

const createBranchTrackingExec = (
  handler: (
    file: string,
    args: readonly string[],
    opts?: ExecOptions
  ) => Promise<ExecResult> | ExecResult
): typeof defaultExecFileAsync => {
  let currentBranch = '';
  return async (file, args, opts) => {
    if (file !== 'git') return handler(file, args, opts);
    const gitArgs = stripRunnerGitConfig(args);
    const cmd = gitArgs[0];
    if (cmd === 'rev-parse') {
      if (gitArgs.includes('--abbrev-ref')) {
        return { stdout: `${currentBranch}\n`, stderr: '' };
      }
      if (gitArgs.includes('--verify')) {
        return { stdout: `${'a'.repeat(40)}\n`, stderr: '' };
      }
    }
    const result = await handler(file, gitArgs, opts);
    if (cmd === 'checkout' && gitArgs[1]) {
      if (gitArgs[1] === '-B' && gitArgs[2]) currentBranch = gitArgs[2];
      else if (!gitArgs[1].startsWith('-')) currentBranch = gitArgs[1];
    } else if (cmd === 'branch' && gitArgs[1] === '-m' && gitArgs[2] && gitArgs[3]) {
      if (currentBranch === gitArgs[2]) currentBranch = gitArgs[3];
    }
    return result;
  };
};

describe('Unit Tests: Runner telemetry preservation (Workstream 2)', () => {
  describe('1. Zero-diff TaskExecutor result', () => {
    it('reports telemetry on the noChanges path instead of dropping the cost of the run', async () => {
      return withTempDir('runner_nochanges_', async (dir) => {
        const db = new AppDatabase(path.join(dir, 'test.db'));

        try {
          const queue = new TaskQueue(db);
          const task = queue.enqueue({
            repositoryName: 'agylity',
            repositoryPath: dir,
            prompt: 'Answer a question without touching files',
            cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
          });

          const executor = new TaskExecutor({
            agyBinPath: 'agy',
            dirExistsFn: () => true,
            execFileFn: createBranchTrackingExec(async (file, args) => {
              if (file === 'git' && args[0] === 'status') return { stdout: '', stderr: '' };
              if (file === 'git' && args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
              if (file === 'agy') return { stdout: `${TELEMETRY_LINE}\n`, stderr: '' };
              return { stdout: '', stderr: '' };
            }),
          });

          const result = await executor.execute(task);

          assert.equal(result.success, true);
          assert.equal(result.noChanges, true);
          assert.equal(result.branchName, null);
          assert.deepEqual(
            {
              numTurns: result.numTurns,
              totalTokens: result.totalTokens,
              thinkingTokens: result.thinkingTokens,
            },
            { numTurns: 4, totalTokens: 1234, thinkingTokens: 321 }
          );
        } finally {
          db.close();
        }
      });
    });

    it('fails the run and keeps the branch when the commit itself fails', async () => {
      return withTempDir('runner_commit_fail_', async (dir) => {
        const { task, db } = enqueueTask(dir);
        const gitCalls: string[][] = [];

        try {
          const { spawnFn } = recordSpawn((call) => finishChild(call.child, 0, 'work done\n'));

          const executor = new TaskExecutor({
            agyBinPath: 'agy',
            dirExistsFn: () => true,
            spawnFn,
            killProcessTreeFn: async () => {},
            execFileFn: createBranchTrackingExec(async (file, args) => {
              if (file !== 'git') return { stdout: '', stderr: '' };
              gitCalls.push([...args]);
              if (args[0] === 'status') return { stdout: ' M src/app.ts', stderr: '' };
              if (args[0] === 'diff' && args[1] === '--cached' && args[2] === '--quiet') {
                throw Object.assign(new Error('staged changes'), { code: 1 });
              }
              if (args[0] === 'commit') {
                const err: any = new Error('git commit failed');
                err.stderr = 'fatal: pre-commit hook declined';
                throw err;
              }
              if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
              return { stdout: '', stderr: '' };
            }),
          });

          const result = await executor.execute(task);

          assert.equal(result.success, false);
          assert.equal(result.noChanges, undefined);
          assert.match(result.error ?? '', /pre-commit hook declined/);
          assert.ok(result.branchName, 'the branch holding the uncommitted work must be kept');
          assert.equal(
            gitCalls.some((args) => args[0] === 'branch' && args.includes('-D')),
            false,
            'a failed commit must not discard the branch'
          );
        } finally {
          db.close();
        }
      });
    });
  });

  describe('2. parseAgyTelemetry', () => {
    it('reads NDJSON telemetry lines and accepts the turns alias', () => {
      const telemetry = parseAgyTelemetry(
        ['Working...', '{"turns":3}', '{"usage":{"input_tokens":10,"output_tokens":5}}'].join('\n')
      );

      assert.equal(telemetry.numTurns, 3);
      assert.equal(telemetry.inputTokens, 10);
      assert.equal(telemetry.outputTokens, 5);
      // total_tokens is never reported, so the sum of the two sides stands in for it.
      assert.equal(telemetry.totalTokens, 15);
    });

    it('ignores non-JSON noise and returns nothing for empty output', () => {
      assert.deepEqual(parseAgyTelemetry(''), {});
      assert.deepEqual(parseAgyTelemetry('plain text\n{not json}\n'), {});

      const telemetry = parseAgyTelemetry('noise\n{"conversation_id":"conv-7"}\ntrailing');
      assert.equal(telemetry.conversationId, 'conv-7');
      assert.equal(telemetry.numTurns, undefined);
    });

    it('keeps a counter undefined when no attempt reported it', () => {
      const summed = sumAgyTelemetry([{ numTurns: 2 }, { totalTokens: 10 }]);
      assert.equal(summed.numTurns, 2);
      assert.equal(summed.totalTokens, 10);
      assert.equal(summed.thinkingTokens, undefined);
    });
  });
});

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: () => boolean;
}

interface SpawnCall {
  file: string;
  args: readonly string[];
  env: Record<string, string | undefined>;
  child: FakeChild;
}

const createFakeChild = (pid: number): FakeChild => {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  return child;
};

// Emits output and closes on the next macrotask, after the runner attached its listeners.
const finishChild = (child: FakeChild, code: number, stdout = '', stderr = ''): void => {
  setImmediate(() => {
    if (stdout) child.stdout.emit('data', stdout);
    if (stderr) child.stderr.emit('data', stderr);
    child.emit('close', code, null);
  });
};

interface SpawnRecorder {
  spawnFn: SpawnFn;
  calls: SpawnCall[];
}

const recordSpawn = (onSpawn?: (call: SpawnCall, index: number) => void): SpawnRecorder => {
  const calls: SpawnCall[] = [];
  const spawnFn: SpawnFn = (file, args, options) => {
    const child = createFakeChild(9000 + calls.length);
    const env = (options?.env ?? {}) as Record<string, string | undefined>;
    const call: SpawnCall = { file, args: [...args], env, child };
    calls.push(call);
    onSpawn?.(call, calls.length - 1);
    return child as unknown as ChildProcess;
  };
  return { spawnFn, calls };
};

// `agy` argv carries the prompt directly after `-p` and the model after `--model`.
const promptOf = (call: SpawnCall | undefined): string => String(call?.args[1] ?? '');
const modelOf = (call: SpawnCall | undefined): string => {
  const args = call?.args ?? [];
  const index = args.indexOf('--model');
  return index === -1 ? '' : String(args[index + 1] ?? '');
};

interface GitFakeState {
  status: () => string;
  revList?: () => string;
  diffStat?: string;
}

const createGitExecFile = (state: GitFakeState, calls: string[][] = []) => {
  let currentBranch = '';
  return async (file: string, args: readonly string[]) => {
    if (file !== 'git') return { stdout: '', stderr: '' };
    const gitArgs = stripRunnerGitConfig(args);
    calls.push([...gitArgs]);
    const cmd = gitArgs[0];
    if (cmd === 'checkout' && gitArgs[1]) {
      if (gitArgs[1] === '-B' && gitArgs[2]) currentBranch = gitArgs[2];
      else if (!gitArgs[1].startsWith('-')) currentBranch = gitArgs[1];
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'branch' && gitArgs[1] === '-m' && gitArgs[2] && gitArgs[3]) {
      if (currentBranch === gitArgs[2]) currentBranch = gitArgs[3];
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'rev-parse') {
      if (gitArgs.includes('--abbrev-ref')) return { stdout: `${currentBranch}\n`, stderr: '' };
      if (gitArgs.includes('--verify')) return { stdout: `${'a'.repeat(40)}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'status') return { stdout: state.status(), stderr: '' };
    if (cmd === 'rev-list') return { stdout: state.revList?.() ?? '0\n', stderr: '' };
    if (cmd === 'diff' && gitArgs[1] === '--stat')
      return { stdout: state.diffStat ?? '', stderr: '' };
    return { stdout: '', stderr: '' };
  };
};

const enqueueTask = (
  dir: string,
  input: Record<string, unknown> = {}
): { task: SwarmTask; db: AppDatabase } => {
  const db = new AppDatabase(path.join(dir, 'test.db'));
  const queue = new TaskQueue(db);
  const task = queue.enqueue({
    repositoryName: 'agylity',
    repositoryPath: dir,
    prompt: 'Implement the queue worker',
    cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
    ...input,
  });
  return { task, db };
};

describe('Runner: process-group subprocess control', () => {
  it('kills the child process tree and fails the run without committing when aborted', async () => {
    return withTempDir('runner_abort_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const gitCalls: string[][] = [];
        const killedPids: number[] = [];
        const { spawnFn, calls } = recordSpawn();

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async (pid) => {
            killedPids.push(pid);
          },
          execFileFn: createGitExecFile({ status: () => '' }, gitCalls),
        });

        const controller = new AbortController();
        const run = executor.execute(task, { signal: controller.signal });

        await new Promise((resolve) => setTimeout(resolve, 25));
        controller.abort();
        const result = await run;

        assert.equal(result.success, false);
        assert.match(String(result.error), /abort/i);
        assert.equal(killedPids.length > 0, true);
        assert.equal(killedPids[0], calls[0]?.child.pid);
        assert.equal(
          gitCalls.some((args) => args[0] === 'commit' || args[0] === 'push'),
          false
        );
      } finally {
        db.close();
      }
    });
  });

  it('caps the streamed onOutput tail at 16 KB and keeps the newest bytes', async () => {
    return withTempDir('runner_tail_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const payload = `${'a'.repeat(20000)}${'b'.repeat(20000)}NEWEST_BYTES`;
        const { spawnFn } = recordSpawn((call) => {
          finishChild(call.child, 0, payload);
        });

        const tails: string[] = [];
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile({ status: () => '' }),
        });

        const result = await executor.execute(task, {
          onOutput: (tail) => {
            tails.push(tail);
          },
        });

        assert.equal(result.success, true);
        assert.equal(tails.length > 0, true);
        assert.equal(
          tails.every((tail) => tail.length <= 16384),
          true
        );
        assert.equal(tails.at(-1)?.endsWith('NEWEST_BYTES'), true);
      } finally {
        db.close();
      }
    });
  });

  it('rejects a hung command by killing its tree instead of leaking it', async () => {
    return withTempDir('runner_timeout_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const killedPids: number[] = [];
        // Never closes: only the timeout can end this run.
        const { spawnFn } = recordSpawn();

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          timeoutMs: 40,
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async (pid) => {
            killedPids.push(pid);
          },
          execFileFn: createGitExecFile({ status: () => '' }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, false);
        assert.match(String(result.error), /timed out/i);
        assert.equal(killedPids.length, 1);
      } finally {
        db.close();
      }
    });
  });

  it('rejects a nonzero exit as a failed run', async () => {
    return withTempDir('runner_exit_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const { spawnFn } = recordSpawn((call) => {
          finishChild(call.child, 3, 'partial work', 'boom: agent crashed');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile({ status: () => '' }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, false);
        assert.match(String(result.error), /boom: agent crashed/);
      } finally {
        db.close();
      }
    });
  });

  it('reaps the process group even when the child exited cleanly', async () => {
    return withTempDir('runner_clean_exit_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const killedPids: number[] = [];
        const { spawnFn } = recordSpawn((call) => {
          finishChild(call.child, 0, 'done\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async (pid) => {
            killedPids.push(pid);
          },
          execFileFn: createGitExecFile({ status: () => '', revList: () => '0\n' }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, true);
        assert.equal(
          killedPids.length,
          1,
          'a clean exit still reaps descendants left in the group'
        );
      } finally {
        db.close();
      }
    });
  });

  it('redacts a credential that surfaces on the failure path before it is logged or returned', async () => {
    return withTempDir('runner_failure_redact_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const previousToken = process.env.GITHUB_TOKEN;
      process.env.GITHUB_TOKEN = 'ghp_failurepathsecret123';

      try {
        const { spawnFn } = recordSpawn((call) => {
          finishChild(
            call.child,
            1,
            '',
            'fatal: https://x-access-token:ghp_failurepathsecret123@github.com/OtterBoops/agylity.git'
          );
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile({ status: () => '' }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, false);
        assert.equal(String(result.error).includes('ghp_failurepathsecret123'), false);
        assert.equal(String(result.output).includes('ghp_failurepathsecret123'), false);
        assert.equal(String(result.error).includes('[redacted]'), true);
      } finally {
        if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
        else process.env.GITHUB_TOKEN = previousToken;

        db.close();
      }
    });
  });
});

describe('Runner: capacity-exhaustion detection', () => {
  it('matches upstream quota refusals', () => {
    for (const text of [
      'MODEL_CAPACITY_EXHAUSTED: gemini-4-argon is out of budget',
      'rpc error: code = RESOURCE_EXHAUSTED',
      'HTTP 429 Too Many Requests',
      'status: 429',
      'server overloaded, try again later',
      'capacity exhausted for this pool',
    ]) {
      assert.equal(isCapacityExhaustedOutput(text), true, `expected a match for: ${text}`);
    }
  });

  it('ignores ordinary failures and digit-adjacent counters', () => {
    for (const text of [
      undefined,
      '',
      'fatal: not a git repository',
      'TypeError: cannot read properties of undefined',
      'wrote 1429 bytes',
      'exit code 4291',
      'compilation failed with 3 errors',
    ]) {
      assert.equal(isCapacityExhaustedOutput(text), false, `expected no match for: ${text}`);
    }
  });
});

describe('Runner: effortless models', () => {
  it('omits --effort for a model that advertises no effort variants', async () => {
    return withTempDir('runner_effortless_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        cascade: [{ model: 'gemini-pro-orchestrator-argon', effort: 'high' }],
      });

      try {
        const { spawnFn, calls } = recordSpawn((call) => {
          finishChild(call.child, 0, 'done\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile({ status: () => '', revList: () => '0\n' }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, true);
        assert.equal(modelOf(calls[0]), 'gemini-pro-orchestrator-argon');
        assert.equal(calls[0]?.args.includes('--effort'), false);
        assert.equal(promptOf(calls[0]).includes('(high reasoning)'), false);
      } finally {
        db.close();
      }
    });
  });

  it('still passes --effort for a model that advertises variants', async () => {
    return withTempDir('runner_effort_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        cascade: [{ model: 'gemini-4-argon', effort: 'high' }],
      });

      try {
        const { spawnFn, calls } = recordSpawn((call) => {
          finishChild(call.child, 0, 'done\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile({ status: () => '', revList: () => '0\n' }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, true);
        const args = calls[0]?.args ?? [];
        const effortIndex = args.indexOf('--effort');
        assert.equal(effortIndex === -1 ? '' : args[effortIndex + 1], 'high');
        assert.ok(promptOf(calls[0]).includes('`gemini-4-argon` (high)'));
      } finally {
        db.close();
      }
    });
  });
});

describe('Runner: capacity fallback with continuation context', () => {
  it('re-runs a clean tree with the next candidate model and the original prompt', async () => {
    return withTempDir('runner_fallback_clean_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        cascade: [
          { model: 'gemini-4-argon', effort: 'high' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
      });

      try {
        const { spawnFn, calls } = recordSpawn((call, index) => {
          if (index === 0) {
            finishChild(call.child, 1, 'MODEL_CAPACITY_EXHAUSTED\n');
            return;
          }
          finishChild(call.child, 0, 'done\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile({ status: () => '', revList: () => '0\n' }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, true);
        assert.equal(calls.length, 2);
        assert.equal(modelOf(calls[0]), 'gemini-4-argon');
        assert.equal(modelOf(calls[1]), 'gemini-4-hydrogen');
        assert.ok(promptOf(calls[1]).includes(task.prompt));
        assert.equal(promptOf(calls[1]).includes('[CONTINUATION CONTEXT]'), false);
      } finally {
        db.close();
      }
    });
  });

  it('hands dirty partial work over with git status, diff stat and a 2000-char tail', async () => {
    return withTempDir('runner_fallback_dirty_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        cascade: [
          { model: 'gemini-4-argon', effort: 'high' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
      });

      try {
        let statusCalls = 0;
        const gitCalls: string[][] = [];
        const firstOutput = `START_MARKER${'x'.repeat(2500)}MODEL_CAPACITY_EXHAUSTED TAIL_MARKER_END`;

        const { spawnFn, calls } = recordSpawn((call, index) => {
          if (index === 0) {
            finishChild(call.child, 1, firstOutput);
            return;
          }
          finishChild(call.child, 0, 'done\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile(
            {
              status: () => {
                statusCalls += 1;
                return statusCalls === 1 ? '' : ' M src/a.ts\n';
              },
              revList: () => '0\n',
              diffStat: ' src/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n',
            },
            gitCalls
          ),
        });

        const result = await executor.execute(task);
        const prompt = promptOf(calls[1]);

        assert.equal(result.success, true);
        assert.equal(calls.length, 2);
        assert.equal(modelOf(calls[1]), 'gemini-4-hydrogen');
        assert.ok(prompt.startsWith('[CONTINUATION CONTEXT]'));
        assert.ok(prompt.includes('A previous attempt with model gemini-4-argon'));
        assert.ok(prompt.includes('Current git status:'));
        assert.ok(prompt.includes(' M src/a.ts'));
        assert.ok(prompt.includes('Diff summary:'));
        assert.ok(prompt.includes('src/a.ts | 2 +-'));
        assert.ok(prompt.includes('TAIL_MARKER_END'));
        assert.equal(prompt.includes('START_MARKER'), false);
        assert.ok(prompt.includes(task.prompt));
        assert.equal(
          gitCalls.some((args) => args[0] === 'stash' || args[0] === 'reset'),
          false
        );
      } finally {
        db.close();
      }
    });
  });

  it('does not fail over when only the attempt’s own transcript mentions a capacity signal', async () => {
    return withTempDir('runner_transcript_capacity_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        cascade: [
          { model: 'gemini-4-argon', effort: 'high' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
      });

      try {
        const { spawnFn, calls } = recordSpawn((call, index) => {
          if (index === 0) {
            finishChild(
              call.child,
              1,
              [
                JSON.stringify({ event: 'init', conversation_id: 'c1' }),
                JSON.stringify({
                  event: 'step_update',
                  step_update: {
                    step_index: 1,
                    state: 'DONE',
                    step_type: 'agent_response',
                    text_delta: 'The tool returned 429 too many requests, so I retried it',
                  },
                }),
              ].join('\n')
            );
            return;
          }
          finishChild(call.child, 0, 'done\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile({ status: () => '', revList: () => '0\n' }),
        });

        const result = await executor.execute(task);

        assert.equal(calls.length, 1);
        assert.equal(result.success, false);
        assert.ok(String(result.output).includes('429'), String(result.output));
      } finally {
        db.close();
      }
    });
  });

  it('still fails over when the CLI result event itself reports capacity exhaustion', async () => {
    return withTempDir('runner_result_status_capacity_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        cascade: [
          { model: 'gemini-4-argon', effort: 'high' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
      });

      try {
        const { spawnFn, calls } = recordSpawn((call, index) => {
          if (index === 0) {
            finishChild(
              call.child,
              1,
              [
                JSON.stringify({ event: 'init', conversation_id: 'c1' }),
                JSON.stringify({ event: 'result', result: { status: 'CAPACITY_EXHAUSTED' } }),
              ].join('\n')
            );
            return;
          }
          finishChild(call.child, 0, 'done\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile({ status: () => '', revList: () => '0\n' }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, true);
        assert.equal(calls.length, 2);
        assert.equal(modelOf(calls[1]), 'gemini-4-hydrogen');
      } finally {
        db.close();
      }
    });
  });

  it('sums telemetry across every attempt that ran', async () => {
    return withTempDir('runner_fallback_telemetry_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        cascade: [
          { model: 'gemini-4-argon', effort: 'high' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
      });

      try {
        const { spawnFn } = recordSpawn((call, index) => {
          if (index === 0) {
            finishChild(
              call.child,
              1,
              `${TELEMETRY_LINE}\nMODEL_CAPACITY_EXHAUSTED\n`,
              'MODEL_CAPACITY_EXHAUSTED'
            );
            return;
          }
          finishChild(call.child, 0, '{"num_turns":2,"usage":{"total_tokens":100}}\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile({ status: () => '', revList: () => '0\n' }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, true);
        assert.equal(result.numTurns, 6);
        assert.equal(result.totalTokens, 1334);
        assert.equal(result.thinkingTokens, 321);
      } finally {
        db.close();
      }
    });
  });

  it('stops at the first non-capacity error without burning the remaining candidates', async () => {
    return withTempDir('runner_fallback_stop_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        cascade: [
          { model: 'gemini-4-argon', effort: 'high' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
      });

      try {
        const { spawnFn, calls } = recordSpawn((call) => {
          finishChild(call.child, 1, '', 'fatal: agent crashed on a malformed prompt');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createGitExecFile({ status: () => '' }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, false);
        assert.equal(calls.length, 1);
      } finally {
        db.close();
      }
    });
  });
});

describe('Runner: local bare mirror and reference clone', () => {
  const CLONE_URL = 'https://github.com/OtterBoops/agylity.git';

  it('clones through a bare mirror and then a reference clone', async () => {
    return withTempDir('runner_mirror_', async (dir) => {
      const mirrorRoot = path.join(dir, 'mirrors');
      const repoPath = path.join(dir, 'work', 'agylity');
      const { task, db } = enqueueTask(dir, { repositoryPath: repoPath, cloneUrl: CLONE_URL });

      try {
        const cloneCalls: string[][] = [];
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => false,
          mirrorCacheDir: mirrorRoot,
          spawnFn: recordSpawn((call) => finishChild(call.child, 0)).spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createBranchTrackingExec(async (file, args) => {
            if (file === 'git' && args.includes('clone')) {
              cloneCalls.push([...args]);
              const dest = String(args.at(-1));
              if (args.includes('--bare')) {
                mkdirSync(dest, { recursive: true });
                writeFileSync(path.join(dest, 'HEAD'), 'ref: refs/heads/main\n');
              }
            }
            if (file === 'git' && args[0] === 'status') return { stdout: '', stderr: '' };
            if (file === 'git' && args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
            return { stdout: '', stderr: '' };
          }),
        });

        const first = await executor.execute(task);
        assert.equal(first.success, true);
        assert.equal(cloneCalls[0]?.includes('--bare'), true, 'first clone seeds the bare mirror');
        assert.equal(cloneCalls[1]?.includes('--reference-if-able'), true);
        assert.equal(cloneCalls[1]?.includes('--dissociate'), true);
        assert.equal(cloneCalls[1]?.at(-2), CLONE_URL);

        cloneCalls.length = 0;
        const second = await executor.execute(task);
        assert.equal(second.success, true);
        assert.equal(
          cloneCalls.filter((args) => args.includes('--bare')).length,
          0,
          'an existing mirror is fetched, not re-cloned'
        );
        assert.equal(cloneCalls[0]?.includes('--reference-if-able'), true);
      } finally {
        db.close();
      }
    });
  });

  it('falls back to a plain clone when the mirror step throws', async () => {
    return withTempDir('runner_mirror_fallback_', async (dir) => {
      const repoPath = path.join(dir, 'work', 'agylity');
      const { task, db } = enqueueTask(dir, { repositoryPath: repoPath, cloneUrl: CLONE_URL });

      try {
        const cloneCalls: string[][] = [];
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => false,
          mirrorCacheDir: path.join(dir, 'mirrors'),
          spawnFn: recordSpawn((call) => finishChild(call.child, 0)).spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createBranchTrackingExec(async (file, args) => {
            if (file === 'git' && args.includes('--bare')) {
              cloneCalls.push([...args]);
              throw new Error('fatal: mirror is unreachable');
            }
            if (file === 'git' && args.includes('clone')) {
              cloneCalls.push([...args]);
            }
            if (file === 'git' && args[0] === 'status') return { stdout: '', stderr: '' };
            if (file === 'git' && args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
            return { stdout: '', stderr: '' };
          }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, true);
        assert.equal(cloneCalls.length, 2);
        assert.equal(cloneCalls[0]?.includes('--bare'), true);
        assert.equal(cloneCalls[1]?.includes('--reference-if-able'), false);
        assert.equal(cloneCalls[1]?.at(-2), CLONE_URL);
        assert.equal(cloneCalls[1]?.at(-1), repoPath);
      } finally {
        db.close();
      }
    });
  });

  it('carries the leased git credentials into the mirror fetch so a private remote stays fresh', async () => {
    return withTempDir('runner_mirror_auth_', async (dir) => {
      const mirrorRoot = path.join(dir, 'mirrors');
      const mirrorPath = path.join(
        mirrorRoot,
        `${createHash('sha256').update(CLONE_URL).digest('hex')}.git`
      );
      mkdirSync(mirrorPath, { recursive: true });
      writeFileSync(path.join(mirrorPath, 'HEAD'), 'ref: refs/heads/main\n');

      const repoPath = path.join(dir, 'work', 'agylity');
      const { task, db } = enqueueTask(dir, { repositoryPath: repoPath, cloneUrl: CLONE_URL });
      const leasedToken = 'ghp_leased_mirror_token_123456';

      try {
        const fetchCalls: string[][] = [];
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => false,
          mirrorCacheDir: mirrorRoot,
          spawnFn: recordSpawn((call) => finishChild(call.child, 0)).spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createBranchTrackingExec(async (file, args) => {
            if (file === 'git' && args.includes('fetch')) fetchCalls.push([...args]);
            if (file === 'git' && args[0] === 'status') return { stdout: '', stderr: '' };
            if (file === 'git' && args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
            return { stdout: '', stderr: '' };
          }),
        });

        const result = await executor.execute(task, { githubToken: leasedToken });

        assert.equal(result.success, true);
        assert.equal(fetchCalls.length, 1);
        assert.equal(fetchCalls[0]?.includes('--prune'), true);
        assert.equal(
          fetchCalls[0]?.some((arg) => arg.includes('AUTHORIZATION: basic ')),
          true,
          'the mirror fetch ran without the credentials the clone uses'
        );
        const expectedBasic = Buffer.from(`x-access-token:${leasedToken}`, 'utf8').toString(
          'base64'
        );
        assert.equal(
          fetchCalls[0]?.some((arg) => arg.includes(expectedBasic)),
          true,
          'the mirror fetch must carry the leased token, not a runner-local one'
        );
      } finally {
        db.close();
      }
    });
  });

  it('redacts leased git credentials from mirror fetch and reference-clone debug logs', async () => {
    return withTempDir('runner_mirror_redact_', async (dir) => {
      const mirrorRoot = path.join(dir, 'mirrors');
      const mirrorPath = path.join(
        mirrorRoot,
        `${createHash('sha256').update(CLONE_URL).digest('hex')}.git`
      );
      mkdirSync(mirrorPath, { recursive: true });
      writeFileSync(path.join(mirrorPath, 'HEAD'), 'ref: refs/heads/main\n');

      const leasedToken = 'ghp_leased_mirror_debug_987654';
      const basicAuth = Buffer.from(`x-access-token:${leasedToken}`, 'utf8').toString('base64');
      const sink = createMemorySink();
      const log = createLogger({ minLevel: 'debug', sinks: [sink.sink] });
      await cloneRepository(CLONE_URL, path.join(dir, 'work', 'agylity'), leasedToken, {
        log,
        dirExists: () => false,
        mirrorCacheDir: mirrorRoot,
        useMirrorCache: true,
        execFile: async (_file, args) => {
          if (args.includes('fetch')) {
            throw new Error(`fetch failed with AUTHORIZATION: basic ${basicAuth}`);
          }
          if (args.includes('--reference-if-able')) {
            throw new Error(`ref clone failed with ${leasedToken}`);
          }
          return { stdout: '', stderr: '' };
        },
      });

      const logged = sink.records.map((r) => r.formatted).join('\n');
      assert.match(logged, /Mirror fetch failed/);
      assert.match(logged, /Mirror reference clone failed/);
      assert.equal(logged.includes(basicAuth), false);
      assert.equal(logged.includes(leasedToken), false);
    });
  });

  it('never builds a mirror when useMirrorCache is false', async () => {
    return withTempDir('runner_mirror_off_', async (dir) => {
      const repoPath = path.join(dir, 'work', 'agylity');
      const { task, db } = enqueueTask(dir, { repositoryPath: repoPath, cloneUrl: CLONE_URL });

      try {
        const cloneCalls: string[][] = [];
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => false,
          useMirrorCache: false,
          spawnFn: recordSpawn((call) => finishChild(call.child, 0)).spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createBranchTrackingExec(async (file, args) => {
            if (file === 'git' && args.includes('clone')) cloneCalls.push([...args]);
            if (file === 'git' && args[0] === 'status') return { stdout: '', stderr: '' };
            if (file === 'git' && args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
            return { stdout: '', stderr: '' };
          }),
        });

        const result = await executor.execute(task);

        assert.equal(result.success, true);
        assert.equal(cloneCalls.length, 1);
        assert.equal(cloneCalls[0]?.includes('--bare'), false);
        assert.equal(cloneCalls[0]?.includes('--reference-if-able'), false);
      } finally {
        db.close();
      }
    });
  });

  it('clones bare mirror into a temp sibling and preserves an existing mirror on clone failure', async () => {
    return withTempDir('runner_mirror_fail_preserve_', async (dir) => {
      const mirrorRoot = path.join(dir, 'mirrors');
      const mirrorPath = path.join(mirrorRoot, 'abc123.git');
      const { sink } = createMemorySink();
      const log = createLogger({ sinks: [sink] });
      let clonedDest = '';
      await assert.rejects(
        () =>
          syncMirror(CLONE_URL, mirrorPath, [], {
            log,
            dirExists: existsSync,
            mirrorCacheDir: mirrorRoot,
            useMirrorCache: true,
            execFile: async (_file, args) => {
              clonedDest = String(args.at(-1));
              mkdirSync(clonedDest, { recursive: true });
              writeFileSync(path.join(clonedDest, 'partial'), 'incomplete');
              mkdirSync(mirrorPath, { recursive: true });
              writeFileSync(path.join(mirrorPath, 'HEAD'), 'ref: refs/heads/main\n');
              writeFileSync(path.join(mirrorPath, 'winner'), 'keep');
              throw new Error('fatal: simulated bare clone failure');
            },
          }),
        /simulated bare clone failure/
      );

      assert.notEqual(clonedDest, mirrorPath);
      assert.equal(clonedDest.startsWith(`${mirrorPath}.`), true);
      assert.equal(clonedDest.endsWith('.tmp'), true);
      assert.equal(existsSync(clonedDest), false, 'failed temp mirror should be removed');
      assert.equal(
        existsSync(path.join(mirrorPath, 'winner')),
        true,
        'concurrent mirror must not be deleted on failure'
      );
      assert.deepEqual(readdirSync(mirrorRoot), ['abc123.git']);
    });
  });

  it('discards temp mirror and succeeds when another runner wins the rename race', async () => {
    return withTempDir('runner_mirror_rename_race_', async (dir) => {
      const mirrorRoot = path.join(dir, 'mirrors');
      const mirrorPath = path.join(mirrorRoot, 'abc123.git');
      const { sink } = createMemorySink();
      const log = createLogger({ sinks: [sink] });
      await syncMirror(CLONE_URL, mirrorPath, [], {
        log,
        dirExists: existsSync,
        mirrorCacheDir: mirrorRoot,
        useMirrorCache: true,
        execFile: async (_file, args) => {
          const dest = String(args.at(-1));
          mkdirSync(dest, { recursive: true });
          writeFileSync(path.join(dest, 'HEAD'), 'ref: refs/heads/main\n');
          writeFileSync(path.join(dest, 'loser'), 'discard');
          mkdirSync(mirrorPath, { recursive: true });
          writeFileSync(path.join(mirrorPath, 'HEAD'), 'ref: refs/heads/main\n');
          writeFileSync(path.join(mirrorPath, 'winner'), 'keep');
          return { stdout: '', stderr: '' };
        },
      });

      assert.equal(existsSync(path.join(mirrorPath, 'winner')), true);
      assert.equal(existsSync(path.join(mirrorPath, 'loser')), false);
      assert.deepEqual(readdirSync(mirrorRoot), ['abc123.git']);
    });
  });
});

describe('Runner: ensureRepository work-tree verification', () => {
  const makeRepoDeps = (
    dir: string,
    execFile: typeof defaultExecFileAsync = defaultExecFileAsync
  ) => ({
    execFile,
    log: createLogger({ minLevel: 'error', sinks: [] }),
    dirExists: existsSync,
    mirrorCacheDir: path.join(dir, 'mirrors'),
    useMirrorCache: false,
  });

  it('skips cloning when repositoryPath is an existing git work-tree root', async () => {
    return withTempDir('ensure_repo_root_', async (dir) => {
      const repoPath = path.join(dir, 'repo');
      mkdirSync(repoPath, { recursive: true });
      await defaultExecFileAsync('git', ['init'], { cwd: repoPath });
      let cloned = false;
      const result = await ensureRepository(
        {
          repositoryPath: repoPath,
          cloneUrl: 'https://github.com/OtterBoops/agylity.git',
          onCloning: () => {
            cloned = true;
          },
        },
        makeRepoDeps(dir)
      );

      assert.deepEqual(result, {});
      assert.equal(cloned, false);
    });
  });

  it('clones into an existing empty directory when cloneUrl is configured', async () => {
    return withTempDir('ensure_repo_empty_', async (dir) => {
      const repoPath = path.join(dir, 'mountpoint');
      mkdirSync(repoPath, { recursive: true });
      const cloneCalls: string[][] = [];
      const result = await ensureRepository(
        {
          repositoryPath: repoPath,
          cloneUrl: 'https://github.com/OtterBoops/agylity.git',
        },
        makeRepoDeps(dir, async (file, args, opts) => {
          if (file === 'git' && args[0] === 'rev-parse') {
            return defaultExecFileAsync(file, args, opts);
          }
          if (file === 'git' && args.includes('clone')) {
            cloneCalls.push([...args]);
          }
          return { stdout: '', stderr: '' };
        })
      );

      assert.deepEqual(result, {});
      assert.equal(cloneCalls.length, 1);
      assert.equal(cloneCalls[0]?.at(-1), repoPath);
    });
  });

  it('fails loudly naming the path for an existing empty directory without cloneUrl', async () => {
    return withTempDir('ensure_repo_empty_no_url_', async (dir) => {
      const repoPath = path.join(dir, 'mountpoint');
      mkdirSync(repoPath, { recursive: true });
      const result = await ensureRepository({ repositoryPath: repoPath }, makeRepoDeps(dir));

      assert.ok(result.error?.includes(repoPath));
      assert.ok(result.error?.includes('empty'));
    });
  });

  it('fails loudly without deleting an existing non-empty non-repo directory', async () => {
    return withTempDir('ensure_repo_nonempty_', async (dir) => {
      const repoPath = path.join(dir, 'not-a-repo');
      const markerFile = path.join(repoPath, 'keep.txt');
      mkdirSync(repoPath, { recursive: true });
      writeFileSync(markerFile, 'important');
      let cloned = false;
      const result = await ensureRepository(
        {
          repositoryPath: repoPath,
          cloneUrl: 'https://github.com/OtterBoops/agylity.git',
          onCloning: () => {
            cloned = true;
          },
        },
        makeRepoDeps(dir)
      );

      assert.ok(result.error?.includes(repoPath));
      assert.ok(result.error?.includes('not a git repository root'));
      assert.equal(cloned, false);
      assert.equal(existsSync(markerFile), true);
    });
  });

  it('fails loudly when repositoryPath is a regular file', async () => {
    return withTempDir('ensure_repo_file_', async (dir) => {
      const filePath = path.join(dir, 'repo-file');
      writeFileSync(filePath, 'not a dir');
      const result = await ensureRepository(
        {
          repositoryPath: filePath,
          cloneUrl: 'https://github.com/OtterBoops/agylity.git',
        },
        makeRepoDeps(dir)
      );

      assert.ok(result.error?.includes(filePath));
      assert.ok(result.error?.includes('not a directory'));
      assert.equal(existsSync(filePath), true);
    });
  });

  it('rejects a non-empty subdirectory inside a parent git repository', async () => {
    return withTempDir('ensure_repo_nested_', async (dir) => {
      const parentRepo = path.join(dir, 'parent');
      const nestedDir = path.join(parentRepo, 'nested');
      mkdirSync(nestedDir, { recursive: true });
      writeFileSync(path.join(nestedDir, 'file.txt'), 'nested');
      await defaultExecFileAsync('git', ['init'], { cwd: parentRepo });
      const result = await ensureRepository(
        {
          repositoryPath: nestedDir,
          cloneUrl: 'https://github.com/OtterBoops/agylity.git',
        },
        makeRepoDeps(dir)
      );

      assert.ok(result.error?.includes(nestedDir));
      assert.ok(result.error?.includes('not a git repository root'));
    });
  });
});

const bodyBytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

const terminalPayload = (output: string, error?: string): Record<string, unknown> => ({
  status: 'completed',
  runnerId: 'runner-1',
  branchName: 'agy/abc123-implement-the-worker',
  output,
  error,
  durationMs: 1234,
  numTurns: 4,
});

describe('Runner: status report payload budget', () => {
  it('leaves a payload that already fits byte-for-byte alone', () => {
    const payload = terminalPayload('short output');
    assert.equal(fitStatusPayload(payload), payload);
  });

  it('keeps the head and the tail of an oversized output inside the body limit', () => {
    const output = `HEAD_MARKER\n${'x'.repeat(200 * 1024)}\nTAIL_MARKER`;
    const fitted = fitStatusPayload(terminalPayload(output));

    assert.ok(bodyBytesOf(fitted) <= STATUS_BODY_MAX_BYTES, `body is ${bodyBytesOf(fitted)} bytes`);
    assert.equal(fitted.status, 'completed');
    assert.equal(fitted.numTurns, 4);
    assert.equal(fitted.branchName, 'agy/abc123-implement-the-worker');

    const reported = String(fitted.output);
    assert.ok(reported.includes('HEAD_MARKER'));
    assert.ok(reported.includes('TAIL_MARKER'));
    assert.ok(reported.includes('truncated by the runner'));
    assert.ok(reported.length < output.length);
  });

  it('falls back to the error field when the output alone cannot make the body fit', () => {
    const fitted = fitStatusPayload(
      terminalPayload('o'.repeat(120 * 1024), `ERR_HEAD${'e'.repeat(120 * 1024)}ERR_TAIL`)
    );

    assert.ok(bodyBytesOf(fitted) <= STATUS_BODY_MAX_BYTES, `body is ${bodyBytesOf(fitted)} bytes`);
    assert.equal(fitted.status, 'completed');
    const reported = String(fitted.error);
    assert.ok(reported.includes('ERR_HEAD'));
    assert.ok(reported.includes('ERR_TAIL'));
  });

  it('fits a body whose bulk sits outside output and error', () => {
    const base = terminalPayload('ok');
    const shapes: Array<Record<string, unknown>> = [
      { ...base, title: 't'.repeat(96 * 1024) },
      { ...base, branchName: 'b'.repeat(96 * 1024) },
      {
        ...base,
        issueUrls: Array.from(
          { length: 1500 },
          (_, i) => `https://github.com/o/r/issues/${i}${'z'.repeat(40)}`
        ),
      },
    ];

    for (const payload of shapes) {
      const fitted = fitStatusPayload(payload);
      assert.ok(
        bodyBytesOf(fitted) <= STATUS_BODY_MAX_BYTES,
        `body is ${bodyBytesOf(fitted)} bytes for ${Object.keys(payload).join(',')}`
      );
      assert.equal(fitted.status, 'completed');
    }
  });

  it('never overshoots the budget for multibyte output', () => {
    const fitted = fitStatusPayload(terminalPayload('漢'.repeat(60 * 1024)));

    assert.ok(bodyBytesOf(fitted) <= STATUS_BODY_MAX_BYTES, `body is ${bodyBytesOf(fitted)} bytes`);
    assert.equal(typeof fitted.output, 'string');
    assert.ok(String(fitted.output).length > 0);
  });

  it('clips a control-char-heavy heartbeat tail inside the body budget', () => {
    const fitted = fitStatusPayload({
      taskId: 'task-1',
      runnerId: 'runner-1',
      outputTail: '\u0001'.repeat(HEARTBEAT_TAIL_BYTES),
    });

    assert.ok(bodyBytesOf(fitted) <= STATUS_BODY_MAX_BYTES, `body is ${bodyBytesOf(fitted)} bytes`);
    assert.equal(fitted.taskId, 'task-1');
    assert.equal(fitted.runnerId, 'runner-1');
    assert.equal(typeof fitted.outputTail, 'string');
  });
});

describe('Runner: git credential redaction', () => {
  it('strips both the token and its basic-auth encoding from captured output', () => {
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const previous = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = token;
    try {
      const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
      const redacted = redactGitSecrets(
        `fatal: https://x-access-token:${token}@github.com/o/r.git\nextraheader=${basic}`
      );

      assert.equal(redacted.includes(token), false);
      assert.equal(redacted.includes(basic), false);
      assert.ok(redacted.includes('[redacted]'));
    } finally {
      if (previous === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previous;
    }
  });

  it('leaves output untouched when no usable token is configured', () => {
    const previous = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'short';
    try {
      assert.equal(redactGitSecrets('fatal: short circuit'), 'fatal: short circuit');
    } finally {
      if (previous === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previous;
    }
  });
});

describe('Runner: leased token redaction', () => {
  it('keeps the leased token out of the run output, the heartbeat tail and the routine PR body', async () => {
    return withTempDir('runner_token_redaction_', async (dir) => {
      const token = 'ghp_leased_redaction_4f7c19ab';
      const { task, db } = enqueueTask(dir, {
        tier: 'routine',
        prompt: 'Summarise the open issues',
      });
      const agentText = `Exported GITHUB_TOKEN=${token} while checking the environment.`;
      const ndjson = [
        { event: 'init', conversation_id: 'c1' },
        {
          event: 'step_update',
          step_update: {
            step_index: 1,
            state: 'DONE',
            step_type: 'agent_response',
            text_delta: agentText,
          },
        },
        { event: 'result', result: { status: 'SUCCESS', response: agentText, num_turns: 1 } },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n');
      const tails: string[] = [];
      const exec = createWorkspaceExecFile({
        status: () => ' M src/a.ts\n',
        revList: () => '1\n',
        onGh: () => 'https://github.com/OtterBoops/agylity/pull/9\n',
      });
      const { spawnFn } = recordSpawn((call) => finishChild(call.child, 0, `${ndjson}\n`));
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        spawnFn,
        killProcessTreeFn: async () => {},
        resolveGithubIdentityFn: async () => ({ name: 'Runner', email: 'runner@example.com' }),
        execFileFn: exec.execFileFn,
      });

      try {
        const result = await executor.execute(task, {
          githubToken: token,
          onOutput: (tail) => tails.push(tail),
        });

        assert.equal(result.success, true, result.error ?? 'the run must succeed');
        assert.equal(result.output.includes(token), false, result.output);
        assert.ok(result.output.includes('[redacted]'), result.output);

        assert.ok(tails.length > 0, 'the run emitted no heartbeat tail');
        for (const tail of tails) assert.equal(tail.includes(token), false, tail);

        const prCall = exec.calls.find(
          (entry) => entry[0] === 'gh' && entry[1] === 'pr' && entry[2] === 'create'
        );
        assert.ok(prCall, 'expected a gh pr create invocation');
        const body = String(prCall[prCall.indexOf('--body') + 1] ?? '');
        assert.equal(body.includes(token), false, body);
        assert.ok(body.includes('[redacted]'), body);
      } finally {
        db.close();
      }
    });
  });

  it('keeps the leased token out of a commit subject used as task title, branch name and PR title', async () => {
    return withTempDir('runner_token_title_redaction_', async (dir) => {
      const token = 'ghp_leased_title_8a2f41cd';
      const { task, db } = enqueueTask(dir, { prompt: 'Untitled run' });
      const exec = createWorkspaceExecFile({
        status: () => ' M src/a.ts\n',
        revList: () => '1\n',
        onLog: () => `Log ${token} leak\n`,
        onGh: () => 'https://github.com/OtterBoops/agylity/pull/11\n',
      });
      const { spawnFn } = recordSpawn((call) => finishChild(call.child, 0, 'done\n'));
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        spawnFn,
        killProcessTreeFn: async () => {},
        execFileFn: exec.execFileFn,
      });

      try {
        const result = await executor.execute(task, { githubToken: token });
        assert.equal(result.success, true, result.error ?? 'the run must succeed');
        assert.equal(String(result.branchName).includes(token), false, String(result.branchName));
        assert.equal(String(result.branchName).includes('ghp'), false, String(result.branchName));
        assert.equal(String(result.resolvedTitle).includes(token), false);
        assert.ok(String(result.resolvedTitle).includes('[redacted]'));

        const prCall = exec.calls.find(
          (entry) => entry[0] === 'gh' && entry[1] === 'pr' && entry[2] === 'create'
        );
        assert.ok(prCall, 'expected a gh pr create invocation');
        if (!prCall) throw new Error('expected a gh pr create invocation');
        const titleIndex = prCall.indexOf('--title');
        const title = String(prCall[titleIndex + 1] ?? '');
        assert.equal(title.includes(token), false, title);
      } finally {
        db.close();
      }
    });
  });
});

describe('Runner: pr policy and documentation classification', () => {
  it('accepts every schema policy regardless of case or padding, and refuses anything else', () => {
    for (const policy of ['none', 'docs_only', 'issues_only', 'all'] as const) {
      assert.equal(normalizePrPolicy(`  ${policy.toUpperCase()}  `), policy);
    }
    for (const raw of [undefined, '', '   ', 'docs-only', 'alll', 'true']) {
      assert.equal(normalizePrPolicy(raw), undefined, `expected no policy for: ${raw}`);
    }
  });

  it('classifies documentation files by extension, bare licence names and docs assets', () => {
    for (const file of [
      'README.md',
      'readme',
      'LICENSE',
      'docs/guide.md',
      'Docs/diagram.png',
      '.github/CONTRIBUTING.md',
      'notes.txt',
      'docs/images/flow.svg',
      'compose.example.yaml',
      'compose.example.yml',
      'docker-compose.example.yaml',
      'docker-compose.example.yml',
      'deploy/compose.example.yaml',
    ]) {
      assert.equal(isDocumentationFile(file), true, `expected documentation: ${file}`);
    }
    for (const file of [
      'src/runner/executor.ts',
      'src/README.ts',
      'docs/schema.sql',
      'package.json',
      'scripts/build.sh',
      'compose.yaml',
      'compose.yml',
      'docker-compose.yaml',
      'docker-compose.yml',
      'deploy/compose.yaml',
    ]) {
      assert.equal(isDocumentationFile(file), false, `expected code: ${file}`);
    }
  });

  it('classifies a C-quoted non-ASCII path the way git reports it when path quoting is on', () => {
    for (const file of ['"docs/caf\\303\\251.md"', '"docs/caf\\303\\251.png"', '"docs/guide.md"']) {
      assert.equal(isDocumentationFile(file), true, `expected documentation: ${file}`);
    }
    for (const file of ['"src/caf\\303\\251.ts"', '"package.json"']) {
      assert.equal(isDocumentationFile(file), false, `expected code: ${file}`);
    }
  });

  it('builds descriptive branch names that can never collide with the base branches', () => {
    const branch = buildContinuationBranchName(
      'task-1794914459794-50a10f',
      'Refactor the runner process supervision layer for clarity and add regression tests'
    );
    assert.ok(branch.startsWith('agy/50a10f-'));
    assert.ok(branch.length <= 'agy/'.length + 8 + 1 + 32);
    assert.equal(branch.includes('main'), false);

    assert.equal(buildContinuationBranchName('task-1-abc', ''), 'agy/abc-work');
  });

  it('emits a git-valid ref for every title shape it can be handed', () => {
    const invalid = (ref: string): boolean =>
      ref === '' ||
      /\s/.test(ref) ||
      /[~^:?*\[\]\\]/.test(ref) ||
      ref.includes('..') ||
      ref.includes('//') ||
      ref.includes('@{') ||
      ref.startsWith('-') ||
      ref.endsWith('/') ||
      ref.endsWith('.') ||
      ref.endsWith('.lock') ||
      /[\x00-\x1f\x7f]/.test(ref);

    const titles = [
      '',
      '   ',
      '[GH #12]',
      'main',
      'master',
      'HEAD',
      '..dots..',
      '@{upstream}',
      'fix: a/b',
      'a'.repeat(200),
      'emoji 🚀 only',
      'multi\nline',
      '-leading dash',
    ];

    for (const title of titles) {
      const branch = buildContinuationBranchName('task-1795693744039-6524c4', title);
      assert.equal(
        invalid(branch),
        false,
        `${JSON.stringify(title)} -> ${branch} is not a valid ref`
      );
      assert.ok(branch.startsWith('agy/'), `${JSON.stringify(title)} -> ${branch}`);
      assert.notEqual(branch, 'main');
      assert.notEqual(branch, 'master');
    }
  });

  it('slugs the resolved title and strips a GitHub issue label prefix first', () => {
    assert.equal(
      buildContinuationBranchName('task-1700000000000-abc12345', '[GH #12] Fix the parser'),
      'agy/abc12345-fix-the-parser'
    );
    assert.equal(
      buildContinuationBranchName('task-1700000000000-abc12345', 'Fix the parser'),
      'agy/abc12345-fix-the-parser'
    );
    assert.equal(
      buildContinuationBranchName('task-1700000000000-abc12345', '  [gh #7]   Fix the parser'),
      'agy/abc12345-fix-the-parser'
    );

    assert.equal(GITHUB_ISSUE_TITLE_PREFIX.test('[GH #12] Fix the parser'), true);
    assert.equal(GITHUB_ISSUE_TITLE_PREFIX.test('Fix the parser'), false);
    assert.equal(
      '[GH #12] Fix the parser'.replace(GITHUB_ISSUE_TITLE_PREFIX, ''),
      'Fix the parser'
    );
  });
});

interface WorkspaceFakeOptions {
  status?: () => string;
  revList?: () => string;
  diffStat?: string;
  diffNameOnly?: () => string;
  onClone?: () => void;
  onPush?: () => void;
  onLog?: () => string;
  onGh?: (args: readonly string[]) => string;
}

const createWorkspaceExecFile = (options: WorkspaceFakeOptions = {}) => {
  const calls: string[][] = [];
  let currentBranch = '';
  const execFileFn = async (file: string, args: readonly string[]) => {
    if (file === 'gh') {
      calls.push([file, ...args]);
      return { stdout: options.onGh?.(args) ?? '', stderr: '' };
    }
    if (file !== 'git') {
      calls.push([file, ...args]);
      return { stdout: '', stderr: '' };
    }
    const gitArgs = stripRunnerGitConfig(args);
    calls.push([file, ...gitArgs]);

    const cmd = gitArgs[0];
    if (cmd === 'checkout') {
      if (gitArgs[1] === '-B' && gitArgs[2]) currentBranch = gitArgs[2];
      else if (gitArgs[1] && !gitArgs[1].startsWith('-')) currentBranch = gitArgs[1];
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'branch' && gitArgs[1] === '-m' && gitArgs[2] && gitArgs[3]) {
      if (currentBranch === gitArgs[2]) currentBranch = gitArgs[3];
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'rev-parse') {
      if (gitArgs.includes('--abbrev-ref')) return { stdout: `${currentBranch}\n`, stderr: '' };
      if (gitArgs.includes('--verify')) return { stdout: `${'a'.repeat(40)}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'clone') {
      options.onClone?.();
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'push') {
      options.onPush?.();
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'status') return { stdout: options.status?.() ?? '', stderr: '' };
    if (cmd === 'rev-list') return { stdout: options.revList?.() ?? '0\n', stderr: '' };
    if (cmd === 'log') return { stdout: options.onLog?.() ?? '', stderr: '' };
    if (cmd === 'diff' && gitArgs[1] === '--stat')
      return { stdout: options.diffStat ?? '', stderr: '' };
    if (cmd === 'diff' && gitArgs[1] === '--cached' && gitArgs[2] === '--quiet') {
      if ((options.status?.() ?? '').trim() !== '') {
        throw Object.assign(new Error('staged changes'), { code: 1 });
      }
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'diff' && gitArgs[1] === '--name-only') {
      return { stdout: options.diffNameOnly?.() ?? '', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };

  const has = (needle: string): boolean => calls.some((call) => call.includes(needle));
  // `git stash push` also carries "push", so a real publish needs both the subcommand and the remote.
  const pushed = (): boolean =>
    calls.some((call) => call[0] === 'git' && call.includes('push') && call.includes('origin'));
  return { execFileFn, calls, has, pushed };
};

const quietLogger = createLogger({ minLevel: 'error' });

describe('Runner: process control edge cases', () => {
  it('treats a zero timeout as no timeout instead of killing the child on the next tick', async () => {
    return withTempDir('runner_no_timeout_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const { spawnFn } = recordSpawn((call) => {
          setTimeout(() => finishChild(call.child, 0, 'completed\n'), 25);
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          timeoutMs: 0,
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createWorkspaceExecFile({ status: () => '' }).execFileFn,
        });

        const result = await executor.execute(task);

        assert.equal(result.success, true);
        assert.equal(result.error, undefined);
      } finally {
        db.close();
      }
    });
  });

  it('never spawns the agent when the abort signal already fired', async () => {
    return withTempDir('runner_pre_abort_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const { spawnFn, calls } = recordSpawn((call) => finishChild(call.child, 0, 'too late\n'));
        const gitCalls: string[][] = [];
        const workspace = createWorkspaceExecFile({ status: () => '' });
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: async (file, args) => {
            gitCalls.push([file, ...args]);
            return workspace.execFileFn(file, args);
          },
        });

        const controller = new AbortController();
        controller.abort();
        const result = await executor.execute(task, { signal: controller.signal });

        assert.equal(result.success, false);
        assert.match(String(result.error), /abort/i);
        assert.equal(calls.length, 0);
        assert.deepEqual(
          gitCalls,
          [],
          'an aborted run must not touch the checkout before refusing'
        );
      } finally {
        db.close();
      }
    });
  });

  it('removes a half-written clone so the next attempt clones again', async () => {
    return withTempDir('runner_clone_cleanup_', async (dir) => {
      const repoPath = path.join(dir, 'work', 'agylity');
      const { task, db } = enqueueTask(dir, {
        repositoryPath: repoPath,
        cloneUrl: 'https://github.com/OtterBoops/agylity.git',
      });

      try {
        const exec = createWorkspaceExecFile({
          onClone: () => {
            throw new Error('fatal: repository not found');
          },
        });
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          useMirrorCache: false,
          dirExistsFn: () => false,
          spawnFn: recordSpawn().spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: exec.execFileFn,
        });

        const first = await executor.execute(task);
        assert.equal(first.success, false);
        assert.match(String(first.error), /repository not found/);
        assert.equal(existsSync(repoPath), false);

        const second = await executor.execute(task);
        assert.equal(second.success, false);
        assert.equal(exec.calls.filter((call) => call[1] === 'clone').length, 2);
      } finally {
        db.close();
      }
    });
  });
});

describe('Runner: commit identity precedence', () => {
  interface IdentityRun {
    leaseIdentity?: { name: string; email: string };
    envIdentity?: { name: string; email: string };
    agentIdentity?: { name: string; email: string };
  }

  const pushedAuthor = async (run: IdentityRun): Promise<string> => {
    const { dir, cleanup } = makeTempDir('runner_identity_');
    const work = path.join(dir, 'work');
    const remote = path.join(dir, 'remote.git');
    const saved = {
      name: process.env.GIT_AUTHOR_NAME,
      email: process.env.GIT_AUTHOR_EMAIL,
      committerName: process.env.GIT_COMMITTER_NAME,
      committerEmail: process.env.GIT_COMMITTER_EMAIL,
    };
    const git = async (cwd: string, args: string[], env?: Record<string, string>) =>
      (
        await defaultExecFileAsync('git', args, {
          cwd,
          timeout: 30000,
          env: { ...process.env, ...env },
        })
      ).stdout;

    const db = new AppDatabase(path.join(dir, 'test.db'));
    try {
      await git(dir, ['init', '-q', '-b', 'main', work]);
      await git(dir, ['init', '-q', '--bare', remote]);
      await git(work, ['remote', 'add', 'origin', remote.split(path.sep).join('/')]);
      writeFileSync(path.join(work, 'README.md'), 'base\n');
      await git(work, ['add', '-A']);
      await git(work, ['commit', '-q', '-m', 'chore: base'], {
        GIT_AUTHOR_NAME: 'Human',
        GIT_AUTHOR_EMAIL: 'human@example.com',
        GIT_COMMITTER_NAME: 'Human',
        GIT_COMMITTER_EMAIL: 'human@example.com',
      });

      for (const key of [
        'GIT_AUTHOR_NAME',
        'GIT_AUTHOR_EMAIL',
        'GIT_COMMITTER_NAME',
        'GIT_COMMITTER_EMAIL',
      ]) {
        delete process.env[key];
      }
      if (run.envIdentity) {
        Object.assign(process.env, {
          GIT_AUTHOR_NAME: run.envIdentity.name,
          GIT_AUTHOR_EMAIL: run.envIdentity.email,
          GIT_COMMITTER_NAME: run.envIdentity.name,
          GIT_COMMITTER_EMAIL: run.envIdentity.email,
        });
      }

      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        prPolicy: 'all',
        resolveGithubIdentityFn: async () => ({
          name: 'Inferred',
          email: '7777+Inferred@users.noreply.github.com',
        }),
        execFileFn: async (file, args, opts) => {
          if (file === 'agy') {
            writeFileSync(path.join(work, 'a.txt'), 'a\n');
            await git(work, ['add', '-A']);
            await git(
              work,
              ['commit', '-q', '-m', 'feat: add a'],
              run.agentIdentity
                ? {
                    GIT_AUTHOR_NAME: run.agentIdentity.name,
                    GIT_AUTHOR_EMAIL: run.agentIdentity.email,
                    GIT_COMMITTER_NAME: run.agentIdentity.name,
                    GIT_COMMITTER_EMAIL: run.agentIdentity.email,
                  }
                : undefined
            );
            return { stdout: 'Done.', stderr: '' };
          }
          if (file === 'gh') throw new Error('no pull request for this task');
          return defaultExecFileAsync(file, args, opts);
        },
      });

      const task = new TaskQueue(db).enqueue({
        repositoryName: 'agylity',
        repositoryPath: work,
        prompt: 'Add a',
        cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
        prPolicy: 'all',
        pushBranch: true,
        autoCreatePr: false,
      });

      const result = await executor.execute(task, {
        githubToken: 'ghp_test_token_123',
        ...(run.leaseIdentity ? { gitIdentity: run.leaseIdentity } : {}),
      });
      assert.equal(result.success, true, result.error ?? 'the run must succeed');
      return (await git(remote, ['log', '-1', '--format=%ae', result.branchName ?? ''])).trim();
    } finally {
      db.close();
      for (const [key, value] of [
        ['GIT_AUTHOR_NAME', saved.name],
        ['GIT_AUTHOR_EMAIL', saved.email],
        ['GIT_COMMITTER_NAME', saved.committerName],
        ['GIT_COMMITTER_EMAIL', saved.committerEmail],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      cleanup();
    }
  };

  it('lets the configured identity outrank the environment and the token', async () => {
    const author = await pushedAuthor({
      leaseIdentity: { name: 'OtterBoops', email: '12345+OtterBoops@users.noreply.github.com' },
      envIdentity: { name: 'Ilya Solovyov', email: 'ilya@example.com' },
    });
    assert.equal(author, '12345+OtterBoops@users.noreply.github.com');
  });

  it('falls back to the environment before the identity inferred from the token', async () => {
    const author = await pushedAuthor({
      envIdentity: { name: 'Build Bot', email: 'build@example.com' },
    });
    assert.equal(author, 'build@example.com');
  });

  it('rewrites a commit by an identity the resolved one does not own', async () => {
    const author = await pushedAuthor({
      leaseIdentity: { name: 'OtterBoops', email: '12345+OtterBoops@users.noreply.github.com' },
      agentIdentity: { name: 'Ilya Solovyov', email: 'ilya@example.com' },
    });
    assert.equal(
      author,
      '12345+OtterBoops@users.noreply.github.com',
      'a stranger on the branch must not reach the remote'
    );
  });
});

describe('Runner: push, pull request and policy guards', () => {
  const runWithWorkspace = async (
    input: Record<string, unknown>,
    options: WorkspaceFakeOptions = {},
    executeOptions: { githubToken?: string } = {}
  ) => {
    const { dir, cleanup } = makeTempDir('runner_workspace_');
    const { task, db } = enqueueTask(dir, input);
    const exec = createWorkspaceExecFile({
      status: () => ' M src/a.ts\n',
      revList: () => '1\n',
      ...options,
    });
    const executor = new TaskExecutor({
      agyBinPath: 'agy',
      dirExistsFn: () => true,
      spawnFn: recordSpawn((call) => finishChild(call.child, 0, 'done\n')).spawnFn,
      killProcessTreeFn: async () => {},
      execFileFn: exec.execFileFn,
    });

    try {
      const result = await executor.execute(task, executeOptions);
      return { result, exec };
    } finally {
      db.close();
      cleanup();
    }
  };

  // `createWorkspaceExecFile` records each call as `[file, ...args]`.
  const prCreateFrom = (exec: { calls: string[][] }) => {
    const call = exec.calls.find(
      (entry) => entry[0] === 'gh' && entry[1] === 'pr' && entry[2] === 'create'
    );
    assert.ok(call, 'expected a gh pr create invocation');
    const flag = (name: string): string | undefined => {
      const index = call.indexOf(name);
      return index === -1 ? undefined : call[index + 1];
    };
    return { title: flag('--title'), body: flag('--body') };
  };
  const prCreateCall = (exec: { calls: string[][] }) =>
    exec.calls.find((entry) => entry[0] === 'gh' && entry[1] === 'pr' && entry[2] === 'create');

  it('asks agy for stream-json and renders its progress instead of raw NDJSON', async () => {
    return withTempDir('runner_stream_json_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const ndjson = [
        { event: 'init', conversation_id: 'c1', init: { model: 'gemini-4-argon' } },
        {
          event: 'step_update',
          step_update: {
            step_index: 1,
            state: 'ACTIVE',
            step_type: 'tool',
            tool_name: 'run_command',
            tool_info: { parameters: { CommandLine: 'npm test' } },
          },
        },
        {
          event: 'step_update',
          step_update: {
            step_index: 1,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'run_command',
            duration_seconds: 2.5,
          },
        },
        {
          event: 'result',
          result: {
            status: 'SUCCESS',
            response: 'All green\n',
            num_turns: 1,
            usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
          },
        },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n');
      const tails: string[] = [];
      const exec = createWorkspaceExecFile({ status: () => '', revList: () => '0\n' });
      const { spawnFn, calls } = recordSpawn((call) => finishChild(call.child, 0, ndjson));
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        spawnFn,
        killProcessTreeFn: async () => {},
        execFileFn: exec.execFileFn,
      });

      try {
        const result = await executor.execute(task, { onOutput: (tail) => tails.push(tail) });
        const args = calls[0]!.args;
        assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
        const tail = tails.at(-1) ?? '';
        assert.ok(tail.includes('[tool] run_command: npm test'), tail);
        assert.equal(tail.includes('"event"'), false);
        assert.equal(result.output.trim(), 'All green');
        assert.equal(result.totalTokens, 110);
        assert.equal(result.numTurns, 1);
      } finally {
        db.close();
      }
    });
  });

  it('re-runs the attempt in text mode when agy rejects --output-format', async () => {
    return withTempDir('runner_stream_fallback_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const exec = createWorkspaceExecFile({ status: () => '', revList: () => '0\n' });
      const { spawnFn, calls } = recordSpawn((call, index) =>
        index === 0
          ? finishChild(call.child, 1, '', 'unknown flag: --output-format\n')
          : finishChild(call.child, 0, 'plain text output\n')
      );
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        spawnFn,
        killProcessTreeFn: async () => {},
        execFileFn: exec.execFileFn,
      });

      try {
        const result = await executor.execute(task);
        assert.equal(calls.length, 2);
        assert.equal(calls[0]!.args.includes('--output-format'), true);
        assert.equal(calls[1]!.args.includes('--output-format'), false);
        assert.equal(result.output.trim(), 'plain text output');
      } finally {
        db.close();
      }
    });
  });

  it('keeps a failed attempt instead of re-running it when its own output prints an invalid argument', async () => {
    return withTempDir('runner_flag_reject_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const { spawnFn, calls } = recordSpawn((call, index) => {
          if (index === 0) {
            finishChild(call.child, 1, 'step 3 failed: invalid argument in the tool payload\n');
            return;
          }
          finishChild(call.child, 0, 'retried\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createWorkspaceExecFile({ status: () => '', revList: () => '0\n' })
            .execFileFn,
        });

        const result = await executor.execute(task);

        assert.equal(calls.length, 1);
        assert.equal(result.success, false);
      } finally {
        db.close();
      }
    });
  });

  it('does not re-run a failure whose stderr echoes the phrase inside a long transcript', async () => {
    return withTempDir('runner_flag_reject_long_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const { spawnFn, calls } = recordSpawn((call, index) => {
          if (index === 0) {
            finishChild(call.child, 1, '', `unknown flag: --output-format\n${'x'.repeat(2000)}`);
            return;
          }
          finishChild(call.child, 0, 'retried\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createWorkspaceExecFile({ status: () => '', revList: () => '0\n' })
            .execFileFn,
        });

        const result = await executor.execute(task);

        assert.equal(calls.length, 1);
        assert.equal(result.success, false);
      } finally {
        db.close();
      }
    });
  });

  it('does not re-run once the stream formatter has seen a stream-json event', async () => {
    return withTempDir('runner_flag_reject_stream_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const { spawnFn, calls } = recordSpawn((call, index) => {
          if (index === 0) {
            finishChild(
              call.child,
              1,
              [
                JSON.stringify({ event: 'init', conversation_id: 'c1' }),
                JSON.stringify({ event: 'result', result: { status: 'ERROR' } }),
              ].join('\n'),
              'invalid argument: --output-format\n'
            );
            return;
          }
          finishChild(call.child, 0, 'retried\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createWorkspaceExecFile({ status: () => '', revList: () => '0\n' })
            .execFileFn,
        });

        const result = await executor.execute(task);

        assert.equal(calls.length, 1);
        assert.equal(result.success, false);
      } finally {
        db.close();
      }
    });
  });

  it('decodes stdout chunks split across a multi-byte character boundary', async () => {
    return withTempDir('runner_utf8_split_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        const payload = Buffer.from('done ✅ 中文 end', 'utf8');
        const { spawnFn } = recordSpawn((call) => {
          setImmediate(() => {
            call.child.stdout.emit('data', payload.subarray(0, 4));
            call.child.stdout.emit('data', payload.subarray(4, 7));
            call.child.stdout.emit('data', payload.subarray(7, 11));
            call.child.stdout.emit('data', payload.subarray(11));
            call.child.emit('close', 0, null);
          });
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createWorkspaceExecFile({ status: () => '', revList: () => '0\n' })
            .execFileFn,
        });

        const result = await executor.execute(task);

        assert.equal(result.output, 'done ✅ 中文 end');
        assert.equal(result.output.includes('�'), false);
      } finally {
        db.close();
      }
    });
  });

  it('pushes the branch and reports the pull request URL the CLI printed', async () => {
    const { result, exec } = await runWithWorkspace(
      {},
      { onGh: () => 'https://github.com/OtterBoops/agylity/pull/42\n' }
    );

    assert.equal(result.success, true);
    assert.equal(result.prUrl, 'https://github.com/OtterBoops/agylity/pull/42');
    assert.equal(exec.pushed(), true);
  });

  it('opens the pull request asking GitHub to close the issue the run came from', async () => {
    const { exec } = await runWithWorkspace(
      { tier: 'backlog', originIssueNumber: 25 },
      { onGh: () => 'https://github.com/OtterBoops/agylity/pull/77\n' }
    );

    const { body } = prCreateFrom(exec);
    assert.equal(body?.startsWith('Closes #25\n\n'), true);
  });

  it('titles the pull request with the resolved task title instead of an id-prefixed prompt slice', async () => {
    const { result, exec } = await runWithWorkspace(
      {
        title: 'Fix the flaky scheduler test',
        prompt: '## Fix the flaky scheduler test\n\nIt re-armed a cycle that had already settled.',
      },
      { onGh: () => 'https://github.com/OtterBoops/agylity/pull/11\n' }
    );

    assert.equal(result.prUrl, 'https://github.com/OtterBoops/agylity/pull/11');
    const { title } = prCreateFrom(exec);
    assert.equal(title, 'Fix the flaky scheduler test');
    assert.equal(
      title?.includes('[Agylity]'),
      false,
      `title still carries the old prefix: ${title}`
    );
    assert.equal(title?.includes('task-'), false, `title still carries the task id: ${title}`);
  });

  it('names the branch after the resolved title with the GitHub issue prefix stripped', async () => {
    const { result } = await runWithWorkspace(
      { title: '[GH #12] Fix the parser' },
      { onGh: () => 'https://github.com/OtterBoops/agylity/pull/12\n' }
    );

    assert.equal(result.success, true);
    assert.match(String(result.branchName), /^agy\/[0-9a-f]{6}-fix-the-parser$/);
    assert.equal(String(result.branchName).replace(/^agy\/[0-9a-f]{6}-/, ''), 'fix-the-parser');
  });

  it('appends the dispatch footer once to a prompt that does not already carry one', async () => {
    const prompt = 'Investigate the outage and file a report.';
    const { exec } = await runWithWorkspace(
      { prompt },
      { onGh: () => 'https://github.com/OtterBoops/agylity/pull/12\n' }
    );

    assert.equal(
      prCreateFrom(exec).body,
      [
        prompt,
        '',
        '<sub>Automated by [Agylity](https://github.com/OtterBoops/agylity) · `gemini-4-argon` (high)<br>Independent review recommended.</sub>',
      ].join('\n')
    );
  });

  it('does not append a second dispatch footer when the prompt already ends with one', async () => {
    const prompt = [
      'Root cause: the scheduler re-armed a settled cycle.',
      '',
      '<sub>Automated by [Agylity](https://github.com/OtterBoops/agylity) · `gemini-4-argon`<br>Independent review recommended.</sub>',
    ].join('\n');
    const { exec } = await runWithWorkspace(
      { prompt, tier: 'backlog' },
      { onGh: () => 'https://github.com/OtterBoops/agylity/pull/13\n' }
    );

    const body = prCreateFrom(exec).body ?? '';
    assert.equal(body, prompt);
    assert.equal(body.split('Automated by [Agylity](').length - 1, 1, `body was: ${body}`);
  });

  it('omits the visible PR footer and switches issue instructions to the hidden marker when githubFooterEnabled is false', async () => {
    return withTempDir('agylity_footer_off_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        prompt: 'Tighten error handling',
        pushBranch: true,
        autoCreatePr: true,
      });
      try {
        const exec = createWorkspaceExecFile({
          status: () => ' M src/a.ts\n',
          revList: () => '1\n',
          onGh: () => 'https://github.com/OtterBoops/agylity/pull/14\n',
        });
        const { spawnFn, calls } = recordSpawn((call) => finishChild(call.child, 0, 'done\n'));
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: exec.execFileFn,
        });

        const result = await executor.execute(task, { githubFooterEnabled: false });
        assert.equal(result.success, true);
        assert.equal(prCreateFrom(exec).body, 'Tighten error handling');
        const sentPrompt = promptOf(calls[0]);
        assert.ok(sentPrompt.includes('<!-- agylity -->'));
        assert.equal(sentPrompt.includes('Automated by [Agylity]('), false);
      } finally {
        db.close();
      }
    });
  });

  it('uses the resolved title as the commit subject', async () => {
    const { exec } = await runWithWorkspace({
      title: 'Fix the flaky scheduler test',
      prompt: '## Fix the flaky scheduler test\n\nIt re-armed a cycle that had already settled.',
    });

    const commit = exec.calls.find((call) => call[0] === 'git' && call[1] === 'commit');
    assert.ok(commit, 'expected a git commit');
    assert.equal(commit[commit.indexOf('-m') + 1], 'Fix the flaky scheduler test');
  });

  it('derives the commit subject from the prompt when the task carries no title', async () => {
    const { exec } = await runWithWorkspace({
      prompt: '## Re-run the embed snapshot\n\nbody text',
    });

    const commit = exec.calls.find((call) => call[0] === 'git' && call[1] === 'commit');
    assert.ok(commit, 'expected a git commit');
    assert.equal(commit[commit.indexOf('-m') + 1], 'Re-run the embed snapshot');
    assert.equal(
      commit.some((arg) => arg.startsWith('Complete Antigravity continuation task')),
      false,
      `commit subject still uses the old wording: ${commit.join(' ')}`
    );
  });

  it('fails the run when the pull request cannot be opened, keeping the pushed branch', async () => {
    const token = 'ghp_pr_lease_secret_24680';
    const { result, exec } = await runWithWorkspace(
      {},
      {
        onGh: () => {
          throw new Error(`gh: not authenticated for ${token}`);
        },
      },
      { githubToken: token }
    );

    assert.equal(result.success, false);
    assert.match(String(result.branchName), /^agy\//, 'the pushed branch is preserved');
    assert.equal(exec.pushed(), true);
    assert.match(String(result.error), /could not open a pull request/);
    assert.match(String(result.error), /not authenticated/);
    assert.equal(String(result.error).includes(token), false);
    assert.match(String(result.error), /\[redacted\]/);
  });

  it('reports a rejected push as a failed run and names the missing lease', async () => {
    const { result } = await runWithWorkspace(
      {},
      {
        onPush: () => {
          throw new Error("fatal: could not read Username for 'https://github.com'");
        },
      }
    );

    assert.equal(result.success, false);
    assert.match(String(result.error), /Git push to origin\/agy\//);
    assert.match(String(result.error), /coordinator leased no GitHub token/);
  });

  it('never authenticates from a legacy runner GITHUB_TOKEN', async () => {
    const previous = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_legacy_runner_token_123456';
    try {
      const { result, exec } = await runWithWorkspace(
        {},
        { onGh: () => 'https://github.com/OtterBoops/agylity/pull/18\n' }
      );

      assert.equal(result.success, true);
      const gitCalls = exec.calls.filter((call) => call[0] === 'git');
      assert.equal(
        gitCalls.some((call) => call.includes('-c')),
        false,
        'a legacy runner token must not reach git auth'
      );
    } finally {
      if (previous === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previous;
    }
  });

  it('fails a docs_only run that touched code and names the offending files', async () => {
    const { result, exec } = await runWithWorkspace(
      { tier: 'backlog', prPolicy: 'docs_only' },
      { diffNameOnly: () => 'src/runner/executor.ts\nREADME.md\nsrc/web/server.ts\n' }
    );

    assert.equal(result.success, false);
    assert.equal(result.noChanges, undefined);
    assert.equal(result.branchName, null);
    assert.match(String(result.error), /docs_only/);
    assert.match(String(result.error), /src\/runner\/executor\.ts/);
    assert.match(String(result.error), /src\/web\/server\.ts/);
    assert.equal(String(result.error).includes('README.md'), false);
    assert.equal(exec.pushed(), false);
    assert.equal(exec.has('-D'), true);
  });

  it('lets a documentation-only branch through the docs_only policy', async () => {
    const { result, exec } = await runWithWorkspace(
      { tier: 'backlog', prPolicy: 'docs_only' },
      {
        diffNameOnly: () => 'docs/guide.md\nREADME.md\n',
        onGh: () => 'https://github.com/OtterBoops/agylity/pull/41\n',
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.noChanges, undefined);
    assert.equal(exec.pushed(), true);
  });

  it('reads the docs_only diff unquoted so a non-ASCII documentation path passes', async () => {
    const { result, exec } = await runWithWorkspace(
      { tier: 'backlog', prPolicy: 'docs_only' },
      { diffNameOnly: () => 'docs/café.md\0docs/guide.md\0' }
    );

    const diffCall = exec.calls.find((call) => call[1] === 'diff' && call[2] === '--name-only');
    assert.equal(diffCall?.includes('-z'), true);
    assert.equal(diffCall?.includes('--no-renames'), true);
    assert.equal(result.noChanges, undefined);
    assert.equal(exec.pushed(), true);
  });

  it('fails a docs_only run when the commit diff cannot be inspected', async () => {
    const { result, exec } = await runWithWorkspace(
      { tier: 'backlog', prPolicy: 'docs_only' },
      {
        diffNameOnly: () => {
          throw new Error('fatal: bad object HEAD');
        },
      }
    );

    assert.equal(result.success, false);
    assert.equal(result.branchName, null);
    assert.match(String(result.error), /docs_only/);
    assert.match(String(result.error), /could not be inspected/);
    assert.equal(exec.pushed(), false);
    assert.equal(exec.has('-D'), true);
  });

  it('footers the pull request with the cascade hop that actually executed', async () => {
    return withTempDir('runner_pr_footer_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        cascade: [
          { model: 'gemini-4-argon', effort: 'high' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
      });
      const { spawnFn } = recordSpawn((call, index) => {
        if (index === 0) finishChild(call.child, 1, 'MODEL_CAPACITY_EXHAUSTED\n');
        else finishChild(call.child, 0, 'done\n');
      });
      const bodies: string[] = [];
      const exec = createWorkspaceExecFile({
        status: () => ' M src/a.ts\n',
        revList: () => '1\n',
        onGh: (args) => {
          const bodyIndex = args.indexOf('--body');
          if (bodyIndex !== -1) bodies.push(String(args[bodyIndex + 1] ?? ''));
          return 'https://github.com/OtterBoops/agylity/pull/7\n';
        },
      });
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        spawnFn,
        killProcessTreeFn: async () => {},
        execFileFn: exec.execFileFn,
      });

      try {
        const result = await executor.execute(task);
        const footer = bodies[0]?.split('\n').at(-1) ?? '';

        assert.equal(result.prUrl, 'https://github.com/OtterBoops/agylity/pull/7');
        assert.equal(footer.includes('`gemini-4-hydrogen`'), true, `footer was: ${footer}`);
        assert.equal(
          footer.includes('`gemini-4-hydrogen` (medium)'),
          true,
          `footer was: ${footer}`
        );
        assert.equal(footer.includes('`gemini-4-argon`'), false);
      } finally {
        db.close();
      }
    });
  });

  it('suppresses an autonomous branch outright under the none policy', async () => {
    const { result, exec } = await runWithWorkspace({ tier: 'routine', prPolicy: 'none' });

    assert.equal(result.success, true);
    assert.equal(result.noChanges, true);
    assert.match(String(result.output), /PR policy is 'none'/);
    assert.equal(exec.pushed(), false);
    assert.equal(exec.has('-D'), true);
    assert.equal(
      exec.calls.some((call) => call[0] === 'git' && call[1] === 'commit'),
      false
    );
    assert.equal(
      exec.calls.some((call) => call[0] === 'git' && call[1] === 'reset'),
      true
    );
  });

  it('reports the issues an issues_only run filed even when the agent left edits behind', async () => {
    const duringRun = new Date(Date.now() + 60_000).toISOString();
    const { result, exec } = await runWithWorkspace(
      { repositoryName: 'OtterBoops/agylity', prPolicy: 'issues_only' },
      {
        status: () => ' M src/a.ts\n?? notes.txt\n',
        revList: () => '1\n',
        onGh: (args) =>
          args[0] === 'issue'
            ? JSON.stringify([
                {
                  number: 31,
                  title: 'Retry loop spins on a 409',
                  url: 'https://github.com/OtterBoops/agylity/issues/31',
                  body: '*Dispatched via Agylity (backlog) — please review carefully.*',
                  createdAt: duringRun,
                },
              ])
            : '',
      }
    );

    assert.equal(result.success, true);
    assert.deepEqual(result.issueUrls, ['https://github.com/OtterBoops/agylity/issues/31']);
    assert.equal(result.resolvedTitle, 'Retry loop spins on a 409');
    assert.equal(result.branchName, null);
    assert.equal(exec.pushed(), false);
    assert.equal(
      exec.calls.some((call) => call[0] === 'git' && call[1] === 'commit'),
      false
    );
    assert.equal(
      exec.calls.some((call) => call[0] === 'git' && call[1] === 'reset'),
      true
    );
    assert.equal(
      exec.calls.some((call) => call[0] === 'git' && call[1] === 'clean'),
      true
    );
    assert.match(String(result.output), /\[Policy Guard\] Discarded 2 uncommitted path/);
  });

  it('opens a routine pull request as a draft and a human tier for review', async () => {
    const routine = await runWithWorkspace(
      { tier: 'routine' },
      { onGh: () => 'https://github.com/OtterBoops/agylity/pull/5\n' }
    );
    const routineCall = prCreateCall(routine.exec);
    assert.ok(routineCall, 'expected a gh pr create invocation');
    assert.equal(routineCall.includes('--draft'), true);

    const immediate = await runWithWorkspace(
      { tier: 'immediate' },
      { onGh: () => 'https://github.com/OtterBoops/agylity/pull/6\n' }
    );
    assert.equal(prCreateCall(immediate.exec)?.includes('--draft'), false);

    const docsRoutine = await runWithWorkspace(
      { tier: 'routine', prPolicy: 'docs_only' },
      { onGh: () => 'https://github.com/OtterBoops/agylity/pull/7\n' }
    );
    const docsCall = prCreateCall(docsRoutine.exec);
    assert.ok(docsCall, 'expected a gh pr create invocation for docs_only routine');
    assert.equal(docsCall.includes('--draft'), false);
  });

  it('fails a pushed run whose gh pr create printed no pull request URL', async () => {
    const { result, exec } = await runWithWorkspace({}, { onGh: () => '' });

    assert.equal(result.success, false);
    assert.match(String(result.error), /could not open a pull request/);
    assert.match(String(result.error), /no pull request URL/);
    assert.match(String(result.branchName), /^agy\//);
    assert.equal(exec.pushed(), true);
  });

  it('applies the policy to an immediate dispatch as well', async () => {
    const { result, exec } = await runWithWorkspace({ prPolicy: 'none' });

    assert.equal(result.success, true);
    assert.equal(result.noChanges, true);
    assert.match(String(result.output), /PR policy is 'none'/);
    assert.equal(exec.pushed(), false);
    assert.equal(exec.has('-D'), true);
  });

  it('fails an immediate dispatch under docs_only when it touched code', async () => {
    const { result, exec } = await runWithWorkspace(
      { prPolicy: 'docs_only' },
      { diffNameOnly: () => 'src/web/server.ts\n' }
    );

    assert.equal(result.success, false);
    assert.match(String(result.error), /src\/web\/server\.ts/);
    assert.equal(exec.pushed(), false);
    assert.equal(exec.has('-D'), true);
  });

  const runZeroDiffWithGh = async (onGh: (args: readonly string[]) => string) => {
    const { dir, cleanup } = makeTempDir('runner_issue_deliverable_');
    const { task, db } = enqueueTask(dir, {
      repositoryName: 'OtterBoops/agylity',
      prPolicy: 'issues_only',
    });
    const { spawnFn } = recordSpawn((call) => finishChild(call.child, 0, 'analysis done\n'));
    const exec = createWorkspaceExecFile({ status: () => '', revList: () => '0\n', onGh });
    const executor = new TaskExecutor({
      agyBinPath: 'agy',
      dirExistsFn: () => true,
      spawnFn,
      killProcessTreeFn: async () => {},
      execFileFn: exec.execFileFn,
    });

    try {
      const result = await executor.execute(task);
      return { result, exec };
    } finally {
      db.close();
      cleanup();
    }
  };

  it('reports filed GitHub issues as the deliverable of a zero-diff run', async () => {
    const duringRun = new Date(Date.now() + 60_000).toISOString();
    const { result, exec } = await runZeroDiffWithGh((args) => {
      if (args[0] !== 'issue') return '';
      return JSON.stringify([
        {
          number: 14,
          url: 'https://github.com/OtterBoops/agylity/issues/14',
          body: 'Root cause found.\n\n<sub>Automated by [Agylity](https://github.com/OtterBoops/agylity) · `gemini-4-argon`<br>Independent review recommended.</sub>',
          createdAt: duringRun,
        },
        {
          number: 16,
          url: 'https://github.com/OtterBoops/agylity/issues/16',
          body: 'Tracked with hidden marker.\n\n<!-- agylity -->',
          createdAt: duringRun,
        },
        {
          number: 15,
          url: 'https://github.com/OtterBoops/agylity/issues/15',
          body: 'Filed by a human while the run was in flight.',
          createdAt: duringRun,
        },
        {
          number: 9,
          url: 'https://github.com/OtterBoops/agylity/issues/9',
          body: '*Dispatched via Agylity (routine) — please review carefully.*',
          createdAt: '2020-01-01T00:00:00.000Z',
        },
      ]);
    });

    assert.equal(result.success, true);
    assert.equal(result.noChanges, undefined);
    assert.deepEqual(result.issueUrls, [
      'https://github.com/OtterBoops/agylity/issues/14',
      'https://github.com/OtterBoops/agylity/issues/16',
    ]);
    assert.match(String(result.output), /\[Deliverable\] Filed GitHub issues/);
    assert.equal(exec.pushed(), false);
  });

  it('keeps a zero-diff run as no_changes when the window holds no Agylity issues', async () => {
    const { result } = await runZeroDiffWithGh((args) =>
      args[0] === 'issue'
        ? JSON.stringify([
            {
              number: 15,
              url: 'https://github.com/OtterBoops/agylity/issues/15',
              body: 'Filed by a human during the run.',
              createdAt: new Date(Date.now() + 60_000).toISOString(),
            },
          ])
        : ''
    );

    assert.equal(result.success, true);
    assert.equal(result.noChanges, true);
    assert.equal(result.issueUrls, undefined);
  });

  it('treats an unreadable GitHub issue listing as no deliverable rather than a failed run', async () => {
    const { result } = await runZeroDiffWithGh(() => {
      throw new Error('gh: not authenticated');
    });

    assert.equal(result.success, true);
    assert.equal(result.noChanges, true);
    assert.equal(result.issueUrls, undefined);
  });
});

describe('Runner: deliverable-settled titles', () => {
  const runDeliverable = async (
    input: Record<string, unknown>,
    options: WorkspaceFakeOptions = {}
  ) => {
    const { dir, cleanup } = makeTempDir('runner_deliverable_');
    const { task, db } = enqueueTask(dir, input);
    const exec = createWorkspaceExecFile({
      status: () => '',
      revList: () => '1\n',
      onGh: () => 'https://github.com/OtterBoops/agylity/pull/77\n',
      ...options,
    });
    const executor = new TaskExecutor({
      agyBinPath: 'agy',
      dirExistsFn: () => true,
      spawnFn: recordSpawn((call) => finishChild(call.child, 0, 'done\n')).spawnFn,
      killProcessTreeFn: async () => {},
      execFileFn: exec.execFileFn,
    });

    try {
      return { result: await executor.execute(task), exec };
    } finally {
      db.close();
      cleanup();
    }
  };

  const branchRename = (exec: { calls: string[][] }) =>
    exec.calls.find((call) => call[0] === 'git' && call[1] === 'branch' && call[2] === '-m');
  const prTitleFrom = (exec: { calls: string[][] }): string | undefined => {
    const call = exec.calls.find(
      (entry) => entry[0] === 'gh' && entry[1] === 'pr' && entry[2] === 'create'
    );
    return call?.[call.indexOf('--title') + 1];
  };

  it('settles an untitled run on the commit the agent authored and renames the branch for it', async () => {
    const { result, exec } = await runDeliverable({}, { onLog: () => 'Add the lease reaper\n' });

    assert.equal(result.success, true);
    assert.equal(result.resolvedTitle, 'Add the lease reaper');
    assert.match(String(result.branchName), /^agy\/[0-9a-f]{6}-add-the-lease-reaper$/);

    const rename = branchRename(exec);
    assert.ok(rename, 'expected a git branch -m before publishing');
    assert.notEqual(rename[3], rename[4]);
    assert.equal(rename[4], result.branchName);

    const push = exec.calls.find(
      (call) => call[0] === 'git' && call.includes('push') && call.includes('origin')
    );
    assert.equal(push?.includes(String(result.branchName)), true);
    assert.ok(
      exec.calls.indexOf(rename) < exec.calls.indexOf(push),
      'branch rename happened after the push'
    );

    assert.equal(prTitleFrom(exec), 'Add the lease reaper');
  });

  it('settles a routine run from its deliverable, keeping the routine name on its origin', async () => {
    const { result, exec } = await runDeliverable(
      { tier: 'routine', title: 'Nightly sweep' },
      { onLog: () => 'Refresh the dependency lockfile\n' }
    );

    assert.equal(result.resolvedTitle, 'Refresh the dependency lockfile');
    assert.match(String(result.branchName), /-refresh-the-dependency-lockfile$/);
    assert.ok(branchRename(exec), 'a routine run still renames its branch from the deliverable');
    assert.equal(prTitleFrom(exec), 'Refresh the dependency lockfile');
  });

  it('keeps a human-typed title and never renames the branch for it', async () => {
    const { result, exec } = await runDeliverable(
      { title: 'Human picked this', tier: 'immediate' },
      { onLog: () => 'Agent wrote this instead\n' }
    );

    assert.equal(result.resolvedTitle, undefined);
    assert.equal(branchRename(exec), undefined);
    assert.match(String(result.branchName), /-human-picked-this$/);
    assert.equal(prTitleFrom(exec), 'Human picked this');
  });

  it('preserves commit subjects over 72 chars in the PR title while keeping the dashboard title clipped', async () => {
    const longSubject =
      'fix(queue): use tailWindow in capOutput to avoid splitting surrogate pairs (#20)';
    const { result, exec } = await runDeliverable(
      { tier: 'routine', title: 'Bug hunt' },
      { onLog: () => `${longSubject}\n` }
    );

    assert.ok(
      (result.resolvedTitle?.length ?? 0) <= 72,
      'dashboard resolvedTitle stays within the 72-char budget'
    );
    assert.equal(
      prTitleFrom(exec),
      'Use tailWindow in capOutput to avoid splitting surrogate pairs (#20)'
    );
  });

  it('settles the title from a filed issue and clears the discarded branch', async () => {
    const duringRun = new Date(Date.now() + 60_000).toISOString();
    const { result, exec } = await runDeliverable(
      { repositoryName: 'OtterBoops/agylity', prPolicy: 'issues_only' },
      {
        revList: () => '0\n',
        onGh: (args) =>
          args[0] === 'issue'
            ? JSON.stringify([
                {
                  number: 21,
                  title: 'Parser drops the trailing token',
                  url: 'https://github.com/OtterBoops/agylity/issues/21',
                  body: '*Dispatched via Agylity (backlog) — please review carefully.*',
                  createdAt: duringRun,
                },
              ])
            : '',
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.resolvedTitle, 'Parser drops the trailing token');
    assert.deepEqual(result.issueUrls, ['https://github.com/OtterBoops/agylity/issues/21']);
    assert.equal(result.branchName, null);
    assert.equal(exec.pushed(), false);
  });

  it('counts the extra issues in the settled title', async () => {
    const duringRun = new Date(Date.now() + 60_000).toISOString();
    const { result } = await runDeliverable(
      { repositoryName: 'OtterBoops/agylity', prPolicy: 'issues_only' },
      {
        revList: () => '0\n',
        onGh: (args) =>
          args[0] === 'issue'
            ? JSON.stringify([
                {
                  number: 21,
                  title: 'Parser drops the trailing token',
                  url: 'https://github.com/OtterBoops/agylity/issues/21',
                  body: '*Dispatched via Agylity (backlog) — please review carefully.*',
                  createdAt: duringRun,
                },
                {
                  number: 22,
                  title: 'Tokenizer drops the leading token',
                  url: 'https://github.com/OtterBoops/agylity/issues/22',
                  body: '*Dispatched via Agylity (backlog) — please review carefully.*',
                  createdAt: duringRun,
                },
              ])
            : '',
      }
    );

    assert.equal(result.resolvedTitle, 'Parser drops the trailing token (+1)');
    assert.equal(result.issueUrls?.length, 2);
    assert.equal(result.branchName, null);
  });

  it('clears the branch name when a policy suppresses the run', async () => {
    const { result, exec } = await runDeliverable({ prPolicy: 'none' });

    assert.equal(result.success, true);
    assert.equal(result.noChanges, true);
    assert.equal(result.branchName, null);
    assert.equal(exec.has('-D'), true);
  });
});

describe('Runner: policy directives', () => {
  const promptForPolicy = async (prPolicy: string): Promise<string> => {
    const { dir, cleanup } = makeTempDir('runner_policy_prompt_');
    const { task, db } = enqueueTask(dir, { prPolicy });
    const { spawnFn, calls } = recordSpawn((call) => finishChild(call.child, 0, 'done\n'));
    const executor = new TaskExecutor({
      agyBinPath: 'agy',
      dirExistsFn: () => true,
      spawnFn,
      killProcessTreeFn: async () => {},
      execFileFn: createWorkspaceExecFile({ status: () => '', revList: () => '0\n' }).execFileFn,
    });

    try {
      await executor.execute(task);
      return promptOf(calls[0]);
    } finally {
      db.close();
      cleanup();
    }
  };

  it('asks the model to implement and commit the work under the all policy', async () => {
    const prompt = await promptForPolicy('all');

    assert.match(prompt, /\[Policy: Implement the requested changes on this branch/);
    assert.match(prompt, /commit your changes/);
    assert.doesNotMatch(prompt, /Do NOT modify repository files/);
  });

  it('restricts the working tree to documentation under docs_only', async () => {
    const prompt = await promptForPolicy('docs_only');

    assert.match(prompt, /\[Policy: Documentation only/);
    assert.match(prompt, /do NOT modify source code/);
  });

  it('forbids file edits and PRs under issues_only', async () => {
    const prompt = await promptForPolicy('issues_only');

    assert.match(prompt, /\[Policy: Issues Only/);
    assert.match(prompt, /GitHub Issues only/);
  });

  it('asks for read-only analysis under none', async () => {
    const prompt = await promptForPolicy('none');

    assert.match(prompt, /\[Policy: Read-only analysis/);
    assert.match(prompt, /do NOT modify repository files/);
  });
});

describe('Runner: capacity handoff prompt', () => {
  it('keeps the issues_only policy and attribution suffixes on the continuation prompt', async () => {
    return withTempDir('runner_handoff_policy_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        tier: 'backlog',
        prPolicy: 'issues_only',
        cascade: [
          { model: 'gemini-4-argon', effort: 'high' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
      });

      try {
        let statusCalls = 0;
        const { spawnFn, calls } = recordSpawn((call, index) => {
          if (index === 0) finishChild(call.child, 1, 'MODEL_CAPACITY_EXHAUSTED\n');
          else finishChild(call.child, 0, 'done\n');
        });
        const exec = createWorkspaceExecFile({
          status: () => {
            statusCalls += 1;
            return statusCalls === 1 ? '' : ' M src/a.ts\n';
          },
          revList: () => '0\n',
          diffStat: ' src/a.ts | 1 +\n',
        });
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: exec.execFileFn,
        });

        const result = await executor.execute(task);
        const handoff = promptOf(calls[1]);

        assert.equal(result.success, true);
        assert.equal(calls.length, 2);
        assert.ok(handoff.startsWith('[CONTINUATION CONTEXT]'));
        assert.ok(handoff.includes('[Policy: Issues Only'));
        assert.ok(handoff.includes('Automated by [Agylity]('));
      } finally {
        db.close();
      }
    });
  });
});

describe('Runner: persisted identity', () => {
  const writeState = (statePath: string) =>
    writeFileSync(
      statePath,
      JSON.stringify({
        runnerId: 'persisted-id',
        runnerName: 'persisted-name',
        labels: ['persisted'],
        repositories: ['persisted-repo'],
        runnerToken: 'agyr_run_persisted',
        coordinatorUrl: 'http://127.0.0.1:8484',
        registeredAt: new Date().toISOString(),
      })
    );

  it('lets an explicit id and token outrank the state file', () => {
    return withTempDir('runner_state_override_', (dir) => {
      const statePath = path.join(dir, 'runner.json');
      writeState(statePath);
      const runner = new RemoteSwarmRunner({
        coordinatorUrl: 'http://127.0.0.1:8484',
        runnerId: 'cli-id',
        runnerName: 'cli-name',
        runnerToken: 'agyr_run_cli',
        runnerStatePath: statePath,
        logger: quietLogger,
      });

      assert.equal(runner.getRunnerId(), 'cli-id');
      assert.equal(runner.getRunnerToken(), 'agyr_run_cli');
    });
  });

  it('inherits the persisted identity when nothing was passed in', () => {
    return withTempDir('runner_state_inherit_', (dir) => {
      const statePath = path.join(dir, 'runner.json');
      writeState(statePath);
      const runner = new RemoteSwarmRunner({
        coordinatorUrl: 'http://127.0.0.1:8484',
        runnerName: 'untouched-name',
        runnerStatePath: statePath,
        logger: quietLogger,
      });

      assert.equal(runner.getRunnerId(), 'persisted-id');
      assert.equal(runner.getRunnerToken(), 'agyr_run_persisted');
    });
  });

  it('atomically replaces runner state, enforces 0600 permissions, and leaves no temp files', () => {
    return withTempDir('runner_state_atomic_', (dir) => {
      const statePath = path.join(dir, 'runner.json');
      const initialState: PersistedRunnerState = {
        runnerId: 'persisted-id',
        runnerName: 'persisted-name',
        labels: ['a'],
        repositories: [],
        runnerToken: 'agyr_run_initial',
        coordinatorUrl: 'http://127.0.0.1:8484',
        registeredAt: '2026-01-01T00:00:00.000Z',
      };
      writeFileSync(statePath, JSON.stringify(initialState), { mode: 0o644 });
      chmodSync(statePath, 0o644);

      const updatedState: PersistedRunnerState = {
        ...initialState,
        labels: ['a', 'b'],
        runnerToken: 'agyr_run_updated',
      };
      writeRunnerStateAtomic(statePath, updatedState);

      assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), updatedState);
      if (process.platform !== 'win32') {
        assert.equal(statSync(statePath).mode & 0o777, 0o600);
      }
      assert.deepEqual(readdirSync(dir), ['runner.json']);
    });
  });

  it('preserves the previous state file and cleans up the temp file if writing or renaming fails', () => {
    return withTempDir('runner_state_fail_', (dir) => {
      const statePath = path.join(dir, 'runner.json');
      const initialState: PersistedRunnerState = {
        runnerId: 'persisted-id',
        runnerName: 'persisted-name',
        labels: [],
        repositories: [],
        runnerToken: 'agyr_run_initial',
        coordinatorUrl: 'http://127.0.0.1:8484',
        registeredAt: '2026-01-01T00:00:00.000Z',
      };
      const nextState: PersistedRunnerState = {
        ...initialState,
        runnerToken: 'agyr_run_new',
      };
      writeFileSync(statePath, JSON.stringify(initialState), { mode: 0o600 });

      assert.throws(() => {
        writeRunnerStateAtomic(statePath, nextState, {
          mkdirSync,
          writeFileSync: (filePath, ...rest) => {
            writeFileSync(filePath, '{"partial":', ...(rest.slice(1) as [any]));
            throw new Error('ENOSPC: no space left on device');
          },
          chmodSync,
          renameSync,
          unlinkSync,
        });
      }, /ENOSPC/);
      assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), initialState);
      assert.deepEqual(readdirSync(dir), ['runner.json']);

      assert.throws(() => {
        writeRunnerStateAtomic(statePath, nextState, {
          mkdirSync,
          writeFileSync,
          chmodSync,
          renameSync: () => {
            throw new Error('EACCES: rename failed');
          },
          unlinkSync,
        });
      }, /EACCES/);
      assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), initialState);
      assert.deepEqual(readdirSync(dir), ['runner.json']);
    });
  });
});

interface RecordedRequest {
  path: string;
  body: any;
  bytes: number;
  rejected: boolean;
}

const closeStubServer = async (server: http.Server): Promise<void> => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
};

// A stand-in coordinator holding the real body cap, so the runner cannot cheat with an oversized report.
const startCoordinatorStub = async (options: {
  task: SwarmTask | null;
  pollStatus?: number;
  refuseExecutingClaim?: boolean;
}) => {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const bytes = Buffer.byteLength(raw, 'utf8');
      const url = req.url ?? '';
      const send = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (bytes > 64 * 1024) {
        requests.push({ path: url, body: null, bytes, rejected: true });
        send(413, { error: 'payload too large' });
        return;
      }

      const body = raw ? JSON.parse(raw) : {};
      requests.push({ path: url, body, bytes, rejected: false });

      if (url === '/api/runners/register') {
        const now = new Date().toISOString();
        send(200, {
          runner: {
            runnerId: 'runner-1',
            name: 'runner-1',
            labels: [],
            repositories: [],
            systemInfo: {},
            enabled: true,
            status: 'idle',
            registeredAt: now,
            lastSeenAt: now,
          },
          runnerToken: 'agyr_run_exchanged',
        });
        return;
      }
      if (url === '/api/tasks/poll') {
        if ((options.pollStatus ?? 200) !== 200) {
          send(options.pollStatus ?? 200, { error: 'Unauthorized runner token' });
          return;
        }
        send(200, { task: options.task });
        return;
      }
      if (url.endsWith('/status')) {
        if (options.refuseExecutingClaim && body.status === 'executing') {
          send(409, { error: 'Task is already terminal' });
          return;
        }
        send(200, { success: true });
        return;
      }
      if (url === '/api/runners/heartbeat') {
        send(200, { success: true });
        return;
      }
      send(404, { error: 'not found' });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}`, requests };
};

describe('Runner: coordinator request contract', () => {
  it('fits an oversized terminal report into the coordinator body limit', async () => {
    return withTempDir('runner_contract_report_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const stub = await startCoordinatorStub({ task });

      try {
        const executor = {
          execute: async () => ({
            success: true,
            branchName: 'agy/abc123-work',
            output: `HEAD_MARKER\n${'y'.repeat(200 * 1024)}\nTAIL_MARKER`,
            durationMs: 25,
            numTurns: 2,
            totalTokens: 500,
            thinkingTokens: 50,
          }),
        } as unknown as TaskExecutor;

        const runner = new RemoteSwarmRunner({
          coordinatorUrl: stub.baseUrl,
          runnerToken: 'agyr_run_test',
          runnerStatePath: path.join(dir, 'runner.json'),
          executor,
          execFileFn: async () => ({ stdout: '', stderr: '' }),
          logger: quietLogger,
        });

        const claimed = await runner.pollOnce();
        assert.equal(claimed?.id, task.id);

        assert.deepEqual(
          stub.requests.filter((request) => request.rejected),
          [],
          'the runner sent a body the coordinator refuses'
        );

        const reported = stub.requests.find(
          (request) =>
            request.path.endsWith(`/${encodeURIComponent(task.id)}/status`) &&
            request.body?.status === 'completed'
        );
        assert.ok(reported, 'no accepted terminal status report reached the coordinator');
        assert.ok(reported.bytes <= 64 * 1024);
        assert.equal(reported.body.numTurns, 2);
        assert.equal(String(reported.body.output).includes('TAIL_MARKER'), true);
        assert.equal(String(reported.body.output).includes('HEAD_MARKER'), true);
      } finally {
        await closeStubServer(stub.server);

        db.close();
      }
    });
  });

  it('does not execute a task whose executing claim the coordinator refused', async () => {
    return withTempDir('runner_claim_refused_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const stub = await startCoordinatorStub({ task, refuseExecutingClaim: true });
      let executeCalls = 0;

      try {
        const runner = new RemoteSwarmRunner({
          coordinatorUrl: stub.baseUrl,
          runnerToken: 'agyr_run_test',
          runnerStatePath: path.join(dir, 'runner.json'),
          executor: {
            execute: async () => {
              executeCalls += 1;
              return { success: true, output: '', durationMs: 1 };
            },
          } as unknown as TaskExecutor,
          execFileFn: async () => ({ stdout: '', stderr: '' }),
          logger: quietLogger,
        });

        const claimed = await runner.pollOnce();
        assert.equal(claimed?.id, task.id);
        assert.equal(executeCalls, 0, 'a refused claim must never run the task');
        assert.equal(
          stub.requests.some((request) => request.body?.status === 'failed'),
          false,
          'a refused claim must not report a failure for a task we no longer own'
        );
      } finally {
        await closeStubServer(stub.server);

        db.close();
      }
    });
  });

  it('does not revive a stopped runner loop after a stop/start restart', async () => {
    return withTempDir('runner_restart_loop_', async (dir) => {
      const runner = new RemoteSwarmRunner({
        coordinatorUrl: 'http://127.0.0.1:9',
        runnerToken: 'agyr_run_test',
        runnerStatePath: path.join(dir, 'runner.json'),
        idlePollIntervalMs: 50,
        agyUpdateIntervalHours: 0,
        execFileFn: async () => ({ stdout: '', stderr: '' }),
        logger: quietLogger,
      });

      let calls = 0;
      const firstEntered = createBarrier();
      const secondEntered = createBarrier();
      const firstGate = createBarrier();
      runner.pollOnce = async () => {
        calls += 1;
        if (calls === 1) {
          firstEntered.resolve();
          await firstGate.promise;
          return null;
        }
        if (calls === 2) {
          secondEntered.resolve();
          await new Promise((resolve) => setTimeout(resolve, 300));
          return null;
        }
        return null;
      };

      const firstRun = runner.start();
      await firstEntered.promise;
      runner.stop();
      const secondRun = runner.start();
      await secondEntered.promise;
      firstGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 160));
      const callsAfterRelease = calls;

      runner.stop();
      await Promise.all([firstRun, secondRun]);
      assert.equal(
        callsAfterRelease,
        2,
        `the stopped loop kept polling after restart (calls=${callsAfterRelease})`
      );
    });
  });

  it('backs off after a rejected credential instead of polling on in a tight loop', async () => {
    return withTempDir('runner_contract_401_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const stub = await startCoordinatorStub({ task, pollStatus: 401 });

      try {
        const runner = new RemoteSwarmRunner({
          coordinatorUrl: stub.baseUrl,
          runnerToken: 'agyr_run_revoked',
          runnerStatePath: path.join(dir, 'runner.json'),
          executor: {
            execute: async () => {
              throw new Error('a task must never be claimed with a rejected credential');
            },
          } as unknown as TaskExecutor,
          execFileFn: async () => ({ stdout: '', stderr: '' }),
          logger: quietLogger,
        });

        await assert.rejects(async () => {
          await runner.pollOnce();
        });
        const pollsAfterRejection = stub.requests.filter(
          (request) => request.path === '/api/tasks/poll'
        ).length;
        assert.equal(pollsAfterRejection, 1);

        assert.equal(await runner.pollOnce(), null);
        assert.equal(
          stub.requests.filter((request) => request.path === '/api/tasks/poll').length,
          1,
          'the backoff window must not send another poll'
        );
      } finally {
        await closeStubServer(stub.server);

        db.close();
      }
    });
  });
});

describe('Runner CLI: argument and environment precedence', () => {
  it('settles a scheme-less coordinator URL at boot instead of failing every poll', () => {
    const opts = parseRunnerCliArgs(['--url', 'coordinator.internal:8484'], {});
    assert.equal(opts.coordinatorUrl, 'http://coordinator.internal:8484');

    const httpsOpts = parseRunnerCliArgs(['--url=https://coordinator.internal:8484/'], {});
    assert.equal(httpsOpts.coordinatorUrl, 'https://coordinator.internal:8484');
  });

  it('refuses a coordinator URL that cannot be parsed', () => {
    assert.throws(
      () => parseRunnerCliArgs(['--url', 'not a valid url'], {}),
      /Coordinator URL is not a valid URL/
    );
  });

  it('shares the runner policy normaliser, so a padded or upper-case policy is honoured', () => {
    assert.equal(parseRunnerCliArgs([], { PR_POLICY: '  DOCS_ONLY ' }).prPolicy, 'docs_only');
    assert.equal(parseRunnerCliArgs(['--pr-policy=issue_only'], {}).prPolicy, undefined);
  });

  it('lets --agy-bin outrank AGY_BIN_PATH for a spawned runner', () => {
    assert.equal(
      parseRunnerCliArgs([], { AGY_BIN_PATH: '/usr/bin/agy' }).agyBinPath,
      '/usr/bin/agy'
    );
    assert.equal(
      parseRunnerCliArgs(['--agy-bin', '/flag/agy'], { AGY_BIN_PATH: '/usr/bin/agy' }).agyBinPath,
      '/flag/agy'
    );
  });

  it('keeps the long-poll defaults when compose exports empty interval variables', () => {
    const opts = parseRunnerCliArgs([], {
      RUNNER_POLL_TIMEOUT_MS: '',
      RUNNER_IDLE_INTERVAL_MS: ' ',
    });
    assert.equal(opts.pollTimeoutMs, 25000);
    assert.equal(opts.idlePollIntervalMs, 2000);

    const explicit = parseRunnerCliArgs([], { RUNNER_IDLE_INTERVAL_MS: '0' });
    assert.equal(explicit.idlePollIntervalMs, 0);
  });
});

describe('Runner: idle-only agy update', () => {
  it('defers the scheduled update while a task is executing', async () => {
    return withTempDir('runner_agy_idle_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const stub = await startCoordinatorStub({ task });

      const executeEntered = createBarrier();
      const taskGate = createBarrier();
      const updates: string[] = [];

      const runner = new RemoteSwarmRunner({
        coordinatorUrl: stub.baseUrl,
        runnerToken: 'agyr_run_test',
        runnerStatePath: path.join(dir, 'runner.json'),
        executor: {
          execute: async () => {
            executeEntered.resolve();
            await taskGate.promise;
            return { success: true, output: '', durationMs: 1 };
          },
        } as unknown as TaskExecutor,
        execFileFn: async () => ({ stdout: '', stderr: '' }),
        agyUpdater: {
          getVersion: async () => null,
          getCachedVersion: () => null,
          invalidate: () => {},
          update: async () => {
            updates.push('update');
            return { before: null, after: null, updated: false };
          },
        },
        logger: quietLogger,
      });

      try {
        const polling = runner.pollOnce();
        await executeEntered.promise;

        assert.equal(await runner.runScheduledAgyUpdate(), false);
        assert.deepEqual(updates, [], 'a running task owns the binary');

        taskGate.resolve();
        await polling;

        assert.equal(await runner.runScheduledAgyUpdate(), true);
        assert.deepEqual(updates, ['update']);
      } finally {
        taskGate.resolve();

        await closeStubServer(stub.server);

        db.close();
      }
    });
  });
});

describe('Runner: agy update gate', () => {
  it('claims nothing while the update is replacing the binary', async () => {
    return withTempDir('runner_agy_update_gate_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const stub = await startCoordinatorStub({ task });

      let releaseUpdate = (): void => {};
      const updateGate = new Promise<void>((resolve) => {
        releaseUpdate = resolve;
      });

      const runner = new RemoteSwarmRunner({
        coordinatorUrl: stub.baseUrl,
        runnerToken: 'agyr_run_test',
        runnerStatePath: path.join(dir, 'runner.json'),
        executor: {
          execute: async () => ({ success: true, output: '', durationMs: 1 }),
        } as unknown as TaskExecutor,
        execFileFn: async () => ({ stdout: '', stderr: '' }),
        agyUpdater: {
          getVersion: async () => null,
          getCachedVersion: () => null,
          invalidate: () => {},
          update: async () => {
            await updateGate;
            return { before: null, after: null, updated: false };
          },
        },
        logger: quietLogger,
      });

      try {
        const updating = runner.runScheduledAgyUpdate();
        await new Promise((resolve) => setTimeout(resolve, 20));

        assert.equal(await runner.pollOnce(), null);
        assert.deepEqual(
          stub.requests.filter((request) => request.body?.status === 'executing'),
          []
        );

        releaseUpdate();
        assert.equal(await updating, true);
      } finally {
        releaseUpdate();

        await closeStubServer(stub.server);

        db.close();
      }
    });
  });
});

describe('Runner: PR body selection', () => {
  it('uses the agent summary instead of the meta-prompt for routine PRs', () => {
    const body = buildPullRequestBody(
      { tier: 'routine', prompt: 'Step 1: list issues\nStep 2: branch' },
      'Prevent capOutput surrogate split (#20)',
      'Fixed capOutput to use tailWindow. Closes #20.'
    );
    assert.equal(body, 'Fixed capOutput to use tailWindow. Closes #20.');
  });

  it('falls back to the resolved title when a routine produces no captured output', () => {
    const body = buildPullRequestBody(
      { tier: 'routine', prompt: 'Step 1: list issues' },
      'Prevent capOutput surrogate split (#20)',
      '   \n  '
    );
    assert.equal(body, 'Prevent capOutput surrogate split (#20)');
  });

  it('keeps the original task prompt for non-routine PRs', () => {
    const body = buildPullRequestBody(
      { tier: 'immediate', prompt: 'Fix the header wrapping in SwarmRunnersStrip' },
      'Fix header wrapping',
      'Done.'
    );
    assert.equal(body, 'Fix the header wrapping in SwarmRunnersStrip');
  });
});

describe('Runner: automatic GitHub commit identity & no-co-authoring directive', () => {
  it('resolves git author identity from the leased GitHub token, caches it, and forbids Co-authored-by trailers', async () => {
    return withTempDir('runner_gh_identity_', async (dir) => {
      const db = new AppDatabase(path.join(dir, 'test.db'));
      const prevAuthorName = process.env.GIT_AUTHOR_NAME;
      const prevAuthorEmail = process.env.GIT_AUTHOR_EMAIL;
      const prevCommitterName = process.env.GIT_COMMITTER_NAME;
      const prevCommitterEmail = process.env.GIT_COMMITTER_EMAIL;
      delete process.env.GIT_AUTHOR_NAME;
      delete process.env.GIT_AUTHOR_EMAIL;
      delete process.env.GIT_COMMITTER_NAME;
      delete process.env.GIT_COMMITTER_EMAIL;

      try {
        const queue = new TaskQueue(db);
        let resolveCalls = 0;
        const capturedAgyEnvs: Array<Record<string, string | undefined>> = [];
        const capturedPrompts: string[] = [];

        const executor = new TaskExecutor({
          dirExistsFn: () => true,
          resolveGithubIdentityFn: async () => {
            resolveCalls += 1;
            return { name: 'OtterBoops', email: '12345+OtterBoops@users.noreply.github.com' };
          },
          execFileFn: createBranchTrackingExec(async (file, args, opts) => {
            if (file === 'agy') {
              capturedAgyEnvs.push({ ...(opts?.env as Record<string, string | undefined>) });
              const pIdx = args.indexOf('-p');
              if (pIdx >= 0) capturedPrompts.push(String(args[pIdx + 1] ?? ''));
              return { stdout: 'Done.', stderr: '' };
            }
            if (file === 'git' && args[0] === 'status') return { stdout: '', stderr: '' };
            if (file === 'git' && args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
            return { stdout: '', stderr: '' };
          }),
        });

        const task1 = queue.enqueue({
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Fix a bug',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          pushBranch: false,
          autoCreatePr: false,
        });
        const task2 = queue.enqueue({
          repositoryName: 'agylity',
          repositoryPath: dir,
          prompt: 'Fix another bug',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          pushBranch: false,
          autoCreatePr: false,
        });

        await executor.execute(task1, { githubToken: 'ghp_test_token_123' });
        await executor.execute(task2, { githubToken: 'ghp_test_token_123' });

        assert.equal(resolveCalls, 1, 'GitHub identity lookup should be cached per token');
        assert.equal(capturedAgyEnvs[0]?.GIT_AUTHOR_NAME, 'OtterBoops');
        assert.equal(
          capturedAgyEnvs[0]?.GIT_AUTHOR_EMAIL,
          '12345+OtterBoops@users.noreply.github.com'
        );
        assert.equal(capturedAgyEnvs[0]?.GIT_COMMITTER_NAME, 'OtterBoops');
        assert.equal(
          capturedAgyEnvs[0]?.GIT_COMMITTER_EMAIL,
          '12345+OtterBoops@users.noreply.github.com'
        );
        assert.match(capturedPrompts[0] ?? '', /Do NOT add Co-authored-by trailers/);
      } finally {
        if (prevAuthorName !== undefined) process.env.GIT_AUTHOR_NAME = prevAuthorName;

        if (prevAuthorEmail !== undefined) process.env.GIT_AUTHOR_EMAIL = prevAuthorEmail;

        if (prevCommitterName !== undefined) process.env.GIT_COMMITTER_NAME = prevCommitterName;

        if (prevCommitterEmail !== undefined) process.env.GIT_COMMITTER_EMAIL = prevCommitterEmail;

        db.close();
      }
    });
  });
});

describe('Runner: branch attribution guard', () => {
  it('detects co-author trailers however the agent spells them', () => {
    assert.equal(hasCoAuthorTrailer('feat: x\n\nCo-authored-by: A <a@b.c>'), true);
    assert.equal(hasCoAuthorTrailer('feat: x\n\nco-authored-by:A <a@b.c>'), true);
    assert.equal(hasCoAuthorTrailer('feat: x\r\n  Co-Authored-By: A <a@b.c>'), true);
    assert.equal(hasCoAuthorTrailer('feat: x\n\nCo-authored-by is prose here'), false);
    assert.equal(hasCoAuthorTrailer('feat: x\n\nSigned-off-by: A <a@b.c>'), false);
  });

  it('strips the trailer and the blank tail it leaves behind', () => {
    const stripped = stripCoAuthorTrailers('feat: x\n\nBody line.\n\nCo-authored-by: A <a@b.c>\n');
    assert.equal(stripped, 'feat: x\n\nBody line.\n');
  });

  it('treats any address the lease does not own as unowned, not only a noreply one', () => {
    const owned = '12345+OtterBoops@users.noreply.github.com';
    assert.equal(isUnownedIdentity('user@users.noreply.github.com', owned), true);
    assert.equal(isUnownedIdentity('999+stranger@users.noreply.github.com', owned), true);
    assert.equal(isUnownedIdentity('ilya@example.com', owned), true);
    assert.equal(isUnownedIdentity('12345+OtterBoops@users.noreply.github.com', owned), false);
    assert.equal(isUnownedIdentity('12345+OTTERBOOPS@users.noreply.github.com', owned), false);
    assert.equal(isUnownedIdentity('user@users.noreply.github.com', undefined), true);
  });

  it('parses a git log dump into oldest-first commits with the message intact', () => {
    const record = (fields: string[]): string => `${fields.join('\u0000')}\u0000`;
    const stdout =
      record([
        'sha1',
        'tree1',
        'p0',
        'Ada',
        'ada@example.com',
        '2026-01-01T00:00:00+02:00',
        'Ada',
        'ada@example.com',
        '2026-01-01T00:00:00+02:00',
        'feat: one',
      ]) +
      record([
        'sha2',
        'tree2',
        'sha1 p9',
        'Grace',
        'grace@example.com',
        '2026-01-02T00:00:00+02:00',
        'Grace',
        'grace@example.com',
        '2026-01-02T00:00:00+02:00',
        'feat: two\n\nBody\n\nCo-authored-by: A <a@b.c>\n',
      ]);

    const commits = parseBranchCommitLog(stdout);
    assert.equal(commits.length, 2);
    assert.deepEqual(commits[0], {
      sha: 'sha1',
      tree: 'tree1',
      parents: ['p0'],
      authorName: 'Ada',
      authorEmail: 'ada@example.com',
      authorDate: '2026-01-01T00:00:00+02:00',
      committerName: 'Ada',
      committerEmail: 'ada@example.com',
      committerDate: '2026-01-01T00:00:00+02:00',
      message: 'feat: one',
    });
    assert.deepEqual(commits[1]?.parents, ['sha1', 'p9']);
    assert.match(commits[1]?.message ?? '', /Co-authored-by: A <a@b\.c>/);
    assert.deepEqual(parseBranchCommitLog(''), []);
  });

  it('keeps a commit message that contains the old record and field separators in one record', () => {
    const record = (fields: string[]): string => `${fields.join('\u0000')}\u0000`;
    const forged =
      'feat: legit\n\u001e' +
      ['deadbeef', 'treeX', '', 'Eve', 'e@x.y', 'T', 'Eve', 'e@x.y', 'T', 'forged tip'].join(
        '\u001f'
      );
    const stdout = record([
      'sha1',
      'tree1',
      '',
      'Ada',
      'ada@example.com',
      '2026-01-01T00:00:00+02:00',
      'Ada',
      'ada@example.com',
      '2026-01-01T00:00:00+02:00',
      forged,
    ]);

    const commits = parseBranchCommitLog(stdout);
    assert.equal(commits.length, 1, 'a message must never split into a second record');
    assert.equal(commits[0]?.sha, 'sha1');
    assert.match(commits[0]?.message ?? '', /forged tip/);
  });

  it('strips trailers and rewrites a placeholder identity before the branch reaches the remote', async () => {
    return withTempDir('runner_attribution_', async (dir) => {
      const work = path.join(dir, 'work');
      const remote = path.join(dir, 'remote.git');
      const saved = {
        name: process.env.GIT_AUTHOR_NAME,
        email: process.env.GIT_AUTHOR_EMAIL,
        committerName: process.env.GIT_COMMITTER_NAME,
        committerEmail: process.env.GIT_COMMITTER_EMAIL,
      };
      delete process.env.GIT_AUTHOR_NAME;
      delete process.env.GIT_AUTHOR_EMAIL;
      delete process.env.GIT_COMMITTER_NAME;
      delete process.env.GIT_COMMITTER_EMAIL;

      const git = async (
        cwd: string,
        args: string[],
        env?: Record<string, string>
      ): Promise<string> =>
        (
          await defaultExecFileAsync('git', args, {
            cwd,
            timeout: 30000,
            env: { ...process.env, ...env },
          })
        ).stdout;

      const lease = { name: 'OtterBoops', email: '12345+OtterBoops@users.noreply.github.com' };
      const leased = {
        GIT_AUTHOR_NAME: lease.name,
        GIT_AUTHOR_EMAIL: lease.email,
        GIT_COMMITTER_NAME: lease.name,
        GIT_COMMITTER_EMAIL: lease.email,
      };
      let cleanSha = '';
      let baseSha = '';

      try {
        const db = new AppDatabase(path.join(dir, 'test.db'));
        try {
          await git(dir, ['init', '-q', '-b', 'main', work]);
          await git(dir, ['init', '-q', '--bare', remote]);
          await git(work, ['remote', 'add', 'origin', remote.split(path.sep).join('/')]);
          writeFileSync(path.join(work, 'README.md'), 'base\n');
          await git(work, ['add', '-A']);
          await git(work, ['commit', '-q', '-m', 'chore: base'], {
            GIT_AUTHOR_NAME: 'Human',
            GIT_AUTHOR_EMAIL: 'human@example.com',
            GIT_COMMITTER_NAME: 'Human',
            GIT_COMMITTER_EMAIL: 'human@example.com',
          });
          baseSha = (await git(work, ['rev-parse', 'HEAD'])).trim();

          const executor = new TaskExecutor({
            agyBinPath: 'agy',
            dirExistsFn: () => true,
            prPolicy: 'all',
            resolveGithubIdentityFn: async () => lease,
            execFileFn: async (file, args, opts) => {
              if (file === 'agy') {
                writeFileSync(path.join(work, 'a.txt'), 'a\n');
                await git(work, ['add', '-A']);
                await git(work, ['commit', '-q', '-m', 'feat: add a'], leased);
                cleanSha = (await git(work, ['rev-parse', 'HEAD'])).trim();

                writeFileSync(path.join(work, 'b.txt'), 'b\n');
                await git(work, ['add', '-A']);
                await git(
                  work,
                  [
                    'commit',
                    '-q',
                    '-m',
                    'feat: add b\n\nCo-authored-by: Stranger <999+stranger@users.noreply.github.com>',
                  ],
                  {
                    GIT_AUTHOR_NAME: 'User',
                    GIT_AUTHOR_EMAIL: 'user@users.noreply.github.com',
                    GIT_COMMITTER_NAME: 'User',
                    GIT_COMMITTER_EMAIL: 'user@users.noreply.github.com',
                  }
                );
                return { stdout: 'Done.', stderr: '' };
              }
              if (file === 'gh') throw new Error('no pull request may be opened for this task');
              return defaultExecFileAsync(file, args, opts);
            },
          });

          const task = new TaskQueue(db).enqueue({
            repositoryName: 'agylity',
            repositoryPath: work,
            prompt: 'Add a and b',
            cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
            prPolicy: 'all',
            pushBranch: true,
            autoCreatePr: false,
          });

          const result = await executor.execute(task, { githubToken: 'ghp_test_token_123' });
          assert.equal(result.success, true, result.error ?? 'the run must succeed');
          assert.ok(result.branchName, 'the pushed branch must be reported');

          const pushed = await git(remote, [
            'log',
            '--reverse',
            `-z`,
            `--format=%H%x00%T%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B`,
            result.branchName,
            `^${baseSha}`,
          ]);
          const commits = parseBranchCommitLog(pushed);

          assert.equal(commits.length, 2);
          assert.equal(commits[0]?.sha, cleanSha, 'a clean commit keeps its own id');
          assert.equal(commits[0]?.authorEmail, lease.email);

          const offending = commits[1];
          assert.equal(offending?.authorEmail, lease.email);
          assert.equal(offending?.authorName, lease.name);
          assert.equal(offending?.committerEmail, lease.email);
          assert.equal(offending?.committerName, lease.name);
          assert.doesNotMatch(offending?.message ?? '', /co-authored-by/i);
          assert.match(offending?.message ?? '', /^feat: add b/);
          assert.equal(pushed.includes('user@users.noreply.github.com'), false);
          assert.equal(pushed.includes('stranger@users.noreply.github.com'), false);

          assert.equal(await git(remote, ['show', `${result.branchName}:a.txt`]), 'a\n');
          assert.equal(await git(remote, ['show', `${result.branchName}:b.txt`]), 'b\n');
        } finally {
          db.close();
        }
      } finally {
        if (saved.name !== undefined) process.env.GIT_AUTHOR_NAME = saved.name;

        if (saved.email !== undefined) process.env.GIT_AUTHOR_EMAIL = saved.email;

        if (saved.committerName !== undefined) process.env.GIT_COMMITTER_NAME = saved.committerName;

        if (saved.committerEmail !== undefined)
          process.env.GIT_COMMITTER_EMAIL = saved.committerEmail;
      }
    });
  });
});

describe('Runner: audited bug regressions', () => {
  const git = async (cwd: string, args: string[], env?: Record<string, string>): Promise<string> =>
    (
      await defaultExecFileAsync('git', args, {
        cwd,
        timeout: 30000,
        env: { ...process.env, ...env },
      })
    ).stdout;

  const baseCommitEnv = {
    GIT_AUTHOR_NAME: 'Human',
    GIT_AUTHOR_EMAIL: 'human@example.com',
    GIT_COMMITTER_NAME: 'Human',
    GIT_COMMITTER_EMAIL: 'human@example.com',
  };

  it('Bug 1: skips the commit cleanly when the agent already committed its own work', async () => {
    return withTempDir('runner_bug1_clean_tree_', async (dir) => {
      const work = path.join(dir, 'work');
      const db = new AppDatabase(path.join(dir, 'test.db'));

      try {
        await git(dir, ['init', '-q', '-b', 'main', work]);
        writeFileSync(path.join(work, 'README.md'), 'base\n');
        await git(work, ['add', '-A']);
        await git(work, ['commit', '-q', '-m', 'chore: base'], baseCommitEnv);

        const { spawnFn } = recordSpawn((call) => {
          writeFileSync(path.join(work, 'feature.ts'), 'export const x = 1;\n');
          void git(work, ['add', '-A'])
            .then(() => git(work, ['commit', '-q', '-m', 'feat: add feature'], baseCommitEnv))
            .then(() => finishChild(call.child, 0, 'Committed.\n'));
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: async (file, args, opts) => defaultExecFileAsync(file, args, opts),
        });

        const task = new TaskQueue(db).enqueue({
          repositoryName: 'agylity',
          repositoryPath: work,
          prompt: 'Add feature',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          prPolicy: 'all',
          pushBranch: false,
          autoCreatePr: false,
        });

        const result = await executor.execute(task);
        assert.equal(result.success, true, result.error ?? 'must not fail with nothing to commit');
        assert.equal(result.noChanges, undefined);
        const committed = (await git(work, ['ls-tree', '-r', '--name-only', 'HEAD']))
          .split('\n')
          .filter(Boolean);
        assert.ok(committed.includes('feature.ts'));
        const count = (await git(work, ['rev-list', '--count', 'HEAD'])).trim();
        assert.equal(count, '2', 'an already-committed tree must not earn a second empty commit');
      } finally {
        db.close();
      }
    });
  });

  it('Bug 2: stages remaining untracked files in a batch when one vanished before commit', async () => {
    return withTempDir('runner_bug2_vanished_', async (dir) => {
      const work = path.join(dir, 'work');
      const db = new AppDatabase(path.join(dir, 'test.db'));

      try {
        await git(dir, ['init', '-q', '-b', 'main', work]);
        writeFileSync(path.join(work, 'README.md'), 'base\n');
        await git(work, ['add', '-A']);
        await git(work, ['commit', '-q', '-m', 'chore: base'], baseCommitEnv);

        const { spawnFn } = recordSpawn((call) => {
          writeFileSync(path.join(work, 'keep.ts'), 'export const keep = true;\n');
          writeFileSync(path.join(work, 'temp.tmp'), 'ephemeral\n');
          finishChild(call.child, 0, 'Done.\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          // The file disappears after listUntracked captured it and before the batch `git add --`.
          execFileFn: async (file, args, opts) => {
            const out = await defaultExecFileAsync(file, args, opts);
            const gitArgs = stripRunnerGitConfig(args);
            if (file === 'git' && gitArgs[0] === 'status' && gitArgs.includes('-z')) {
              rmSync(path.join(work, 'temp.tmp'), { force: true });
            }
            return out;
          },
        });

        const task = new TaskQueue(db).enqueue({
          repositoryName: 'agylity',
          repositoryPath: work,
          prompt: 'Add keep.ts',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          prPolicy: 'all',
          pushBranch: false,
          autoCreatePr: false,
        });

        const result = await executor.execute(task);
        assert.equal(result.success, true, result.error ?? 'must succeed');
        const committed = (await git(work, ['ls-tree', '-r', '--name-only', 'HEAD']))
          .split('\n')
          .filter(Boolean);
        assert.ok(
          committed.includes('keep.ts'),
          'keep.ts must not be dropped when temp.tmp vanished'
        );
        assert.equal(committed.includes('temp.tmp'), false);
      } finally {
        db.close();
      }
    });
  });

  it('Bug 3: stages a file inside a directory the agent created', async () => {
    return withTempDir('runner_bug3_uall_', async (dir) => {
      const work = path.join(dir, 'work');
      const db = new AppDatabase(path.join(dir, 'test.db'));

      try {
        await git(dir, ['init', '-q', '-b', 'main', work]);
        writeFileSync(path.join(work, 'README.md'), 'base\n');
        await git(work, ['add', '-A']);
        await git(work, ['commit', '-q', '-m', 'chore: base'], baseCommitEnv);

        const { spawnFn } = recordSpawn((call) => {
          mkdirSync(path.join(work, 'newdir'), { recursive: true });
          writeFileSync(path.join(work, 'newdir', 'agent.ts'), 'export const a = 1;\n');
          finishChild(call.child, 0, 'Done.\n');
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: async (file, args, opts) => defaultExecFileAsync(file, args, opts),
        });

        const task = new TaskQueue(db).enqueue({
          repositoryName: 'agylity',
          repositoryPath: work,
          prompt: 'Create newdir/agent.ts',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          prPolicy: 'all',
          pushBranch: false,
          autoCreatePr: false,
        });

        const result = await executor.execute(task);
        assert.equal(result.success, true, result.error ?? 'must succeed');
        const committed = (await git(work, ['ls-tree', '-r', '--name-only', 'HEAD']))
          .split('\n')
          .filter(Boolean);
        assert.ok(committed.includes('newdir/agent.ts'));
      } finally {
        db.close();
      }
    });
  });

  it('Bug 3b: listUntracked skips the source path of a rename entry in -z output', async () => {
    return withTempDir('runner_bug3_rename_', async (dir) => {
      const { task, db } = enqueueTask(dir, { pushBranch: false, autoCreatePr: false });
      const addedBatches: string[][] = [];

      try {
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn: recordSpawn((call) => finishChild(call.child, 0, 'Done.\n')).spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createBranchTrackingExec(async (file, args) => {
            if (file !== 'git') return { stdout: '', stderr: '' };
            if (args[0] === 'status' && args.includes('-z')) {
              assert.equal(args.includes('-uall'), true, 'listUntracked must pass -uall');
              // Rename source literally starts with `?? ` to catch naive filtering.
              return {
                stdout: 'R  new.ts\u0000?? old-source.ts\u0000?? real.ts\u0000',
                stderr: '',
              };
            }
            if (args[0] === 'status') return { stdout: '?? real.ts\n', stderr: '' };
            if (args[0] === '--literal-pathspecs' && args[1] === 'add') {
              addedBatches.push([...args.slice(3)]);
              return { stdout: '', stderr: '' };
            }
            if (args[0] === 'diff' && args[1] === '--cached' && args[2] === '--quiet') {
              throw Object.assign(new Error('staged'), { code: 1 });
            }
            return { stdout: '', stderr: '' };
          }),
        });

        const result = await executor.execute(task);
        assert.equal(result.success, true, result.error ?? 'must succeed');
        assert.deepEqual(addedBatches, [['real.ts']]);
      } finally {
        db.close();
      }
    });
  });

  it('Bug 4: stripUntrustedAttribution uses --topo-order and resets to rewritten HEAD on skewed-timestamp merges', async () => {
    return withTempDir('runner_bug4_topo_', async (dir) => {
      const work = path.join(dir, 'work');
      const remote = path.join(dir, 'remote.git');
      const db = new AppDatabase(path.join(dir, 'test.db'));

      try {
        await git(dir, ['init', '-q', '-b', 'main', work]);
        await git(dir, ['init', '-q', '--bare', remote]);
        await git(work, ['remote', 'add', 'origin', remote.split(path.sep).join('/')]);
        writeFileSync(path.join(work, 'README.md'), 'base\n');
        await git(work, ['add', '-A']);
        await git(work, ['commit', '-q', '-m', 'chore: base'], {
          ...baseCommitEnv,
          GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
          GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
        });
        const baseSha = (await git(work, ['rev-parse', 'HEAD'])).trim();

        const lease = { name: 'OtterBoops', email: '12345+OtterBoops@users.noreply.github.com' };
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          prPolicy: 'all',
          resolveGithubIdentityFn: async () => lease,
          execFileFn: async (file, args, opts) => {
            if (file === 'agy') {
              // Without --topo-order, `git log --reverse` can place the merge before its parent.
              await git(work, ['checkout', '-q', '-b', 'side']);
              writeFileSync(path.join(work, 'side.txt'), 'side\n');
              await git(work, ['add', '-A']);
              await git(
                work,
                ['commit', '-q', '-m', 'feat: side\n\nCo-authored-by: Bot <bot@example.com>'],
                {
                  GIT_AUTHOR_NAME: 'Stranger',
                  GIT_AUTHOR_EMAIL: 'stranger@example.com',
                  GIT_COMMITTER_NAME: 'Stranger',
                  GIT_COMMITTER_EMAIL: 'stranger@example.com',
                  GIT_AUTHOR_DATE: '2027-06-01T00:00:00Z',
                  GIT_COMMITTER_DATE: '2027-06-01T00:00:00Z',
                }
              );
              await git(work, ['checkout', '-q', '-']);
              writeFileSync(path.join(work, 'mainline.txt'), 'mainline\n');
              await git(work, ['add', '-A']);
              await git(work, ['commit', '-q', '-m', 'feat: mainline'], {
                GIT_AUTHOR_NAME: lease.name,
                GIT_AUTHOR_EMAIL: lease.email,
                GIT_COMMITTER_NAME: lease.name,
                GIT_COMMITTER_EMAIL: lease.email,
                GIT_AUTHOR_DATE: '2026-02-01T00:00:00Z',
                GIT_COMMITTER_DATE: '2026-02-01T00:00:00Z',
              });
              await git(work, ['merge', '-q', '--no-ff', 'side', '-m', 'merge: side'], {
                GIT_AUTHOR_NAME: lease.name,
                GIT_AUTHOR_EMAIL: lease.email,
                GIT_COMMITTER_NAME: lease.name,
                GIT_COMMITTER_EMAIL: lease.email,
                GIT_AUTHOR_DATE: '2026-03-01T00:00:00Z',
                GIT_COMMITTER_DATE: '2026-03-01T00:00:00Z',
              });
              return { stdout: 'Done.', stderr: '' };
            }
            if (file === 'gh') throw new Error('no PR');
            return defaultExecFileAsync(file, args, opts);
          },
        });

        const task = new TaskQueue(db).enqueue({
          repositoryName: 'agylity',
          repositoryPath: work,
          prompt: 'Merge side',
          cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
          prPolicy: 'all',
          pushBranch: true,
          autoCreatePr: false,
        });

        const result = await executor.execute(task, { githubToken: 'ghp_test_token_123' });
        assert.equal(result.success, true, result.error ?? 'must succeed');
        assert.ok(result.branchName);

        assert.equal(await git(remote, ['show', `${result.branchName}:side.txt`]), 'side\n');
        assert.equal(
          await git(remote, ['show', `${result.branchName}:mainline.txt`]),
          'mainline\n'
        );
        const tipSubject = (
          await git(remote, ['log', '-1', '--format=%s', result.branchName])
        ).trim();
        assert.equal(tipSubject, 'merge: side');

        const pushedLog = await git(remote, [
          'log',
          '-z',
          '--topo-order',
          '--reverse',
          `--format=%H%x00%T%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B`,
          result.branchName,
          `^${baseSha}`,
        ]);
        const commits = parseBranchCommitLog(pushedLog);
        for (const c of commits) {
          assert.equal(c.authorEmail, lease.email);
          assert.equal(c.committerEmail, lease.email);
          assert.doesNotMatch(c.message, /co-authored-by/i);
        }
      } finally {
        db.close();
      }
    });
  });

  it('Bug 5: ambient GIT_COMMITTER_EMAIL does not override leaseIdentity and skips token lookup when lease provides both', async () => {
    return withTempDir('runner_bug5_committer_', async (dir) => {
      const { task, db } = enqueueTask(dir, { pushBranch: false, autoCreatePr: false });
      const prevCommitterName = process.env.GIT_COMMITTER_NAME;
      const prevCommitterEmail = process.env.GIT_COMMITTER_EMAIL;
      process.env.GIT_COMMITTER_NAME = 'Ambient Host';
      process.env.GIT_COMMITTER_EMAIL = 'ambient@host.local';

      try {
        let resolveCalls = 0;
        const capturedEnvs: Array<Record<string, string | undefined>> = [];

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          resolveGithubIdentityFn: async () => {
            resolveCalls += 1;
            return { name: 'TokenUser', email: 'token@users.noreply.github.com' };
          },
          execFileFn: createBranchTrackingExec(async (file, args, opts) => {
            if (file === 'agy') {
              capturedEnvs.push({ ...(opts?.env as Record<string, string | undefined>) });
              return { stdout: 'Done.', stderr: '' };
            }
            if (file === 'git' && args[0] === 'status') return { stdout: '', stderr: '' };
            if (file === 'git' && args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
            return { stdout: '', stderr: '' };
          }),
        });

        await executor.execute(task, {
          githubToken: 'ghp_test_token_123',
          gitIdentity: { name: 'Lease User', email: 'lease@example.com' },
        });

        assert.equal(resolveCalls, 0, 'must skip GitHub identity lookup when lease provides both');
        assert.equal(capturedEnvs[0]?.GIT_AUTHOR_NAME, 'Lease User');
        assert.equal(capturedEnvs[0]?.GIT_AUTHOR_EMAIL, 'lease@example.com');
        assert.equal(capturedEnvs[0]?.GIT_COMMITTER_NAME, 'Lease User');
        assert.equal(capturedEnvs[0]?.GIT_COMMITTER_EMAIL, 'lease@example.com');
      } finally {
        if (prevCommitterName === undefined) delete process.env.GIT_COMMITTER_NAME;
        else process.env.GIT_COMMITTER_NAME = prevCommitterName;

        if (prevCommitterEmail === undefined) delete process.env.GIT_COMMITTER_EMAIL;
        else process.env.GIT_COMMITTER_EMAIL = prevCommitterEmail;

        db.close();
      }
    });
  });

  it('Bug 6: redacts leased githubToken from cascade continuation prompt and gh error logs', async () => {
    return withTempDir('runner_bug6_redaction_', async (dir) => {
      const token = 'ghp_secret_cascade_token_987654321';
      const { task, db } = enqueueTask(dir, {
        repositoryName: 'OtterBoops/agylity',
        prPolicy: 'all',
        pushBranch: true,
        autoCreatePr: true,
        cascade: [
          { model: 'gemini-4-argon', effort: 'high' },
          { model: 'gemini-4-hydrogen', effort: 'medium' },
        ],
      });
      const logs: string[] = [];
      const testLogger = createLogger({
        minLevel: 'warn',
        sinks: [(record) => logs.push(record.formatted)],
      });

      try {
        let statusCalls = 0;
        const { spawnFn, calls } = recordSpawn((call, index) => {
          if (index === 0) {
            finishChild(call.child, 1, `TOKEN=${token}\nMODEL_CAPACITY_EXHAUSTED\n`);
          } else {
            finishChild(call.child, 0, 'finished\n');
          }
        });

        const exec = createWorkspaceExecFile({
          status: () => {
            statusCalls += 1;
            return statusCalls === 1 ? '' : ' M src/a.ts\n';
          },
          revList: () => '1\n',
          diffStat: ' src/a.ts | 1 +\n',
          onGh: () => {
            throw new Error(`gh failed with token ${token}`);
          },
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          resolveGithubIdentityFn: async () => ({ name: 'Bot', email: 'bot@example.com' }),
          execFileFn: exec.execFileFn,
          logger: testLogger,
        });

        const result = await executor.execute(task, { githubToken: token });
        assert.equal(result.success, false);
        assert.match(String(result.error), /could not open a pull request/);
        assert.equal(String(result.error).includes(token), false, 'the PR error must be redacted');
        assert.equal(calls.length, 2);
        const handoff = promptOf(calls[1]);
        assert.equal(handoff.includes(token), false, 'continuation prompt must redact githubToken');
        assert.ok(handoff.includes('[redacted]'));

        assert.ok(logs.some((line) => line.includes('Auto PR creation failed')));
        for (const line of logs) {
          assert.equal(line.includes(token), false, `log leaked token: ${line}`);
        }
      } finally {
        db.close();
      }
    });
  });

  it('Bug 7: runScheduledAgyUpdate defers while pollOnce is actively long-polling', async () => {
    return withTempDir('runner_bug7_poll_toctou_', async (dir) => {
      const db = new AppDatabase(path.join(dir, 'test.db'));
      let releasePoll: (() => void) | null = null;
      const finishPoll = (): void => {
        const fn = releasePoll;
        releasePoll = null;
        fn?.();
      };
      const pollArrived = createBarrier();
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          if (req.url === '/api/tasks/poll') {
            pollArrived.resolve();
            releasePoll = () => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ task: null }));
            };
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as net.AddressInfo).port;
      const updates: string[] = [];

      try {
        const runner = new RemoteSwarmRunner({
          coordinatorUrl: `http://127.0.0.1:${port}`,
          runnerToken: 'agyr_run_test',
          runnerStatePath: path.join(dir, 'runner.json'),
          execFileFn: async () => ({ stdout: '', stderr: '' }),
          agyUpdater: {
            getVersion: async () => null,
            getCachedVersion: () => null,
            invalidate: () => {},
            update: async () => {
              updates.push('update');
              return { before: null, after: null, updated: false };
            },
          },
          logger: quietLogger,
        });

        const polling = runner.pollOnce();
        await pollArrived.promise;

        // While pollOnce is waiting on /api/tasks/poll, scheduled update must defer.
        assert.equal(await runner.runScheduledAgyUpdate(), false);
        assert.deepEqual(updates, []);

        finishPoll();
        await polling;

        assert.equal(await runner.runScheduledAgyUpdate(), true);
        assert.deepEqual(updates, ['update']);
      } finally {
        finishPoll();

        await closeStubServer(server);

        db.close();
      }
    });
  });

  it('Bug 8: fitStatusPayload bounds JSON-escaped byte length and does not mutate issueUrls', () => {
    const issueUrls = [
      'https://github.com/OtterBoops/agylity/issues/1',
      'https://github.com/OtterBoops/agylity/issues/2',
      'https://github.com/OtterBoops/agylity/issues/3',
    ];
    const originalUrls = [...issueUrls];

    // ANSI escape bytes expand 6x under JSON.stringify (`\u001b`).
    const ansiPayload: Record<string, unknown> = {
      status: 'completed',
      runnerId: 'runner-1',
      output: '\u001b[31m"error"\n'.repeat(10_000),
      issueUrls,
    };
    const fittedAnsi = fitStatusPayload(ansiPayload, STATUS_BODY_MAX_BYTES);
    assert.ok(
      Buffer.byteLength(JSON.stringify(fittedAnsi), 'utf8') <= STATUS_BODY_MAX_BYTES,
      'JSON-escaped payload must fit within maxBytes'
    );

    // Force issueUrls trimming with a tight budget and verify the caller array is not mutated.
    const tightPayload: Record<string, unknown> = {
      status: 'completed',
      runnerId: 'runner-1',
      issueUrls,
    };
    const fittedTight = fitStatusPayload(tightPayload, 120);
    assert.ok(Buffer.byteLength(JSON.stringify(fittedTight), 'utf8') <= 120);
    assert.deepEqual(issueUrls, originalUrls, 'caller issueUrls must not be mutated in place');
  });

  it('Bug 10: runStreamedCommand flushes trailing decoder bytes before constructing commandError', async () => {
    return withTempDir('runner_bug10_decoder_', async (dir) => {
      const { task, db } = enqueueTask(dir, { pushBranch: false, autoCreatePr: false });

      try {
        const { spawnFn } = recordSpawn((call) => {
          setImmediate(() => {
            // StringDecoder buffers the incomplete 0xc3 byte until .end() flushes U+FFFD.
            call.child.stderr.emit('data', Buffer.from([0x65, 0x72, 0x72, 0xc3]));
            call.child.emit('close', 1, null);
          });
        });

        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createWorkspaceExecFile({ status: () => '', revList: () => '0\n' })
            .execFileFn,
        });

        const result = await executor.execute(task);
        assert.equal(result.success, false);
        assert.ok(
          result.output.includes('err\ufffd') || (result.error ?? '').includes('err\ufffd'),
          'flushed UTF-8 tail must appear in the command error / output'
        );
      } finally {
        db.close();
      }
    });
  });
});

describe('Runner: diagnostic logging on publish discard', () => {
  it('warns once per failed git command in discardBranch and still attempts both commands', async () => {
    const sink = createMemorySink();
    const log = createLogger({ minLevel: 'debug' });
    const detach = log.addSink(sink.sink);
    const calls: string[][] = [];
    const execFile = async (
      _file: string,
      args: readonly string[]
    ): Promise<{ stdout: string; stderr: string }> => {
      calls.push(args as string[]);
      throw new Error('fatal: not a git repository');
    };
    try {
      const outcome = await discardBranch('agylity/task-repo', 'main', 'antigravity/feature-x', {
        execFile,
        log,
      });
      assert.equal(outcome.ok, false);
      assert.match(outcome.error, /antigravity\/feature-x/);
      assert.equal(calls.length, 2, 'the branch -D attempt still runs after checkout fails');
      const warns = sink.records.filter((record) => record.level === 'warn');
      assert.equal(warns.length, 2, 'one warn per failed git command');
      assert.ok(
        warns.some(
          (record) =>
            record.formatted.includes('checkout') &&
            record.formatted.includes('main') &&
            record.formatted.includes('antigravity/feature-x')
        ),
        'the checkout warn names the base branch and the discarded branch'
      );
      assert.ok(
        warns.some(
          (record) =>
            record.formatted.includes('branch -D') &&
            record.formatted.includes('antigravity/feature-x')
        ),
        'the branch -D warn names the command and branch'
      );
      for (const record of warns) {
        assert.ok(
          !/https?:\/\/(?:[^@\s/]+@)?github\.com\//i.test(record.formatted),
          'no remote URL is logged'
        );
        assert.ok(!record.formatted.includes('x-access-token'), 'no credential is logged');
      }
    } finally {
      detach();
    }
  });

  it('warns once per failed git command in discardWorkingTree', async () => {
    const sink = createMemorySink();
    const log = createLogger({ minLevel: 'debug' });
    const detach = log.addSink(sink.sink);
    const execFile = async (): Promise<{ stdout: string; stderr: string }> => {
      throw new Error('fatal: detected dubious ownership in repository');
    };
    try {
      const outcome = await discardWorkingTree('agylity/task-repo', {
        execFile: execFile,
        log,
      });
      assert.equal(outcome.ok, false, 'a failed cleanup must be surfaced, not swallowed');
      assert.match(outcome.error, /dubious ownership/);
      const warns = sink.records.filter((record) => record.level === 'warn');
      assert.equal(warns.length, 2, 'one warn per failed git command');
      assert.ok(
        warns.some((record) => record.formatted.includes('reset --hard')),
        'reset --hard failure is warned'
      );
      assert.ok(
        warns.some((record) => record.formatted.includes('clean -ffd')),
        'clean -ffd failure is warned'
      );
      for (const record of warns) {
        assert.ok(
          record.formatted.includes('agylity/task-repo'),
          'warn names the working tree the command ran in'
        );
      }
    } finally {
      detach();
    }
  });
});

describe('Runner: discardBranch outcome verification (#47)', () => {
  it('fails when checkout succeeds but git branch -D fails', async () => {
    const log = createLogger({ minLevel: 'error' });
    const execFile = async (
      _file: string,
      args: readonly string[]
    ): Promise<{ stdout: string; stderr: string }> => {
      const gitArgs = stripRunnerGitConfig(args);
      if (gitArgs[0] === 'branch' && gitArgs[1] === '-D') {
        throw new Error('error: branch ref is locked');
      }
      return { stdout: '', stderr: '' };
    };
    const outcome = await discardBranch('agylity/task-repo', 'main', 'agy/feature-x', {
      execFile,
      log,
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /agy\/feature-x/);
    assert.match(outcome.error, /branch ref is locked/);
  });

  it('fails when checkout fails and HEAD remains on the discarded branch', async () => {
    const log = createLogger({ minLevel: 'error' });
    const execFile = async (
      _file: string,
      args: readonly string[]
    ): Promise<{ stdout: string; stderr: string }> => {
      const gitArgs = stripRunnerGitConfig(args);
      if (gitArgs[0] === 'checkout') {
        throw new Error('error: pathspec main did not match');
      }
      if (gitArgs[0] === 'rev-parse') {
        return { stdout: 'agy/feature-x\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const outcome = await discardBranch('agylity/task-repo', 'main', 'agy/feature-x', {
      execFile,
      log,
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /HEAD is still on agy\/feature-x/);
  });

  it('succeeds when checkout and branch -D both succeed', async () => {
    const log = createLogger({ minLevel: 'error' });
    const execFile = async (): Promise<{ stdout: string; stderr: string }> => ({
      stdout: '',
      stderr: '',
    });
    const outcome = await discardBranch('agylity/task-repo', 'main', 'agy/feature-x', {
      execFile,
      log,
    });
    assert.deepEqual(outcome, { ok: true });
  });

  it('applyPrPolicy rejects instead of suppressing when discardBranch fails', async () => {
    const log = createLogger({ minLevel: 'error' });
    const execFile = async (
      _file: string,
      args: readonly string[]
    ): Promise<{ stdout: string; stderr: string }> => {
      const gitArgs = stripRunnerGitConfig(args);
      if (gitArgs[0] === 'checkout' || (gitArgs[0] === 'branch' && gitArgs[1] === '-D')) {
        throw new Error('cannot delete checked-out branch');
      }
      return { stdout: '', stderr: '' };
    };
    const outcome = await applyPrPolicy(
      {
        repositoryPath: 'agylity/task-repo',
        branchName: 'agy/feature-x',
        baseBranch: 'main',
        prPolicy: 'none',
        taskId: 'task-1',
      },
      { execFile, log }
    );
    assert.equal(outcome.kind, 'reject');
    if (outcome.kind === 'reject') {
      assert.match(outcome.error, /Failed to discard branch agy\/feature-x/);
      assert.equal(outcome.discarded, false);
      assert.equal(outcome.error.includes('The branch was discarded'), false);
    }
  });

  it('TaskExecutor keeps a surviving branch when a docs_only rejection cannot discard it', async () => {
    return withTempDir('runner_docs_reject_discard_fail_', async (dir) => {
      const { task, db } = enqueueTask(dir, { prPolicy: 'docs_only' });

      try {
        let discardCheckout = false;
        const { spawnFn } = recordSpawn((call) => finishChild(call.child, 0, 'done\n'));
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createBranchTrackingExec(async (file, args) => {
            if (file !== 'git') return { stdout: '', stderr: '' };
            if (args[0] === 'status') return { stdout: ' M src/evil.ts\n', stderr: '' };
            if (args[0] === 'rev-list') return { stdout: '1\n', stderr: '' };
            if (args[0] === 'log') return { stdout: 'Touch code\n', stderr: '' };
            if (args[0] === 'diff' && args[1] === '--name-only') {
              return { stdout: 'src/evil.ts\0', stderr: '' };
            }
            if (args[0] === 'checkout' && args[1] === 'main' && discardCheckout) {
              throw new Error('error: Your local changes would be overwritten by checkout');
            }
            if (args[0] === 'checkout' && args[1] === 'main') discardCheckout = true;
            if (args[0] === 'branch' && args[1] === '-D') {
              throw new Error('error: Cannot delete branch checked out');
            }
            return { stdout: '', stderr: '' };
          }),
        });

        const result = await executor.execute(task);
        assert.equal(result.success, false);
        assert.equal(typeof result.branchName, 'string');
        assert.ok(result.branchName, 'surviving branch name is retained');
        assert.match(result.error ?? '', /Failed to discard branch/);
        assert.equal((result.error ?? '').includes('The branch was discarded'), false);
      } finally {
        db.close();
      }
    });
  });

  it('TaskExecutor fails instead of settling noChanges when discardBranch fails on zero-diff run', async () => {
    return withTempDir('runner_discard_fail_', async (dir) => {
      const { task, db } = enqueueTask(dir);

      try {
        let discardCheckout = false;
        const { spawnFn } = recordSpawn((call) =>
          finishChild(call.child, 0, 'nothing to change\n')
        );
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => true,
          spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: createBranchTrackingExec(async (file, args) => {
            if (file !== 'git') return { stdout: '', stderr: '' };
            if (args[0] === 'checkout' && args[1] === 'main' && discardCheckout) {
              throw new Error('error: Your local changes would be overwritten by checkout');
            }
            if (args[0] === 'checkout' && args[1] === 'main') discardCheckout = true;
            if (args[0] === 'branch' && args[1] === '-D') {
              throw new Error('error: Cannot delete branch checked out');
            }
            if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
            return { stdout: '', stderr: '' };
          }),
        });

        const result = await executor.execute(task);
        assert.equal(result.success, false);
        assert.equal(result.noChanges, undefined);
        assert.ok(result.branchName, 'surviving branch name is retained on discard failure');
        assert.match(result.error ?? '', /Failed to discard branch/);
      } finally {
        db.close();
      }
    });
  });
});

describe('Runner: diagnostic logging on coordinator status responses', () => {
  it('logs debug with the task id when a 200 status response body is not JSON', async () => {
    return withTempDir('runner_status_parse_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const sink = createMemorySink();
      const log = createLogger({ minLevel: 'debug' });
      const detach = log.addSink(sink.sink);

      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const send = (status: number, payload: string): void => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(payload);
          };
          if (req.url === '/api/runners/register') {
            send(
              200,
              JSON.stringify({
                runner: {
                  runnerId: 'runner-1',
                  name: 'runner-1',
                  labels: [],
                  repositories: [],
                  systemInfo: {},
                  enabled: true,
                  status: 'idle',
                  registeredAt: new Date().toISOString(),
                },
                runnerToken: 'agyr_run_exchanged',
              })
            );
            return;
          }
          if (req.url === '/api/tasks/poll') {
            send(200, JSON.stringify({ task }));
            return;
          }
          if (req.url?.endsWith(`/api/tasks/${encodeURIComponent(task.id)}/status`)) {
            // HTTP 200 with a body that is not JSON: the parse is swallowed but diagnosed.
            send(200, '{not valid json');
            return;
          }
          send(404, 'not found');
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as net.AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        const runner = new RemoteSwarmRunner({
          coordinatorUrl: baseUrl,
          runnerToken: 'agyr_run_test',
          runnerStatePath: path.join(dir, 'runner.json'),
          executor: {
            execute: async () => ({ success: true, output: '', durationMs: 1 }),
          } as unknown as TaskExecutor,
          execFileFn: async () => ({ stdout: '', stderr: '' }),
          logger: log,
        });
        const claimed = await runner.pollOnce();
        assert.equal(claimed?.id, task.id);
        const debugs = sink.records.filter((record) => record.level === 'debug');
        assert.ok(
          debugs.some(
            (record) =>
              record.formatted.includes(task.id) && record.formatted.includes('no parseable JSON')
          ),
          'expected a debug record naming the task and the unparseable body'
        );
        assert.equal(
          !debugs.some((record) => record.formatted.includes('{not valid json')),
          true,
          'the response body itself must never be logged'
        );
      } finally {
        detach();

        server.closeAllConnections?.();

        await new Promise<void>((resolve) => server.close(() => resolve()));

        db.close();
      }
    });
  });

  it('refuses disallowed cloneUrl schemes in ensureRepository without invoking git', async () => {
    return withTempDir('runner_clone_url_guard_', async (dir) => {
      const repoPath = path.join(dir, 'work', 'repo');
      const { task, db } = enqueueTask(dir, {
        repositoryPath: repoPath,
        cloneUrl: 'file:///etc/passwd',
      });

      try {
        let gitCalled = false;
        const executor = new TaskExecutor({
          agyBinPath: 'agy',
          dirExistsFn: () => false,
          spawnFn: recordSpawn((call) => finishChild(call.child, 0)).spawnFn,
          killProcessTreeFn: async () => {},
          execFileFn: async (file) => {
            if (file === 'git') gitCalled = true;
            return { stdout: '', stderr: '' };
          },
        });

        const result = await executor.execute(task);
        assert.equal(result.success, false);
        assert.match(result.error ?? '', /Refusing to clone repository from disallowed URL/);
        assert.equal(gitCalled, false);
      } finally {
        db.close();
      }
    });
  });
});

describe('Runner: streamed output size cap', () => {
  it('BoundedOutputBuffer retains full text below cap and tail with marker above cap', () => {
    const under = new BoundedOutputBuffer(10);
    under.push('hello');
    under.push('world');
    assert.equal(under.toString(), 'helloworld');

    const over = new BoundedOutputBuffer(5);
    over.push('abc');
    over.push('defgh');
    assert.equal(over.toString(), '[truncated 3 characters]\ndefgh');
  });

  it('BoundedOutputBuffer never leaves a lone low surrogate at the retained head', () => {
    const withinChunk = new BoundedOutputBuffer(3);
    withinChunk.push('ab\uD83D\uDE00cd');
    assert.equal(withinChunk.toString(), '[truncated 4 characters]\ncd');

    const acrossChunks = new BoundedOutputBuffer(5);
    acrossChunks.push('x\uD83D');
    acrossChunks.push('\uDE00abcd');
    assert.equal(acrossChunks.toString(), '[truncated 3 characters]\nabcd');
  });

  const spawnWithChunks = (
    emit: (child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }) => void
  ): SpawnFn => {
    return () => {
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      const child = Object.assign(new EventEmitter(), {
        pid: 4321,
        stdout,
        stderr,
        kill: () => true,
      });
      setImmediate(() => emit(child));
      return child as unknown as ChildProcess;
    };
  };

  it('runStreamedCommand caps retained stdout and stderr independently', async () => {
    const spawnFn = spawnWithChunks((child) => {
      child.stdout.emit('data', '12345');
      child.stdout.emit('data', '67890');
      child.stderr.emit('data', 'err-prefix-');
      child.stderr.emit('data', 'tail!');
      child.emit('close', 0, null);
    });

    const result = await runStreamedCommand(
      'agy',
      ['run'],
      { cwd: process.cwd(), timeoutMs: 0, maxBuffer: 6 },
      { spawn: spawnFn, log: createLogger({ sinks: [] }), killProcessTree: async () => {} }
    );

    assert.equal(result.stdout, '[truncated 4 characters]\n567890');
    assert.equal(result.stderr, '[truncated 10 characters]\n-tail!');
    assert.equal(STREAM_MAX_BUFFER, 1024 * 1024);
  });

  it('runStreamedCommand surfaces capped tail on non-zero exit', async () => {
    const spawnFn = spawnWithChunks((child) => {
      child.stderr.emit('data', 'A'.repeat(20));
      child.stderr.emit('data', 'FATAL');
      child.emit('close', 1, null);
    });

    await assert.rejects(
      () =>
        runStreamedCommand(
          'agy',
          ['run'],
          { cwd: process.cwd(), timeoutMs: 0, maxBuffer: 8 },
          { spawn: spawnFn, log: createLogger({ sinks: [] }), killProcessTree: async () => {} }
        ),
      (err: any) => {
        assert.equal(err.stderr, '[truncated 17 characters]\nAAAFATAL');
        assert.match(err.message, /AAAFATAL/);
        return true;
      }
    );
  });
});

const runnerConfigValues = (args: readonly string[]): Set<string> => {
  const values = new Set<string>();
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === '-c') values.add(String(args[index + 1]));
  }
  return values;
};

describe('Runner hardening: repo-local git config', () => {
  it('passes empty hooksPath, no signing, no fsmonitor and --no-verify on commit operations', async () => {
    const calls: string[][] = [];
    const execFile: ExecFileAsyncFn = async (file, args) => {
      if (file !== 'git') return { stdout: '', stderr: '' };
      calls.push([...args]);
      const gitArgs = stripRunnerGitConfig(args);
      if (gitArgs[0] === 'status') return { stdout: ' M tracked.txt\n', stderr: '' };
      if (gitArgs[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
      if (gitArgs[0] === 'diff' && gitArgs[1] === '--cached') {
        throw Object.assign(new Error('staged changes'), { code: 1 });
      }
      return { stdout: '', stderr: '' };
    };

    const result = await commitWorkingTree(
      {
        repositoryPath: 'checkout',
        prompt: 'Commit the work',
        branchName: 'agy/task-1',
        baseBranch: 'a'.repeat(40),
        gitIdentityEnv: {},
        untrackedPaths: [],
      },
      { execFile, log: quietLogger }
    );

    assert.equal(result.commitsProduced, true);
    assert.ok(calls.length > 0);
    for (const call of calls) {
      const config = runnerConfigValues(call);
      assert.equal(config.has('commit.gpgsign=false'), true, call.join(' '));
      assert.equal(config.has('core.fsmonitor=false'), true, call.join(' '));
      const hooksEntry = [...config].find((value) => value.startsWith('core.hooksPath='));
      assert.ok(hooksEntry, call.join(' '));
      const hooksDir = hooksEntry.slice('core.hooksPath='.length);
      assert.equal(existsSync(hooksDir), true);
      assert.deepEqual(readdirSync(hooksDir), []);
    }
    const commitCall = calls.find((call) => stripRunnerGitConfig(call)[0] === 'commit');
    assert.ok(commitCall);
    assert.equal(stripRunnerGitConfig(commitCall).includes('--no-verify'), true);
  });

  it('commits despite a failing repo hook and required commit signing', async () => {
    return withTempDir('runner_hardening_hooks_', async (dir) => {
      const work = path.join(dir, 'work');
      const runGit = async (cwd: string, args: string[]): Promise<string> =>
        (
          await defaultExecFileAsync('git', args, {
            cwd,
            timeout: 30000,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: 'Human',
              GIT_AUTHOR_EMAIL: 'human@example.com',
              GIT_COMMITTER_NAME: 'Human',
              GIT_COMMITTER_EMAIL: 'human@example.com',
            },
          })
        ).stdout;
      await runGit(dir, ['init', '-q', '-b', 'main', work]);
      writeFileSync(path.join(work, 'README.md'), 'base\n');
      await runGit(work, ['add', '-A']);
      await runGit(work, ['commit', '-q', '-m', 'chore: base']);

      const hooksDir = path.join(work, '.git', 'hooks');
      mkdirSync(hooksDir, { recursive: true });
      const hookPath = path.join(hooksDir, 'pre-commit');
      writeFileSync(hookPath, '#!/bin/sh\necho ran > hook-ran.txt\nexit 1\n');
      try {
        chmodSync(hookPath, 0o755);
      } catch {}
      await runGit(work, ['config', 'commit.gpgsign', 'true']);
      await runGit(work, ['config', 'gpg.program', path.join(dir, 'missing-gpg')]);

      writeFileSync(path.join(work, 'README.md'), 'changed\n');
      const result = await commitWorkingTree(
        {
          repositoryPath: work,
          prompt: 'Update the readme',
          branchName: 'agy/task-1',
          baseBranch: 'a'.repeat(40),
          gitIdentityEnv: {
            GIT_AUTHOR_NAME: 'Bot',
            GIT_AUTHOR_EMAIL: 'bot@example.com',
            GIT_COMMITTER_NAME: 'Bot',
            GIT_COMMITTER_EMAIL: 'bot@example.com',
          },
          untrackedPaths: [],
        },
        { execFile: defaultExecFileAsync, log: quietLogger }
      );

      assert.equal(result.commitsProduced, true, result.commitError ?? 'commit failed');
      assert.equal(existsSync(path.join(work, 'hook-ran.txt')), false);
      assert.equal((await runGit(work, ['rev-list', '--count', 'HEAD'])).trim(), '2');
    });
  });
});

describe('Runner hardening: base pinning and branch isolation', () => {
  it('fails the run when the base branch cannot be checked out', async () => {
    return withTempDir('runner_hardening_base_checkout_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const { spawnFn, calls } = recordSpawn((call) => finishChild(call.child, 0, 'done\n'));
      const execFile = createBranchTrackingExec(async (file, args) => {
        if (file !== 'git') return { stdout: '', stderr: '' };
        if (args[0] === 'status') return { stdout: '', stderr: '' };
        if (args[0] === 'checkout' && args[1] === 'main') {
          throw Object.assign(new Error('checkout failed'), {
            stderr: 'fatal: base branch is unavailable',
          });
        }
        return { stdout: '', stderr: '' };
      });
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        spawnFn,
        killProcessTreeFn: async () => {},
        execFileFn: execFile,
      });

      try {
        const result = await executor.execute(task);
        assert.equal(result.success, false);
        assert.match(String(result.error), /base branch is unavailable/);
        assert.equal(calls.length, 0, 'agy must not run when the base checkout failed');
      } finally {
        db.close();
      }
    });
  });

  it('still runs when only the fast-forward pull fails', async () => {
    return withTempDir('runner_hardening_pull_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const { spawnFn, calls } = recordSpawn((call) => finishChild(call.child, 0, 'done\n'));
      const execFile = createBranchTrackingExec(async (file, args) => {
        if (file !== 'git') return { stdout: '', stderr: '' };
        if (args[0] === 'pull') throw new Error('fatal: no remote');
        if (args[0] === 'status') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
        return { stdout: '', stderr: '' };
      });
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        spawnFn,
        killProcessTreeFn: async () => {},
        execFileFn: execFile,
      });

      try {
        const result = await executor.execute(task);
        assert.equal(result.success, true, result.error ?? 'pull failure must not cancel the run');
        assert.equal(calls.length, 1);
      } finally {
        db.close();
      }
    });
  });

  it('pins the resolved base SHA across commit, attribution and docs_only guards', async () => {
    return withTempDir('runner_hardening_base_sha_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        prPolicy: 'docs_only',
        pushBranch: true,
        autoCreatePr: false,
        title: 'Update docs',
        prompt: 'Update docs',
      });
      const baseSha = 'b'.repeat(40);
      const gitCalls: string[][] = [];
      let currentBranch = '';
      const execFile: ExecFileAsyncFn = async (file, args) => {
        if (file === 'agy') return { stdout: 'Done.\n', stderr: '' };
        if (file !== 'git') return { stdout: '', stderr: '' };
        const gitArgs = stripRunnerGitConfig(args);
        gitCalls.push(gitArgs);
        const cmd = gitArgs[0];
        if (cmd === 'checkout') {
          if (gitArgs[1] === '-B' && gitArgs[2]) currentBranch = gitArgs[2];
          else if (gitArgs[1]) currentBranch = gitArgs[1];
          return { stdout: '', stderr: '' };
        }
        if (cmd === 'rev-parse') {
          if (gitArgs.includes('--abbrev-ref')) return { stdout: `${currentBranch}\n`, stderr: '' };
          if (gitArgs.includes('--verify')) return { stdout: `${baseSha}\n`, stderr: '' };
          return { stdout: '', stderr: '' };
        }
        if (cmd === 'status') return { stdout: ' M docs/guide.md\n', stderr: '' };
        if (cmd === 'diff' && gitArgs[1] === '--cached') {
          throw Object.assign(new Error('staged'), { code: 1 });
        }
        if (cmd === 'diff' && gitArgs[1] === '--name-only') {
          return { stdout: 'docs/guide.md\0', stderr: '' };
        }
        if (cmd === 'log') return { stdout: 'Update docs\n', stderr: '' };
        if (cmd === 'rev-list') return { stdout: '1\n', stderr: '' };
        return { stdout: '', stderr: '' };
      };
      const { spawnFn } = recordSpawn((call) => finishChild(call.child, 0, 'Done.\n'));
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        spawnFn,
        killProcessTreeFn: async () => {},
        execFileFn: execFile,
      });

      try {
        const result = await executor.execute(task);
        assert.equal(result.success, true, result.error ?? 'docs-only run must succeed');
        const guarded = gitCalls.filter(
          (call) =>
            (call[0] === 'rev-list' || call[0] === 'log' || call[0] === 'diff') &&
            call.some((arg) => arg.endsWith('..HEAD'))
        );
        assert.ok(guarded.length >= 2, guarded.map((call) => call.join(' ')).join('\n'));
        for (const call of guarded) {
          assert.ok(call.includes(`${baseSha}..HEAD`), call.join(' '));
          assert.equal(call.includes('main..HEAD'), false, call.join(' '));
        }
        const docsDiff = gitCalls.find((call) => call[0] === 'diff' && call[1] === '--name-only');
        assert.ok(docsDiff);
        assert.equal(docsDiff.includes('--no-renames'), true);
        assert.equal(docsDiff.includes(`${baseSha}..HEAD`), true);
      } finally {
        db.close();
      }
    });
  });

  it('refuses to commit when HEAD no longer equals the task branch', async () => {
    return withTempDir('runner_hardening_head_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const { spawnFn } = recordSpawn((call) => finishChild(call.child, 0, 'done\n'));
      const gitCalls: string[][] = [];
      const execFile = createBranchTrackingExec(async (file, args) => {
        if (file !== 'git') return { stdout: '', stderr: '' };
        gitCalls.push([...args]);
        if (args[0] === 'status') return { stdout: ' M src/a.ts\n', stderr: '' };
        if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
        if (args[0] === 'diff' && args[1] === '--cached') {
          throw Object.assign(new Error('staged'), { code: 1 });
        }
        return { stdout: '', stderr: '' };
      });
      const fixedExec: ExecFileAsyncFn = async (file, args, opts) => {
        const result = await execFile(file, args, opts);
        if (file === 'git' && stripRunnerGitConfig(args).includes('--abbrev-ref')) {
          return { stdout: 'other-branch\n', stderr: '' };
        }
        return result;
      };
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        spawnFn,
        killProcessTreeFn: async () => {},
        execFileFn: fixedExec,
      });

      try {
        const result = await executor.execute(task);
        assert.equal(result.success, false);
        assert.match(String(result.error), /Branch isolation invariant violation/);
        assert.equal(
          gitCalls.some((call) => call[0] === 'commit' || call[0] === 'push'),
          false
        );
      } finally {
        db.close();
      }
    });
  });

  it('keeps the renamed branch name when the rename command errors after succeeding', async () => {
    return withTempDir('runner_hardening_rename_', async (dir) => {
      const { task, db } = enqueueTask(dir, { pushBranch: true, autoCreatePr: false });
      const expectedFinal = buildContinuationBranchName(task.id, 'Add the lease reaper');
      let currentBranch = '';
      const pushes: string[][] = [];
      const execFile: ExecFileAsyncFn = async (file, args) => {
        if (file === 'agy') return { stdout: 'Done.\n', stderr: '' };
        if (file !== 'git') return { stdout: '', stderr: '' };
        const gitArgs = stripRunnerGitConfig(args);
        const cmd = gitArgs[0];
        if (cmd === 'checkout') {
          if (gitArgs[1] === '-B' && gitArgs[2]) currentBranch = gitArgs[2];
          else if (gitArgs[1]) currentBranch = gitArgs[1];
          return { stdout: '', stderr: '' };
        }
        if (cmd === 'branch' && gitArgs[1] === '-m' && gitArgs[2] && gitArgs[3]) {
          currentBranch = gitArgs[3];
          throw new Error('warning: rename reported an error');
        }
        if (cmd === 'push') {
          pushes.push(gitArgs);
          return { stdout: '', stderr: '' };
        }
        if (cmd === 'rev-parse') {
          if (gitArgs.includes('--abbrev-ref')) return { stdout: `${currentBranch}\n`, stderr: '' };
          if (gitArgs.includes('--verify')) return { stdout: `${'c'.repeat(40)}\n`, stderr: '' };
          return { stdout: '', stderr: '' };
        }
        if (cmd === 'status') return { stdout: ' M src/a.ts\n', stderr: '' };
        if (cmd === 'diff' && gitArgs[1] === '--cached') {
          throw Object.assign(new Error('staged'), { code: 1 });
        }
        if (cmd === 'log') return { stdout: 'Add the lease reaper\n', stderr: '' };
        if (cmd === 'rev-list') return { stdout: '1\n', stderr: '' };
        return { stdout: '', stderr: '' };
      };
      const { spawnFn } = recordSpawn((call) => finishChild(call.child, 0, 'Done.\n'));
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        spawnFn,
        killProcessTreeFn: async () => {},
        execFileFn: execFile,
      });

      try {
        const result = await executor.execute(task);
        assert.equal(result.success, true, result.error ?? 'run must succeed');
        assert.equal(result.branchName, expectedFinal);
        assert.equal(pushes.length, 1);
        assert.equal(pushes[0]?.includes(expectedFinal), true);
      } finally {
        db.close();
      }
    });
  });

  it('retries a transient GitHub identity lookup failure on the next run', async () => {
    return withTempDir('runner_hardening_identity_', async (dir) => {
      const { task, db } = enqueueTask(dir, {
        pushBranch: false,
        autoCreatePr: false,
        requestedBy: 'Fallback',
      });
      const saved = {
        name: process.env.GIT_AUTHOR_NAME,
        email: process.env.GIT_AUTHOR_EMAIL,
        committerName: process.env.GIT_COMMITTER_NAME,
        committerEmail: process.env.GIT_COMMITTER_EMAIL,
      };
      delete process.env.GIT_AUTHOR_NAME;
      delete process.env.GIT_AUTHOR_EMAIL;
      delete process.env.GIT_COMMITTER_NAME;
      delete process.env.GIT_COMMITTER_EMAIL;
      const capturedEnvs: Array<Record<string, string | undefined>> = [];
      let resolveCalls = 0;
      const execFile = createBranchTrackingExec(async (file, args, opts) => {
        if (file === 'agy') {
          capturedEnvs.push({ ...(opts?.env as Record<string, string | undefined>) });
          return { stdout: 'Done.', stderr: '' };
        }
        if (args[0] === 'status') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
        return { stdout: '', stderr: '' };
      });
      const executor = new TaskExecutor({
        agyBinPath: 'agy',
        dirExistsFn: () => true,
        killProcessTreeFn: async () => {},
        execFileFn: execFile,
        resolveGithubIdentityFn: async () => {
          resolveCalls += 1;
          return resolveCalls === 1
            ? undefined
            : { name: 'Recovered', email: '123+recovered@users.noreply.github.com' };
        },
      });

      try {
        const first = await executor.execute(task, { githubToken: 'ghp_identity_cache_token_123' });
        const second = await executor.execute(task, {
          githubToken: 'ghp_identity_cache_token_123',
        });
        assert.equal(first.success, true, first.error ?? 'first run must succeed');
        assert.equal(second.success, true, second.error ?? 'second run must succeed');
        assert.equal(resolveCalls, 2, 'a failed identity lookup must not be cached forever');
        assert.equal(capturedEnvs[0]?.GIT_AUTHOR_NAME, 'Fallback');
        assert.equal(capturedEnvs[1]?.GIT_AUTHOR_NAME, 'Recovered');
      } finally {
        if (saved.name === undefined) delete process.env.GIT_AUTHOR_NAME;
        else process.env.GIT_AUTHOR_NAME = saved.name;

        if (saved.email === undefined) delete process.env.GIT_AUTHOR_EMAIL;
        else process.env.GIT_AUTHOR_EMAIL = saved.email;

        if (saved.committerName === undefined) delete process.env.GIT_COMMITTER_NAME;
        else process.env.GIT_COMMITTER_NAME = saved.committerName;

        if (saved.committerEmail === undefined) delete process.env.GIT_COMMITTER_EMAIL;
        else process.env.GIT_COMMITTER_EMAIL = saved.committerEmail;

        db.close();
      }
    });
  });
});

describe('Runner hardening: publish and repository errors', () => {
  it('prefers stderr over message and surfaces git clean failures with -ffd', async () => {
    const discardOutcome = await discardBranch('repo', 'main', 'agy/x', {
      log: quietLogger,
      execFile: async () => {
        throw Object.assign(new Error('generic message'), { stderr: 'fatal: stderr detail\n' });
      },
    });
    assert.equal(discardOutcome.ok, false);
    assert.match(discardOutcome.error, /fatal: stderr detail/);
    assert.equal(discardOutcome.error.includes('generic message'), false);

    const pushError = await pushTaskBranch(
      { repositoryPath: 'repo', branchName: 'agy/x', githubToken: 'ghp_push_token_123456' },
      {
        log: quietLogger,
        execFile: async () => {
          throw Object.assign(new Error('push message'), { stderr: 'fatal: push stderr detail\n' });
        },
      }
    );
    assert.ok(pushError);
    assert.match(pushError, /fatal: push stderr detail/);
    assert.equal(pushError.includes('push message'), false);

    const cleanCalls: string[][] = [];
    const cleanup = await discardWorkingTree('repo', {
      log: quietLogger,
      execFile: async (_file, args) => {
        cleanCalls.push([...args]);
        if (stripRunnerGitConfig(args)[0] === 'clean') {
          throw Object.assign(new Error('clean message'), { stderr: 'fatal: clean stderr\n' });
        }
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(cleanup.ok, false);
    assert.match(cleanup.error, /fatal: clean stderr/);
    const cleanCall = cleanCalls.find((call) => stripRunnerGitConfig(call)[0] === 'clean');
    assert.ok(cleanCall);
    assert.deepEqual(stripRunnerGitConfig(cleanCall), ['clean', '-ffd']);
    assert.equal(cleanCall.includes('-x'), false);
  });

  it('surfaces clone stderr instead of the generic message', async () => {
    return withTempDir('runner_hardening_clone_', async (dir) => {
      const result = await ensureRepository(
        {
          repositoryPath: path.join(dir, 'missing', 'repo'),
          cloneUrl: 'https://github.com/OtterBoops/agylity.git',
        },
        {
          log: quietLogger,
          dirExists: () => false,
          mirrorCacheDir: path.join(dir, 'mirrors'),
          useMirrorCache: false,
          execFile: async () => {
            throw Object.assign(new Error('generic clone message'), {
              stderr: 'fatal: clone stderr detail\n',
            });
          },
        }
      );
      assert.ok(result.error);
      assert.match(result.error, /fatal: clone stderr detail/);
      assert.equal(result.error.includes('generic clone message'), false);
    });
  });
});

describe('Runner hardening: process group reaping', () => {
  it('ignores ESRCH from a leftover process group and resolves a clean exit', async () => {
    const killed: number[] = [];
    const spawn: SpawnFn = () => {
      const child = createFakeChild(2468);
      setImmediate(() => {
        child.stdout.emit('data', 'ok\n');
        child.emit('close', 0, null);
      });
      return child as unknown as ChildProcess;
    };
    const result = await runStreamedCommand(
      'agy',
      ['run'],
      { cwd: process.cwd(), timeoutMs: 0 },
      {
        spawn,
        log: quietLogger,
        killProcessTree: async (pid) => {
          killed.push(pid);
          throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
        },
      }
    );
    assert.equal(result.stdout, 'ok\n');
    assert.deepEqual(killed, [2468]);
  });
});

interface StubRequest {
  path: string;
  body: Record<string, unknown> | undefined;
}

const startStubServer = async (options: {
  task: SwarmTask;
  githubToken?: string;
}): Promise<{
  baseUrl: string;
  requests: StubRequest[];
  close: () => Promise<void>;
}> => {
  let polled = false;
  const requests: StubRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      requests.push({ path: req.url ?? '', body });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/tasks/poll') {
        const task = polled ? null : options.task;
        polled = true;
        res.end(JSON.stringify({ task, githubToken: options.githubToken }));
        return;
      }
      if (req.url?.endsWith('/status')) {
        res.end(JSON.stringify({ leaseOk: true }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

describe('Runner hardening: remote loop failure handling', () => {
  it('reports a terminal failure when executor.execute rejects', async () => {
    return withTempDir('runner_hardening_exec_reject_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const token = 'ghp_remote_reject_secret_123456';
      const stub = await startStubServer({ task, githubToken: token });
      const runner = new RemoteSwarmRunner({
        coordinatorUrl: stub.baseUrl,
        runnerToken: 'agyr_run_test',
        runnerStatePath: path.join(dir, 'runner.json'),
        executor: {
          execute: async () => {
            throw new Error(`executor exploded with ${token}`);
          },
        } as unknown as TaskExecutor,
        execFileFn: async () => ({ stdout: '', stderr: '' }),
        logger: quietLogger,
      });

      try {
        const claimed = await runner.pollOnce();
        assert.equal(claimed?.id, task.id);
        const failed = stub.requests.find(
          (request) => request.path.endsWith('/status') && request.body?.status === 'failed'
        );
        assert.ok(failed, 'executor rejection must be reported as a terminal failure');
        assert.match(String(failed.body?.error), /Task execution failed/);
        assert.match(String(failed.body?.error), /executor exploded/);
        assert.equal(String(failed.body?.error).includes(token), false);
        assert.ok(String(failed.body?.error).includes('[redacted]'));
      } finally {
        await stub.close();

        db.close();
      }
    });
  });

  it('retries a busy-skipped scheduled update shortly instead of waiting a full interval', async () => {
    return withTempDir('runner_hardening_update_retry_', async (dir) => {
      const { task, db } = enqueueTask(dir);
      const stub = await startStubServer({ task });
      let releaseTask = (): void => {};
      const taskGate = new Promise<void>((resolve) => {
        releaseTask = resolve;
      });
      const updates: string[] = [];
      const taskStarted = createBarrier();
      const updateRan = createBarrier();
      const runner = new RemoteSwarmRunner({
        coordinatorUrl: stub.baseUrl,
        runnerToken: 'agyr_run_test',
        runnerStatePath: path.join(dir, 'runner.json'),
        idlePollIntervalMs: 10,
        agyUpdateIntervalHours: 20 / 3_600_000,
        executor: {
          execute: async () => {
            taskStarted.resolve();
            await taskGate;
            return { success: true, output: '', durationMs: 1 };
          },
        } as unknown as TaskExecutor,
        agyUpdater: {
          getVersion: async () => null,
          getCachedVersion: () => null,
          invalidate: () => {},
          update: async () => {
            updates.push('update');
            updateRan.resolve();
            return { before: null, after: null, updated: false };
          },
        },
        execFileFn: async () => ({ stdout: '', stderr: '' }),
        logger: quietLogger,
      });

      let run: Promise<void> | null = null;
      try {
        run = runner.start();
        await taskStarted.promise;
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.deepEqual(updates, [], 'the update must not run while a task owns the binary');
        releaseTask();
        await updateRan.promise;
        assert.deepEqual(updates, ['update']);
        runner.stop();
        await run;
      } finally {
        releaseTask();

        runner.stop();

        if (run) await run;

        await stub.close();

        db.close();
      }
    });
  });
});

interface ExecCall {
  file: string;
  args: string[];
}

type Handler = (call: ExecCall) => Promise<{ stdout: string; stderr: string }> | undefined;
const recordExecFile = (handler?: Handler): { execFile: ExecFileAsyncFn; calls: ExecCall[] } => {
  const calls: ExecCall[] = [];
  const execFile: ExecFileAsyncFn = async (file, args) => {
    const normalized = file === 'git' ? stripRunnerGitConfig(args) : [...args];
    const call: ExecCall = { file, args: normalized };
    calls.push(call);
    const handled = await handler?.(call);
    if (handled) return handled;
    const [command, second] = call.args;
    if (command === 'status') return { stdout: ' M tracked.txt\n', stderr: '' };
    if (command === 'rev-list') return { stdout: '0\n', stderr: '' };
    // `git diff --cached --quiet` exits 1 when staged changes are present.
    if (command === 'diff' && second === '--cached') {
      throw Object.assign(new Error('staged changes present'), { code: 1 });
    }
    return { stdout: '', stderr: '' };
  };
  return { execFile, calls };
};
const commitInput = (untrackedPaths: readonly string[]) => ({
  repositoryPath: 'checkout',
  prompt: 'Stage the agent output',
  branchName: 'agy/task-1',
  baseBranch: 'main',
  gitIdentityEnv: {},
  untrackedPaths,
});
// `git add -u` carries no pathspec and takes no flag; only the pathspec calls are under test.
const pathspecAddCalls = (calls: readonly ExecCall[]): ExecCall[] =>
  calls.filter((call) => call.args.includes('--'));
const assertEveryPathspecAddIsLiteral = (calls: readonly ExecCall[]): void => {
  const unflagged = pathspecAddCalls(calls).filter(
    (call) => call.args[0] !== '--literal-pathspecs'
  );
  assert.deepEqual(unflagged, [], 'git add must never run without the literal-pathspecs flag');
};

describe('Runner: commit staging uses literal pathspecs', () => {
  it('passes --literal-pathspecs before the add subcommand for a magic-looking and a plain path', async () => {
    const { execFile, calls } = recordExecFile();

    const result = await commitWorkingTree(commitInput([':foo', 'src/plain.txt']), {
      execFile,
      log: quietLogger,
    });

    assert.equal(result.commitsProduced, true);
    const staging = pathspecAddCalls(calls);
    assert.equal(staging.length, 1);
    const [batch] = staging;
    assert.ok(batch);
    assert.deepEqual(batch.args, ['--literal-pathspecs', 'add', '--', ':foo', 'src/plain.txt']);
    assertEveryPathspecAddIsLiteral(calls);
  });

  it('stages a plain path on its own with the flag', async () => {
    const { execFile, calls } = recordExecFile();

    await commitWorkingTree(commitInput(['src/plain.txt']), { execFile, log: quietLogger });

    const staging = pathspecAddCalls(calls);
    assert.equal(staging.length, 1);
    const [single] = staging;
    assert.ok(single);
    assert.deepEqual(single.args, ['--literal-pathspecs', 'add', '--', 'src/plain.txt']);
    assertEveryPathspecAddIsLiteral(calls);
  });

  it('keeps the flag on every per-file retry when the batch call fails', async () => {
    const { execFile, calls } = recordExecFile((call) => {
      if (call.args[0] !== '--literal-pathspecs' || call.args.length < 5) return undefined;
      return Promise.reject(
        Object.assign(new Error("fatal: pathspec ':foo' did not match any files"), {
          stderr: "fatal: pathspec ':foo' did not match any files\n",
        })
      );
    });

    await commitWorkingTree(commitInput([':foo', 'src/plain.txt']), {
      execFile,
      log: quietLogger,
    });

    const retries = pathspecAddCalls(calls).filter((call) => call.args.length === 4);
    assert.deepEqual(
      retries.map((call) => call.args),
      [
        ['--literal-pathspecs', 'add', '--', ':foo'],
        ['--literal-pathspecs', 'add', '--', 'src/plain.txt'],
      ]
    );
    assertEveryPathspecAddIsLiteral(calls);
  });
});

describe('Runner: commit staged-change detection', () => {
  it('surfaces a non-exit-1 diff failure instead of treating it as staged changes', async () => {
    const failure = Object.assign(new Error('fatal: Unable to create index.lock: File exists'), {
      code: 128,
      stderr: 'fatal: Unable to create index.lock: File exists\n',
    });
    const { execFile, calls } = recordExecFile((call) => {
      if (call.args[0] === 'diff' && call.args[1] === '--cached') return Promise.reject(failure);
      return undefined;
    });

    const result = await commitWorkingTree(commitInput([]), { execFile, log: quietLogger });

    assert.equal(result.commitsProduced, false);
    assert.match(result.commitError ?? '', /index\.lock/);
    assert.equal(
      calls.some((call) => call.args[0] === 'commit'),
      false
    );
  });

  it('surfaces a timed-out diff check that has no exit code', async () => {
    const timeout = Object.assign(new Error('Command failed: git diff --cached --quiet'), {
      code: null,
      killed: true,
      signal: 'SIGTERM',
    });
    const { execFile, calls } = recordExecFile((call) => {
      if (call.args[0] === 'diff' && call.args[1] === '--cached') return Promise.reject(timeout);
      return undefined;
    });

    const result = await commitWorkingTree(commitInput([]), { execFile, log: quietLogger });

    assert.equal(result.commitsProduced, false);
    assert.match(result.commitError ?? '', /Command failed: git diff/);
    assert.equal(
      calls.some((call) => call.args[0] === 'commit'),
      false
    );
  });
});

const TOKEN = 'token-0123456789abcdef0123456789abcdef';
const TOKEN_PREFIX = TOKEN.slice(0, 5);
const substringsOf = (text: string, length: number): string[] =>
  Array.from({ length: text.length - length + 1 }, (_, index) => text.slice(index, index + length));

const leakedFragments = (tail: string): string[] =>
  substringsOf(TOKEN, 6).filter((fragment) => tail.includes(fragment));

// The runtime also redacts process.env.GITHUB_TOKEN; clearing it keeps these assertions about TOKEN.
const withoutGithubToken = async <T>(run: () => Promise<T>): Promise<T> => {
  const previous = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  }
};

const drive = (emit: (child: FakeChild) => void): Promise<string[]> => {
  const tails: string[] = [];
  const spawn: SpawnFn = () => {
    const child = createFakeChild(4321);
    setImmediate(() => emit(child));
    return child as unknown as ChildProcess;
  };
  return runStreamedCommand(
    'agy',
    ['run'],
    {
      cwd: 'checkout',
      timeoutMs: 0,
      redactTokens: [TOKEN],
      onOutput: (tail) => tails.push(tail),
    },
    { spawn, log: quietLogger, killProcessTree: async () => {} }
  ).then(() => tails);
};

const assertNoLeak = (tails: readonly string[], label: string): void => {
  for (const [index, tail] of tails.entries()) {
    assert.deepEqual(leakedFragments(tail), [], `${label} tail ${index} leaked a token fragment`);
  }
};

const lastTail = (tails: readonly string[]): string => {
  const tail = tails.at(-1);
  assert.ok(tail !== undefined, 'expected at least one emitted tail');
  return tail;
};

describe('Runner: streamed output redaction', () => {
  it('holds back a partial token prefix that a mid-stream flush would have emitted', async () => {
    await withoutGithubToken(async () => {
      const filler = 'x'.repeat(5000);
      const tails = await drive((child) => {
        child.stdout.emit('data', `${filler}${TOKEN_PREFIX}`);
        child.stdout.emit('data', `${TOKEN.slice(5)}\n`);
        child.emit('close', 0, null);
      });

      assert.ok(tails.length >= 2, 'the byte threshold must flush before the stream closes');
      assertNoLeak(tails, 'intermediate');
      const intermediate = tails.slice(0, -1);
      for (const [index, tail] of intermediate.entries()) {
        assert.equal(
          tail.includes(TOKEN_PREFIX),
          false,
          `flush ${index} emitted the first ${TOKEN_PREFIX.length} chars of the token`
        );
      }
      assert.ok(lastTail(tails).includes('[redacted]'));
    });
  });

  it('redacts before slicing the tail window and drops the hold-back on the final flush', async () => {
    await withoutGithubToken(async () => {
      const filler = 'A'.repeat(HEARTBEAT_TAIL_BYTES - 5);

      const whole = await drive((child) => {
        child.stdout.emit('data', `${filler}${TOKEN}\n`);
        child.emit('close', 0, null);
      });
      assertNoLeak(whole, 'single chunk');
      const wholeTail = lastTail(whole);
      assert.ok(wholeTail.includes('[redacted]'));
      assert.ok(wholeTail.length <= HEARTBEAT_TAIL_BYTES);

      // Slicing before redaction leaks the token suffix when it straddles the tail boundary.
      const straddling = await drive((child) => {
        child.stdout.emit('data', `${filler}${TOKEN.slice(0, 20)}`);
        child.stdout.emit('data', `${TOKEN.slice(20)}\n`);
        child.emit('close', 0, null);
      });
      assertNoLeak(straddling, 'boundary');
      const straddlingTail = lastTail(straddling);
      assert.ok(straddlingTail.includes('[redacted]'));
      assert.ok(straddlingTail.length <= HEARTBEAT_TAIL_BYTES);
    });
  });

  it('emits a never-completed token fragment once the stream closes, not before', async () => {
    await withoutGithubToken(async () => {
      const fragment = TOKEN.slice(0, 12);
      const tails = await drive((child) => {
        child.stdout.emit('data', `${'x'.repeat(5000)}${fragment}`);
        child.emit('close', 0, null);
      });

      assert.ok(tails.length >= 2, 'the byte threshold must flush before the stream closes');
      for (const tail of tails.slice(0, -1)) {
        assert.equal(
          tail.includes(fragment),
          false,
          'a withheld prefix must not reach an early flush'
        );
      }
      assert.ok(lastTail(tails).endsWith(fragment));
    });
  });
});

describe('Runner: agent child environment', () => {
  it('strips the runner credentials from the agent child environment', async () => {
    const previous = new Map<string, string | undefined>();
    for (const key of [
      'RUNNER_TOKEN',
      'REGISTRATION_TOKEN',
      'RUNNER_SHARED_SECRET',
      'WEB_UI_AUTH_TOKEN',
      'AGYLITY_SECRET_KEY',
      'GH_TOKEN',
      'DISCORD_TOKEN',
      'NOTIFICATION_DESTINATIONS_JSON',
      'NOTIFICATION_WEBHOOK_URL',
      'WEBHOOK_SECRET',
      'WEBHOOK_CUSTOM_HEADERS',
      'ANTIGRAVITY_CSRF_TOKEN',
      'HARMLESS_SETTING',
    ]) {
      previous.set(key, process.env[key]);
    }
    process.env.RUNNER_TOKEN = 'agyr_run_secret';
    process.env.REGISTRATION_TOKEN = 'agyr_reg_secret';
    process.env.RUNNER_SHARED_SECRET = 'shared-secret';
    process.env.WEB_UI_AUTH_TOKEN = 'web-token';
    process.env.AGYLITY_SECRET_KEY = 'master-key';
    process.env.GH_TOKEN = 'ghp_legacy_shortcut';
    process.env.DISCORD_TOKEN = 'discord-bot-token';
    process.env.NOTIFICATION_DESTINATIONS_JSON = '[{"token":"secret"}]';
    process.env.NOTIFICATION_WEBHOOK_URL = 'https://hooks.example/secret';
    process.env.WEBHOOK_SECRET = 'webhook-secret';
    process.env.WEBHOOK_CUSTOM_HEADERS = '{"Authorization":"Bearer secret"}';
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-secret';
    process.env.HARMLESS_SETTING = 'keep-me';

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const spawn: SpawnFn = (_file, _args, opts) => {
      capturedEnv = opts.env;
      const child = createFakeChild(101);
      setImmediate(() => {
        child.stdout.emit('data', 'plain\n');
        child.emit('close', 0, null);
      });
      return child as unknown as ChildProcess;
    };

    try {
      await runStreamedCommand(
        'agy',
        ['run'],
        { cwd: 'checkout', timeoutMs: 0 },
        { spawn, log: quietLogger, killProcessTree: async () => {} }
      );
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    assert.ok(capturedEnv);
    assert.equal(capturedEnv.RUNNER_TOKEN, undefined);
    assert.equal(capturedEnv.REGISTRATION_TOKEN, undefined);
    assert.equal(capturedEnv.RUNNER_SHARED_SECRET, undefined);
    assert.equal(capturedEnv.WEB_UI_AUTH_TOKEN, undefined);
    assert.equal(capturedEnv.AGYLITY_SECRET_KEY, undefined);
    assert.equal(capturedEnv.GH_TOKEN, undefined);
    assert.equal(capturedEnv.DISCORD_TOKEN, undefined);
    assert.equal(capturedEnv.NOTIFICATION_DESTINATIONS_JSON, undefined);
    assert.equal(capturedEnv.NOTIFICATION_WEBHOOK_URL, undefined);
    assert.equal(capturedEnv.WEBHOOK_SECRET, undefined);
    assert.equal(capturedEnv.WEBHOOK_CUSTOM_HEADERS, undefined);
    assert.equal(capturedEnv.ANTIGRAVITY_CSRF_TOKEN, undefined);
    assert.equal(capturedEnv.GITHUB_TOKEN, '');
    assert.equal(capturedEnv.HARMLESS_SETTING, 'keep-me');
  });
});

describe('follow-up continuation branch and existing PR handling', () => {
  it('checks out origin/<continueBranch>, skips branch rename, and skips gh pr create when existingPrUrl is set', async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    let currentBranch = 'main';
    let ghPrCreateCalled = false;
    const targetBranch = 'agy/abc12345-original-feature';
    const existingPrUrl = 'https://github.com/org/repo/pull/42';

    const execFileFn: ExecFileAsyncFn = async (file, rawArgs) => {
      const args = stripRunnerGitConfig(rawArgs ?? []);
      calls.push({ file, args });
      if (file === 'git') {
        if (args[0] === 'status') return { stdout: '', stderr: '' };
        if (args[0] === 'fetch' || args.includes('fetch')) return { stdout: '', stderr: '' };
        if (args[0] === 'checkout' && args[1] === '-B') {
          currentBranch = args[2] ?? currentBranch;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'rev-parse' && args[2] === 'HEAD^{commit}') {
          return { stdout: 'base-sha-cont\n', stderr: '' };
        }
        if (args[0] === 'rev-parse' && args[2] === 'HEAD') {
          return { stdout: `${currentBranch}\n`, stderr: '' };
        }
        if (args[0] === 'ls-files') return { stdout: '', stderr: '' };
        if (args[0] === 'rev-list' && args[1] === '--count') {
          return { stdout: '1\n', stderr: '' };
        }
        if (args[0] === 'log' && args[1] === '-1') {
          return { stdout: 'Address review comments\n', stderr: '' };
        }
        if (
          args[0] === 'log' &&
          args.includes('--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B%x1e')
        ) {
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'branch' && args[1] === '-m') {
          throw new Error('branch rename must not run for continueBranch');
        }
        if (args.includes('push')) return { stdout: '', stderr: '' };
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'create') {
        ghPrCreateCalled = true;
        return { stdout: 'https://github.com/org/repo/pull/99\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const executor = new TaskExecutor({
      execFileFn,
      dirExistsFn: () => true,
      logger: quietLogger,
      prPolicy: 'all',
    });

    const task: SwarmTask = {
      id: 'followup-task-1',
      taskNumber: 12,
      title: 'Follow up: Original feature',
      tier: 'immediate',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      repositoryId: 'repo-1',
      repositoryName: 'repo-1',
      repositoryPath: '/tmp/repo-1',
      defaultBranch: 'main',
      prompt: 'Fix review comment in handler',
      requestedBy: 'web-ui',
      prPolicy: 'all',
      scheduleMode: 'immediate',
      requiredLabels: [],
      model: 'gemini-4-hydrogen',
      cascade: [{ model: 'gemini-4-hydrogen', effort: 'medium' }],
      poolGroup: 'gemini',
      effort: 'medium',
      allowOverage: false,
      pushBranch: true,
      autoCreatePr: true,
      continueBranch: targetBranch,
      existingPrUrl,
      status: 'executing',
      durationMs: 0,
    };

    const result = await executor.execute(task, { githubToken: 'ghp_test_token' });
    assert.equal(result.success, true);
    assert.equal(result.branchName, targetBranch);
    assert.equal(result.prUrl, existingPrUrl);
    assert.equal(ghPrCreateCalled, false);
    assert.ok(
      calls.some(
        (c) =>
          c.file === 'git' &&
          c.args.includes('fetch') &&
          c.args.includes(`+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`)
      ),
      'expected git fetch for continueBranch refspec'
    );
    assert.ok(
      calls.some(
        (c) =>
          c.file === 'git' &&
          c.args[0] === 'checkout' &&
          c.args[1] === '-B' &&
          c.args[2] === targetBranch &&
          c.args[3] === `origin/${targetBranch}`
      ),
      'expected checkout -B tracking origin/<continueBranch>'
    );
    assert.ok(
      calls.some(
        (c) => c.file === 'git' && c.args.includes('push') && c.args.includes(targetBranch)
      ),
      'expected push to target continueBranch'
    );
  });
});
