import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createLogger } from '../../src/logs/logger.js';
import { runStreamedCommand, type SpawnFn } from '../../src/runner/exec.js';
import { HEARTBEAT_TAIL_BYTES } from '../../src/shared/contracts.js';

const TOKEN = 'token-0123456789abcdef0123456789abcdef';
const TOKEN_PREFIX = TOKEN.slice(0, 5);

const quietLogger = createLogger({ sinks: [] });

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: () => boolean;
}

const createFakeChild = (pid: number): FakeChild => {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  return child;
};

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

      // Splitting the token across the window boundary is what a slice-first order leaks: only its
      // suffix survives the slice, so the whole-token replacement can no longer match.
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
