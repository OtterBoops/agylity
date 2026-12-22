import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../../src/logs/logger.js';
import type { ExecFileAsyncFn } from '../../src/sentry/discovery.js';
import { commitWorkingTree } from '../../src/runner/commit.js';

const quietLogger = createLogger({ sinks: [] });

interface ExecCall {
  file: string;
  args: string[];
}

type Handler = (call: ExecCall) => Promise<{ stdout: string; stderr: string }> | undefined;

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
