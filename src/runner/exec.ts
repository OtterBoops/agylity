import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import type { Logger } from '../logs/logger.js';
import type { ExecFileAsyncFn } from '../sentry/discovery.js';
import { HEARTBEAT_TAIL_BYTES } from '../shared/contracts.js';
import { tailWindow } from '../shared/text.js';
import { AgyStreamFormatter } from './agyStream.js';
import { gitSecretCandidates, redactGitSecrets } from './git.js';
import { scrubCredentialEnv } from '../shared/childEnv.js';
export type SpawnFn = (
  file: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess;

export interface ExecDeps {
  spawn: SpawnFn;
  log: Logger;
  killProcessTree: (pid: number) => Promise<void>;
}

export const STREAM_EMIT_INTERVAL_MS = 1000;
export const STREAM_EMIT_BYTES = 4096;
export const STREAM_MAX_BUFFER = 1024 * 1024;
export const KILL_GRACE_MS = 2000;
export const KILL_POLL_MS = 100;

export class BoundedOutputBuffer {
  private chunks: string[] = [];
  private head = 0;
  private retained = 0;
  private dropped = 0;
  private readonly cap: number;

  constructor(cap: number = STREAM_MAX_BUFFER) {
    this.cap = Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : STREAM_MAX_BUFFER;
  }

  push(text: string): void {
    if (!text) return;
    if (this.cap === 0) {
      this.dropped += text.length;
      return;
    }
    this.chunks.push(text);
    this.retained += text.length;
    while (this.retained > this.cap && this.head < this.chunks.length) {
      const excess = this.retained - this.cap;
      const first = this.chunks[this.head]!;
      if (first.length <= excess) {
        this.head += 1;
        this.retained -= first.length;
        this.dropped += first.length;
        continue;
      }
      let cut = excess;
      if (cut > 0 && cut < first.length) {
        const code = first.charCodeAt(cut);
        if (code >= 0xdc00 && code <= 0xdfff) cut += 1;
      }
      if (cut >= first.length) {
        this.head += 1;
        this.retained -= first.length;
        this.dropped += first.length;
      } else {
        this.chunks[this.head] = first.slice(cut);
        this.retained -= cut;
        this.dropped += cut;
      }
      break;
    }
    // A surrogate pair split across chunks leaves a lone low surrogate at the new head.
    if (this.dropped > 0 && this.head < this.chunks.length) {
      const lead = this.chunks[this.head]!;
      const code = lead.charCodeAt(0);
      if (code >= 0xdc00 && code <= 0xdfff) {
        if (lead.length === 1) {
          this.head += 1;
        } else {
          this.chunks[this.head] = lead.slice(1);
        }
        this.retained -= 1;
        this.dropped += 1;
      }
    }
    if (this.head >= 64 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  toString(): string {
    const kept = this.head === 0 ? this.chunks.join('') : this.chunks.slice(this.head).join('');
    if (this.dropped === 0) return kept;
    return `[truncated ${this.dropped} characters]\n${kept}`;
  }
}

export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export const combineOutput = (stdout?: string, stderr?: string): string =>
  [stdout?.trim(), stderr?.trim()].filter(Boolean).join('\n');

export const commandError = (
  message: string,
  detail: { stdout?: string; stderr?: string; code?: number | null; signal?: string | null } = {}
): Error => Object.assign(new Error(message), detail);

// The child is a group leader, so its whole process group dies with it, `sh -c` grandchildren too.
export const defaultKillProcessTree = async (pid: number): Promise<void> => {
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      try {
        const killer = nodeSpawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.once('close', () => resolve());
        killer.once('error', () => resolve());
      } catch {
        resolve();
      }
    });
    return;
  }

  const groupAlive = (): boolean => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const signalGroup = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {}
  };

  if (!groupAlive()) return;
  signalGroup('SIGTERM');
  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline) {
    await delay(KILL_POLL_MS);
    if (!groupAlive()) return;
  }
  signalGroup('SIGKILL');
};

