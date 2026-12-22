import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { makeTempDir } from '../e2e/harness/index.js';
import { createLogger } from '../../src/logs/logger.js';
import { AppDatabase } from '../../src/storage/db.js';
import { TaskQueue, type SwarmTask } from '../../src/coordinator/queue.js';
import { defaultExecFileAsync, type ExecFileAsyncFn } from '../../src/sentry/discovery.js';
import { commitWorkingTree } from '../../src/runner/commit.js';
import { discardBranch, discardWorkingTree, pushTaskBranch } from '../../src/runner/publish.js';
import { ensureRepository } from '../../src/runner/repository.js';
import { runStreamedCommand, type SpawnFn } from '../../src/runner/exec.js';
import { RemoteSwarmRunner } from '../../src/runner/remote.js';
import { TaskExecutor } from '../../src/runner/executor.js';
import { buildContinuationBranchName } from '../../src/runner/policy.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

const quietLogger = createLogger({ minLevel: 'error' });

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

const runnerConfigValues = (args: readonly string[]): Set<string> => {
  const values = new Set<string>();
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === '-c') values.add(String(args[index + 1]));
  }
  return values;
};

type ExecResult = { stdout: string; stderr: string };
type ExecOptions = Parameters<typeof defaultExecFileAsync>[2];

const createStatefulExec = (
  handler: (
    file: string,
    args: readonly string[],
    opts?: ExecOptions
  ) => Promise<ExecResult> | ExecResult
): ExecFileAsyncFn => {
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

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: () => boolean;
}

interface SpawnCall {
  file: string;
  args: readonly string[];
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

const recordSpawn = (
  onSpawn?: (call: SpawnCall, index: number) => void
): {
  spawnFn: SpawnFn;
  calls: SpawnCall[];
} => {
  const calls: SpawnCall[] = [];
  const spawnFn: SpawnFn = (file, args) => {
    const child = createFakeChild(9000 + calls.length);
    const call: SpawnCall = { file, args: [...args], child };
    calls.push(call);
    onSpawn?.(call, calls.length - 1);
    return child as unknown as ChildProcess;
  };
  return { spawnFn, calls };
};

const finishChild = (child: FakeChild, code: number, stdout = ''): void => {
  setImmediate(() => {
    if (stdout) child.stdout.emit('data', stdout);
    child.emit('close', code, null);
  });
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

const waitForCondition = async (predicate: () => boolean, label: string): Promise<void> => {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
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
    const { dir, cleanup } = makeTempDir('runner_hardening_hooks_');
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

    try {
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
    } finally {
      cleanup();
    }
  });
});

describe('Runner hardening: base pinning and branch isolation', () => {
  it('fails the run when the base branch cannot be checked out', async () => {
    const { dir, cleanup } = makeTempDir('runner_hardening_base_checkout_');
    const { task, db } = enqueueTask(dir);
    const { spawnFn, calls } = recordSpawn((call) => finishChild(call.child, 0, 'done\n'));
    const execFile = createStatefulExec(async (file, args) => {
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
      cleanup();
    }
  });

  it('still runs when only the fast-forward pull fails', async () => {
    const { dir, cleanup } = makeTempDir('runner_hardening_pull_');
    const { task, db } = enqueueTask(dir);
    const { spawnFn, calls } = recordSpawn((call) => finishChild(call.child, 0, 'done\n'));
    const execFile = createStatefulExec(async (file, args) => {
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
      cleanup();
    }
  });

  it('pins the resolved base SHA across commit, attribution and docs_only guards', async () => {
    const { dir, cleanup } = makeTempDir('runner_hardening_base_sha_');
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
      cleanup();
    }
  });

  it('refuses to commit when HEAD no longer equals the task branch', async () => {
    const { dir, cleanup } = makeTempDir('runner_hardening_head_');
    const { task, db } = enqueueTask(dir);
    const { spawnFn } = recordSpawn((call) => finishChild(call.child, 0, 'done\n'));
    const gitCalls: string[][] = [];
    const execFile = createStatefulExec(async (file, args) => {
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
      cleanup();
    }
  });

  it('keeps the renamed branch name when the rename command errors after succeeding', async () => {
    const { dir, cleanup } = makeTempDir('runner_hardening_rename_');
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
      cleanup();
    }
  });

  it('retries a transient GitHub identity lookup failure on the next run', async () => {
    const { dir, cleanup } = makeTempDir('runner_hardening_identity_');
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
    const execFile = createStatefulExec(async (file, args, opts) => {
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
      const second = await executor.execute(task, { githubToken: 'ghp_identity_cache_token_123' });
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
      cleanup();
    }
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
    const { dir, cleanup } = makeTempDir('runner_hardening_clone_');
    try {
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
    } finally {
      cleanup();
    }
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
    const { dir, cleanup } = makeTempDir('runner_hardening_exec_reject_');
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
      cleanup();
    }
  });

  it('retries a busy-skipped scheduled update shortly instead of waiting a full interval', async () => {
    const { dir, cleanup } = makeTempDir('runner_hardening_update_retry_');
    const { task, db } = enqueueTask(dir);
    const stub = await startStubServer({ task });
    let releaseTask = (): void => {};
    const taskGate = new Promise<void>((resolve) => {
      releaseTask = resolve;
    });
    let taskStarted = false;
    const updates: string[] = [];
    const runner = new RemoteSwarmRunner({
      coordinatorUrl: stub.baseUrl,
      runnerToken: 'agyr_run_test',
      runnerStatePath: path.join(dir, 'runner.json'),
      idlePollIntervalMs: 10,
      agyUpdateIntervalHours: 20 / 3_600_000,
      executor: {
        execute: async () => {
          taskStarted = true;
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
          return { before: null, after: null, updated: false };
        },
      },
      execFileFn: async () => ({ stdout: '', stderr: '' }),
      logger: quietLogger,
    });

    let run: Promise<void> | null = null;
    try {
      run = runner.start();
      await waitForCondition(() => taskStarted, 'task to start');
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.deepEqual(updates, [], 'the update must not run while a task owns the binary');
      releaseTask();
      await waitForCondition(() => updates.length > 0, 'scheduled update retry');
      assert.deepEqual(updates, ['update']);
      runner.stop();
      await run;
    } finally {
      releaseTask();
      runner.stop();
      if (run) await run;
      await stub.close();
      db.close();
      cleanup();
    }
  });
});
