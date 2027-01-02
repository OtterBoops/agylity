import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import readline from 'node:readline';
import type { Logger } from '../logs/logger.js';
import { scrubCredentialEnv } from '../shared/childEnv.js';
import { errorMessage, isCliAuthFailure, LanguageServerError } from './errors.js';
import {
  aggregateUserQuotaSummary,
  RetrieveUserQuotaSummaryResponseSchema,
  type QuotaSnapshot,
} from './models.js';

export type SpawnAcpFn = (
  command: string,
  args: readonly string[],
  options: {
    stdio: ['pipe', 'pipe', 'pipe'];
    windowsHide: boolean;
    detached?: boolean;
    env: NodeJS.ProcessEnv;
  }
) => ChildProcess;

export interface AcpQuotaProbeOptions {
  agyBinPath: string;
  logger: Logger;
  timeoutMs?: number;
  cwd?: string;
  spawnFn?: SpawnAcpFn;
  commandAdvertiseWaitMs?: number;
}

export interface AcpUsageProbeDeps {
  getRemainingCredits: () => Promise<number | null>;
  logUnusableResetTimes: (entries: Array<{ bucketId: string; raw: unknown }>) => void;
  logQuotaStatus: (snapshots: QuotaSnapshot[]) => void;
  nowMs?: number;
}

interface ParsedAcpBucket {
  bucketId: string;
  displayName: string;
  window?: string;
  remainingFraction: number;
  resetTime?: string;
}

interface ParsedAcpGroup {
  displayName: string;
  buckets: ParsedAcpBucket[];
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_COMMAND_ADVERTISE_WAIT_MS = 1_500;
const CLOSE_RPC_TIMEOUT_MS = 1_000;
const STDERR_TAIL_LIMIT = 4_096;

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const LOCAL_RESET_RE = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?:\s+([^\s)]+))?$/;
const NUMERIC_OFFSET_RE = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i;

const slugify = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'bucket';

const inferWindow = (bucketName: string): string | undefined => {
  const lower = bucketName.toLowerCase();
  if (lower.includes('five hour') || lower.includes('5-hour') || /\b5h\b/.test(lower)) {
    return '5h';
  }
  if (lower.includes('weekly')) {
    return 'weekly';
  }
  return undefined;
};

/**
 * Parses a reset timestamp from `agy acp` `/usage` output into an ISO-8601 UTC string.
 * Go's `time.Local` honours `TZ=UTC` on Linux/macOS (emitting `UTC`), while Windows falls back
 * to the host timezone abbreviation (matching Node's local `Date` constructor on the same host).
 */
export const parseAcpResetTime = (raw: string | undefined): string => {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';

  if (ISO_TIMESTAMP_RE.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
  }

  const match = LOCAL_RESET_RE.exec(trimmed);
  if (!match) return '';

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const tz = match[6]?.trim() ?? '';

  if (
    !Number.isInteger(year) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59
  ) {
    return '';
  }

  if (tz === '' || /^(?:UTC|GMT|Z)$/i.test(tz)) {
    const epochMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    return Number.isFinite(epochMs) ? new Date(epochMs).toISOString() : '';
  }

  const offsetMatch = NUMERIC_OFFSET_RE.exec(tz);
  if (offsetMatch) {
    const sign = offsetMatch[1] === '+' ? 1 : -1;
    const offsetHours = Number(offsetMatch[2]);
    const offsetMinutes = Number(offsetMatch[3] ?? '0');
    const offsetMs = sign * (offsetHours * 60 + offsetMinutes) * 60_000;
    const epochMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0) - offsetMs;
    return Number.isFinite(epochMs) ? new Date(epochMs).toISOString() : '';
  }

  const localDate = new Date(year, month - 1, day, hour, minute, 0, 0);
  return Number.isFinite(localDate.getTime()) ? localDate.toISOString() : '';
};

const QUOTA_HEADING_RE = /^###\s+quota\b/i;
const SECTION_HEADING_RE = /^###\s+/;
const GROUP_LINE_RE = /^-\s+\*\*(.+?)\*\*\s*$/;
const BUCKET_LINE_RE = /^\s+-\s+(.+?):\s+(\d+(?:\.\d+)?)%(?:\s+\(resets\s+(.+?)\))?\s*$/i;