export const spawnFromExecFileFn =
  (execFileFn: ExecFileAsyncFn): SpawnFn =>
  (file, args, options) => {
    const child = new EventEmitter() as unknown as ChildProcess;
    const stdoutStream = new EventEmitter();
    const stderrStream = new EventEmitter();
    Object.assign(child, {
      pid: undefined,
      stdout: stdoutStream,
      stderr: stderrStream,
      kill: () => true,
    });

    const emitChunk = (stream: EventEmitter, chunk: unknown): void => {
      if (typeof chunk === 'string' && chunk !== '') stream.emit('data', chunk);
    };

    void execFileFn(file, [...args], {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout,
      windowsHide: options.windowsHide,
    })
      .then(({ stdout, stderr }) => {
        emitChunk(stdoutStream, stdout);
        emitChunk(stderrStream, stderr);
        child.emit('close', 0, null);
      })
      .catch((err: any) => {
        emitChunk(stdoutStream, err?.stdout);
        emitChunk(stderrStream, err?.stderr);
        child.emit('close', typeof err?.code === 'number' ? err.code : 1, null);
      });

    return child;
  };

export const killTree = async (child: ChildProcess, deps: ExecDeps): Promise<void> => {
  const pid = child.pid;
  if (!pid) return;
  try {
    await deps.killProcessTree(pid);
  } catch (err: any) {
    deps.log.debug('Failed to kill process tree %s: %s', pid, err?.message ?? err);
  }
};