export const parseAcpUsageMarkdown = (markdown: string): ParsedAcpGroup[] => {
  const lines = markdown.split(/\r?\n/);
  let inQuotaSection = false;
  let currentGroup: ParsedAcpGroup | null = null;
  const groups: ParsedAcpGroup[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inQuotaSection) {
      if (QUOTA_HEADING_RE.test(trimmed)) {
        inQuotaSection = true;
      }
      continue;
    }

    if (SECTION_HEADING_RE.test(trimmed)) {
      break;
    }

    const groupMatch = GROUP_LINE_RE.exec(trimmed);
    if (groupMatch) {
      currentGroup = {
        displayName: groupMatch[1]!.trim(),
        buckets: [],
      };
      groups.push(currentGroup);
      continue;
    }

    if (!currentGroup) continue;

    const bucketMatch = BUCKET_LINE_RE.exec(line);
    if (!bucketMatch) continue;

    const displayName = bucketMatch[1]!.trim();
    const percent = Number(bucketMatch[2]);
    if (!Number.isFinite(percent)) continue;

    const window = inferWindow(displayName);
    const groupSlug = slugify(currentGroup.displayName);
    const bucketId = `${groupSlug}-${window ?? slugify(displayName)}`;
    const resetTime = parseAcpResetTime(bucketMatch[3]);

    currentGroup.buckets.push({
      bucketId,
      displayName,
      window,
      remainingFraction: Math.min(1, Math.max(0, percent / 100)),
      resetTime: resetTime || undefined,
    });
  }

  return groups.filter((group) => group.buckets.length > 0);
};

const defaultSpawnAcp: SpawnAcpFn = (command, args, options) => spawn(command, args, options);

/**
 * Persistent `agy acp` stdio session for low-overhead `/usage` polling.
 * Never sends `/usage` unless `available_commands_update` explicitly advertises `usage`, so an
 * older `agy` binary (< 1.5.31) cannot interpret `/usage` as a billable model prompt.
 */
export class AcpQuotaProbe {
  private readonly agyBinPath: string;
  private readonly logger: Logger;
  private readonly timeoutMs: number;
  private readonly cwd: string;
  private readonly spawnFn: SpawnAcpFn;
  private readonly commandAdvertiseWaitMs: number;

  private proc: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private sessionId: string | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private chunks: string[] = [];
  private stderrTail = '';
  private usageCommandAdvertised = false;
  private commandsReceived = false;
  private commandsWaiters: Array<() => void> = [];
  private unsupported = false;
  private startPromise: Promise<void> | null = null;
  private activeQuery: Promise<QuotaSnapshot[]> | null = null;

  constructor(options: AcpQuotaProbeOptions) {
    this.agyBinPath = options.agyBinPath;
    this.logger = options.logger;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cwd = options.cwd ?? tmpdir();
    this.spawnFn = options.spawnFn ?? defaultSpawnAcp;
    this.commandAdvertiseWaitMs =
      options.commandAdvertiseWaitMs ?? DEFAULT_COMMAND_ADVERTISE_WAIT_MS;
  }

  public isUnsupported(): boolean {
    return this.unsupported;
  }

  public async probe(deps: AcpUsageProbeDeps): Promise<QuotaSnapshot[]> {
    if (this.unsupported) {
      throw new LanguageServerError(
        'Antigravity ACP server does not advertise /usage',
        'ACP_USAGE_UNSUPPORTED'
      );
    }

    if (this.activeQuery) {
      return this.activeQuery;
    }

    const run = this.executeProbe(deps);
    this.activeQuery = run;
    try {
      return await run;
    } finally {
      if (this.activeQuery === run) {
        this.activeQuery = null;
      }
    }
  }

  private async executeProbe(deps: AcpUsageProbeDeps): Promise<QuotaSnapshot[]> {
    const startedAt = Date.now();
    await this.ensureReady();

    this.chunks = [];
    let rpcResult: unknown;
    try {
      rpcResult = await this.sendRequest(
        'session/prompt',
        {
          sessionId: this.sessionId,
          prompt: [{ type: 'text', text: '/usage' }],
        },
        this.timeoutMs
      );
    } catch (err: unknown) {
      this.teardownProcess('ACP /usage request failed');
      throw err;
    }

    const rpcError = (rpcResult as { error?: { message?: string } } | undefined)?.error;
    if (rpcError) {
      const message = rpcError.message ?? 'Unknown ACP /usage error';
      this.teardownProcess(`ACP /usage RPC error: ${message}`);
      throw new LanguageServerError(message, 'ACP_USAGE_ERROR');
    }

    const text = this.chunks.join('');
    if (isCliAuthFailure(text)) {
      this.teardownProcess('ACP /usage reported unauthenticated session');
      throw new LanguageServerError(text.trim(), 'AUTH_REQUIRED');
    }

    const groups = parseAcpUsageMarkdown(text);
    if (groups.length === 0) {
      throw new LanguageServerError(
        'Antigravity ACP /usage returned no quota pools',
        'ACP_USAGE_ERROR'
      );
    }

    const remainingCredits = await deps.getRemainingCredits();
    const transformed = {
      response: {
        groups,
      },
    };

    deps.logUnusableResetTimes(
      groups.flatMap((group) =>
        group.buckets.map((bucket) => ({
          bucketId: bucket.bucketId,
          raw: bucket.resetTime,
        }))
      )
    );

    const parsed = RetrieveUserQuotaSummaryResponseSchema.safeParse(transformed);
    if (parsed.success) {
      const snapshots = aggregateUserQuotaSummary(parsed.data, deps.nowMs ?? Date.now(), {
        remainingCredits,
      });
      if (snapshots.length > 0) {
        this.logger.debug('ACP /usage probe succeeded in %dms', Date.now() - startedAt);
        deps.logQuotaStatus(snapshots);
        return snapshots;
      }
    }

    throw new LanguageServerError(
      'Antigravity ACP /usage returned no quota pools',
      'ACP_USAGE_ERROR'
    );
  }

  private async ensureReady(): Promise<void> {
    if (this.proc && this.sessionId && this.usageCommandAdvertised) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    const start = this.startSession();
    this.startPromise = start;
    try {
      await start;
    } finally {
      if (this.startPromise === start) {
        this.startPromise = null;
      }
    }
  }

  private async startSession(): Promise<void> {
    this.teardownProcess('Starting fresh ACP session');

    const startedAt = Date.now();
    const proc = this.spawnFn(this.agyBinPath, ['acp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: {
        ...scrubCredentialEnv(process.env),
        TZ: 'UTC',
        ...(process.platform === 'win32' ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {}),
      },
    });

    if (!proc.stdin || !proc.stdout) {
      proc.kill();
      throw new LanguageServerError('ACP process missing stdio pipes', 'ACP_START_ERROR');
    }

    proc.stdin.on('error', (err) => {
      if (this.proc === proc) {
        this.teardownProcess(`ACP stdin error: ${err.message}`, err, proc);
      }
    });

    this.proc = proc;
    this.stderrTail = '';
    this.usageCommandAdvertised = false;
    this.commandsReceived = false;
    this.sessionId = null;

    const rl = readline.createInterface({ input: proc.stdout });
    this.rl = rl;

    rl.on('line', (line) => this.handleStdoutLine(line));