export const runStreamedCommand = async (
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal | undefined;
    onOutput?: ((tail: string) => void) | undefined;
    redactTokens?: readonly (string | undefined)[] | undefined;
    streamFormatter?: AgyStreamFormatter | undefined;
    maxBuffer?: number | undefined;
  },
  deps: ExecDeps
): Promise<{ stdout: string; stderr: string }> => {
  const signal = options.signal;
  const redactTokens = options.redactTokens ?? [];
  const secretCandidates = gitSecretCandidates(redactTokens);
  const longestCandidateLength = secretCandidates.reduce(
    (longest, candidate) => Math.max(longest, candidate.length),
    0
  );
  if (signal?.aborted) {
    throw commandError(`Command aborted before start: ${file}`);
  }

  const maxBuffer = options.maxBuffer ?? STREAM_MAX_BUFFER;
  const stdoutBuffer = new BoundedOutputBuffer(maxBuffer);
  const stderrBuffer = new BoundedOutputBuffer(maxBuffer);
  let rawTail = '';
  let tail = '';
  let holdingBack = true;
  let pendingEmit = 0;
  let lastEmitMs = Date.now();

  let child: ChildProcess;
  try {
    child = deps.spawn(file, args, {
      cwd: options.cwd,
      env: {
        ...scrubCredentialEnv(process.env),
        // No child of the runner may inherit a credential; the lease is passed explicitly.
        GITHUB_TOKEN: '',
        ...options.env,
        // Windows only: agy's update check flashes a console window there.
        ...(process.platform === 'win32' ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  } catch (err: any) {
    throw commandError(`Failed to start ${file}: ${err?.message ?? err}`);
  }

  return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killPromise: Promise<void> | null = null;

    const ensureKilled = (): Promise<void> => {
      killPromise ??= killTree(child, deps);
      return killPromise;
    };

    // A live stream withholds the longest trailing proper prefix of a secret: the next chunk can
    // still complete it, and a fragment already handed to a heartbeat can no longer be matched.
    const heldBackLength = (raw: string): number => {
      let held = 0;
      for (const candidate of secretCandidates) {
        for (let length = Math.min(candidate.length - 1, raw.length); length > held; length -= 1) {
          if (raw.endsWith(candidate.slice(0, length))) {
            held = length;
            break;
          }
        }
      }
      return held;
    };

    // Redaction reads the wider raw window and the display slice comes after it, so a token longer
    // than the window survives in one piece long enough to be matched.
    const renderTail = (): string => {
      const held = holdingBack ? heldBackLength(rawTail) : 0;
      const visible = held > 0 ? rawTail.slice(0, rawTail.length - held) : rawTail;
      return tailWindow(redactGitSecrets(visible, redactTokens), HEARTBEAT_TAIL_BYTES);
    };

    const appendDisplay = (display: string): void => {
      if (!display) return;
      rawTail = tailWindow(rawTail + display, HEARTBEAT_TAIL_BYTES + longestCandidateLength);
      tail = renderTail();
      pendingEmit += display.length;
    };

    const flushOutput = (): void => {
      if (!options.onOutput || pendingEmit <= 0) return;
      pendingEmit = 0;
      try {
        options.onOutput(tail);
      } catch {
        // A dead heartbeat must not fail the run.
      }
    };

    const cleanup = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let decodersFlushed = false;

    const flushDecoders = (): void => {
      if (decodersFlushed) return;
      decodersFlushed = true;
      // The stream is done, so no later chunk can complete a withheld prefix: release it, and count
      // it so a heartbeat that already flushed this window still carries the remainder.
      const released = heldBackLength(rawTail);
      holdingBack = false;
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail) {
        stdoutBuffer.push(stdoutTail);
        appendDisplay(
          options.streamFormatter ? options.streamFormatter.feed(stdoutTail) : stdoutTail
        );
      }
      appendDisplay(options.streamFormatter?.flush() ?? '');
      const stderrTail = stderrDecoder.end();
      if (stderrTail) {
        stderrBuffer.push(stderrTail);
        appendDisplay(stderrTail);
      }
      tail = renderTail();
      pendingEmit += released;
    };

    const settle = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      flushDecoders();
      flushOutput();
      const stdout = stdoutBuffer.toString();
      const stderr = stderrBuffer.toString();
      const skipWindowsReap =
        process.platform === 'win32' &&
        deps.killProcessTree === defaultKillProcessTree &&
        !timedOut &&
        !aborted &&
        child.exitCode !== null;
      // On POSIX the child is a group leader even on a clean exit, so descendants left in its group
      // are reaped. On Windows, spawning taskkill after a clean exit adds overhead and risks PID reuse.
      const reap = skipWindowsReap ? Promise.resolve() : ensureKilled();
      void reap.then(() => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
    };

    const appendChunk = (
      chunk: unknown,
      sink: BoundedOutputBuffer,
      decoder: StringDecoder
    ): void => {
      const text =
        typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? decoder.write(chunk) : '';
      if (!text) return;
      sink.push(text);
      const display =
        sink === stdoutBuffer && options.streamFormatter
          ? options.streamFormatter.feed(text)
          : text;
      appendDisplay(display);
      const now = Date.now();
      if (
        options.onOutput &&
        (pendingEmit >= STREAM_EMIT_BYTES || now - lastEmitMs >= STREAM_EMIT_INTERVAL_MS)
      ) {
        lastEmitMs = now;
        flushOutput();
      }
    };

    // A forced stop must reap the tree before the error reaches the caller, so both paths wait on it.
    const killAndSettle = (error: Error): void => {
      void ensureKilled().then(() => settle(error));
    };

    const onAbort = (): void => {
      aborted = true;
      flushDecoders();
      killAndSettle(
        commandError(`Command aborted: ${file} was killed after the abort signal fired`, {
          stdout: stdoutBuffer.toString(),
          stderr: stderrBuffer.toString(),
          signal: 'SIGKILL',
        })
      );
    };

    // A non-positive budget means no timeout: setTimeout(0) would kill the child on the next tick.
    const requestedTimeoutMs = Number(options.timeoutMs);
    const timeoutMs =
      Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0 ? requestedTimeoutMs : 0;
    const timeoutTimer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            flushDecoders();
            killAndSettle(
              commandError(`Command timed out after ${timeoutMs}ms: ${file}`, {
                stdout: stdoutBuffer.toString(),
                stderr: stderrBuffer.toString(),
                code: null,
                signal: 'SIGKILL',
              })
            );
          }, timeoutMs)
        : null;

    child.stdout?.on('data', (chunk: Buffer | string) =>
      appendChunk(chunk, stdoutBuffer, stdoutDecoder)
    );
    child.stderr?.on('data', (chunk: Buffer | string) =>
      appendChunk(chunk, stderrBuffer, stderrDecoder)
    );

    child.once('error', (err: Error) => {
      settle(commandError(`Failed to run ${file}: ${err.message}`));
    });

    child.once('close', (code: number | null, closeSignal: NodeJS.Signals | null) => {
      if (aborted) return;
      if (timedOut) return;
      flushDecoders();
      const stdout = stdoutBuffer.toString();
      const stderr = stderrBuffer.toString();
      if (code === 0) {
        settle(null);
        return;
      }
      const detail = tailWindow(stderr.trim() || stdout.trim(), 4000);
      settle(
        commandError(
          `Command failed: ${file} (exit ${code ?? closeSignal ?? 'unknown'})${detail ? `\n${detail}` : ''}`,
          { stdout, stderr, code, signal: closeSignal }
        )
      );
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    // An abort that landed between the entry check and this listener would otherwise never be seen.
    if (signal?.aborted) onAbort();
  });
};