    proc.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_LIMIT);
    });

    proc.on('error', (err) => {
      if (this.proc === proc) {
        this.teardownProcess(`ACP process error: ${err.message}`, err);
      }
    });

    proc.on('exit', (code, signal) => {
      if (this.proc === proc) {
        const detail = this.stderrTail.trim();
        const reason = `ACP process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`;
        this.teardownProcess(reason);
      }
    });

    try {
      const init = (await this.sendRequest(
        'initialize',
        { protocolVersion: 1, clientCapabilities: {} },
        this.timeoutMs
      )) as { result?: unknown; error?: { message?: string } };
      if (init?.error) {
        throw new LanguageServerError(
          init.error.message ?? 'ACP initialize failed',
          'ACP_START_ERROR'
        );
      }

      const sess = (await this.sendRequest(
        'session/new',
        { cwd: this.cwd, mcpServers: [] },
        this.timeoutMs
      )) as { result?: { sessionId?: string }; error?: { message?: string } };
      if (sess?.error || !sess?.result?.sessionId) {
        throw new LanguageServerError(
          sess?.error?.message ?? 'ACP session/new returned no sessionId',
          'ACP_START_ERROR'
        );
      }

      this.sessionId = sess.result.sessionId;

      if (!this.commandsReceived) {
        await this.waitForCommandsUpdate();
      }

      if (!this.commandsReceived) {
        this.teardownProcess(
          'ACP server did not advertise commands during startup',
          undefined,
          proc
        );
        throw new LanguageServerError(
          'Antigravity ACP server did not advertise commands during startup',
          'ACP_START_ERROR'
        );
      }

      if (!this.usageCommandAdvertised) {
        this.unsupported = true;
        this.teardownProcess('ACP server does not advertise /usage command', undefined, proc);
        throw new LanguageServerError(
          'Antigravity ACP server does not advertise /usage',
          'ACP_USAGE_UNSUPPORTED'
        );
      }

      this.logger.info('Persistent agy acp quota session ready in %dms', Date.now() - startedAt);
    } catch (err: unknown) {
      this.teardownProcess(`ACP startup failed: ${errorMessage(err)}`);
      throw err;
    }
  }

  private waitForCommandsUpdate(): Promise<void> {
    if (this.commandsReceived) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        const idx = this.commandsWaiters.indexOf(done);
        if (idx !== -1) this.commandsWaiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(done, this.commandAdvertiseWaitMs);
      this.commandsWaiters.push(done);
    });
  }

  private flushCommandWaiters(): void {
    const waiters = this.commandsWaiters.splice(0, this.commandsWaiters.length);
    for (const wake of waiters) wake();
  }

  private handleStdoutLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
      return;
    }

    if (msg.method === 'session/update') {
      const params = msg.params as {
        update?: {
          sessionUpdate?: string;
          content?: { type?: string; text?: string };
          availableCommands?: Array<{ name?: string }>;
        };
      };
      const update = params?.update;
      if (!update) return;

      if (update.sessionUpdate === 'available_commands_update') {
        this.commandsReceived = true;
        this.usageCommandAdvertised =
          Array.isArray(update.availableCommands) &&
          update.availableCommands.some((cmd) => cmd?.name === 'usage');
        this.flushCommandWaiters();
        return;
      }

      if (
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content?.type === 'text' &&
        typeof update.content.text === 'string'
      ) {
        this.chunks.push(update.content.text);
      }
    }
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.killed) {
      return Promise.reject(new LanguageServerError('ACP process is not running', 'ACP_CLOSED'));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new LanguageServerError(`ACP ${method} timed out after ${timeoutMs}ms`, 'ACP_TIMEOUT')
        );
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      proc.stdin!.write(payload, (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            reject(err);
          }
        }
      });
    });
  }

  private teardownProcess(reason: string, cause?: Error, targetProc?: ChildProcess | null): void {
    const proc = this.proc;
    if (targetProc !== undefined && proc !== targetProc) {
      return;
    }
    const rl = this.rl;
    this.proc = null;
    this.rl = null;
    this.sessionId = null;
    this.usageCommandAdvertised = false;
    this.commandsReceived = false;
    this.flushCommandWaiters();

    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(cause ?? new LanguageServerError(reason, 'ACP_CLOSED'));
      this.pending.delete(id);
    }

    if (rl) {
      rl.close();
    }
    if (proc) {
      try {
        proc.stdin?.end();
      } catch {}
      try {
        if (!proc.killed && proc.exitCode === null) {
          if (proc.pid && process.platform === 'win32') {
            const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            });
            killer.on('error', () => {
              try {
                proc.kill();
              } catch {}
            });
          } else if (proc.pid && process.platform !== 'win32') {
            try {
              process.kill(-proc.pid, 'SIGTERM');
            } catch {
              proc.kill();
            }
          } else {
            proc.kill();
          }
        }
      } catch {}
    }
  }

  public async close(): Promise<void> {
    // Clearing unsupported lets the next probe re-check capabilities after an `agy update`.
    this.unsupported = false;

    const proc = this.proc;
    const sessionId = this.sessionId;
    if (proc && sessionId && !proc.killed && proc.exitCode === null) {
      try {
        await this.sendRequest('session/close', { sessionId }, CLOSE_RPC_TIMEOUT_MS);
      } catch {}
    }
    this.teardownProcess('ACP quota session closed', undefined, proc);
  }
}
