import { existsSync } from 'node:fs';
import ky from 'ky';
import { logger, type Logger } from '../logs/logger.js';
import { defaultExecFileAsync, discoverLocalLanguageServer } from './discovery.js';
import {
  aggregateQuotaPools,
  aggregateUserQuotaSummary,
  deriveOverageEnabled,
  GetUserStatusResponseSchema,
  isValidResetTime,
  LanguageServerResponseSchema,
  RetrieveUserQuotaSummaryResponseSchema,
  type QuotaClient as IQuotaClient,
  type QuotaSnapshot,
} from './models.js';

export class LanguageServerError extends Error {
  public readonly code: string;
  public readonly cause?: unknown;

  constructor(message: string, code: string = 'LANGUAGE_SERVER_ERROR', cause?: unknown) {
    super(message);
    this.name = 'LanguageServerError';
    this.code = code;
    this.cause = cause;
  }
}

export const extractCliJsonPayload = (stdout: string): unknown => {
  const trimmed = stdout.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new SyntaxError('No valid JSON object found in CLI output');
  }
};

export interface ConnectRpcQuotaClientOptions {
  endpointUrl?: string;
  host?: string;
  port?: number;
  csrfToken?: string;
  timeoutMs?: number;
  fallbackPorts?: number[];
  agyBinPath?: string;
  enableCli?: boolean;
  enableProcessDiscovery?: boolean;
  overageEnabledProvider?: () => boolean;
  minRefreshIntervalMs?: number;
  logger?: Logger;
  fetchFn?: typeof fetch;
  execFileFn?: (
    file: string,
    args: readonly string[],
    options: Record<string, unknown>
  ) => Promise<{ stdout: string; stderr: string }>;
}

const RPC_PATH = '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData';
export const QUOTA_SUMMARY_RPC_PATH =
  '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
export const USER_STATUS_RPC_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const streamText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return '';
};

const errorText = (err: unknown): string => {
  const record = err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
  const message =
    err instanceof Error ? err.message : streamText(record?.message) || errorMessage(err);
  return [message, streamText(record?.stderr), streamText(record?.stdout)].join('\n').toLowerCase();
};

const isConnectionRefused = (err: unknown): boolean => {
  if (!err) return false;
  const msg = errorText(err);
  return (
    msg.includes('econnrefused') ||
    msg.includes('ehostunreach') ||
    msg.includes('enotfound') ||
    msg.includes('connection refused') ||
    msg.includes('failed due to a network error')
  );
};

export const isCliAuthFailure = (err: unknown): boolean => {
  if (!err) return false;
  const msg = errorText(err);
  return (
    msg.includes('please sign in') ||
    msg.includes('launch the cli without arguments to sign in') ||
    msg.includes('not signed in') ||
    msg.includes('not logged in') ||
    msg.includes('unauthenticated') ||
    msg.includes('auth login')
  );
};

const buildCliAuthErrorMessage = (): string => {
  const isContainer =
    process.env.DATA_DIR === '/app/data' ||
    Boolean(process.env.DATABASE_PATH?.startsWith('/app/')) ||
    (process.platform === 'linux' && existsSync('/.dockerenv'));

  if (isContainer) {
    return (
      'Antigravity CLI is not authenticated in this container.\n' +
      'Run the following command to sign in: docker exec -it agylity agy'
    );
  }

  return 'Antigravity CLI is not authenticated. Launch `agy` in your terminal to sign in.';
};

const parseLoopbackPort = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined;
};

export class ConnectRpcQuotaClient implements IQuotaClient {
  private static readonly CREDITS_TTL_MS = 5 * 60 * 1000;
  private static readonly AUTH_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
  private static readonly PROBE_FAILURE_COOLDOWN_MS = 10 * 1000;
  private endpointUrl?: string;
  private host: string;
  private port: number;
  private csrfToken: string;
  private timeoutMs: number;
  private fallbackPorts: number[];
  private agyBinPath: string;
  private enableCli: boolean;
  private enableProcessDiscovery: boolean;
  private hasExplicitRpcTarget: boolean;
  private hasExplicitEndpointUrl: boolean;
  private hasExplicitPort: boolean;
  private hasExplicitCsrfToken: boolean;
  private isCreditsProbing: boolean = false;
  private overageEnabledProvider?: () => boolean;
  private lastKnownSnapshots: QuotaSnapshot[] = [];
  private lastLoggedQuotaSignature?: string;
  private lastUnusableResetSignature?: string;
  private minRefreshIntervalMs: number;
  private lastFetchedAt: number = 0;
  private inFlightFetch: Promise<QuotaSnapshot[]> | null = null;
  private activeProvider: 'rpc' | 'cli' | 'unknown' = 'unknown';
  private lastProbeSource: 'connect_rpc' | 'cli' = 'connect_rpc';
  private nextRpcProbeAt: number = 0;
  private authBlockedUntil: number = 0;
  private lastAuthErrorMessage?: string;
  private lastProbeError?: Error;
  private lastFailedAt: number = 0;
  private fetchFn?: typeof fetch;
  private logger: Logger;
  private cachedRemainingCredits: number | null = null;
  private lastCreditsProbeAt: number = 0;
  private execFileFn: (
    file: string,
    args: readonly string[],
    options: Record<string, unknown>
  ) => Promise<{ stdout: string; stderr: string }>;

  constructor(options: ConnectRpcQuotaClientOptions = {}) {
    this.logger = options.logger ?? logger.child('sentry');
    this.endpointUrl = options.endpointUrl ?? process.env.ANTIGRAVITY_ENDPOINT_URL;
    this.host = options.host ?? '127.0.0.1';
    const envPort = process.env.ANTIGRAVITY_LS_PORT;
    const parsedEnvPort = parseLoopbackPort(envPort);
    if (envPort && parsedEnvPort === undefined) {
      this.logger.warn('Ignoring invalid ANTIGRAVITY_LS_PORT=%s; probing 60643 instead', envPort);
    }
    this.port = options.port ?? parsedEnvPort ?? 60643;
    this.csrfToken = options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '';
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.fallbackPorts =
      options.fallbackPorts ?? (this.port === 60643 ? [60643, 60642] : [this.port, 60643, 60642]);
    this.agyBinPath =
      options.agyBinPath ?? process.env.REMOTE_AGY_BIN_PATH ?? process.env.AGY_BIN_PATH ?? 'agy';
    this.enableCli = options.enableCli ?? true;
    this.enableProcessDiscovery = options.enableProcessDiscovery ?? true;
    this.hasExplicitEndpointUrl = Boolean(this.endpointUrl && this.endpointUrl.trim() !== '');
    this.hasExplicitPort = options.port !== undefined || parsedEnvPort !== undefined;
    this.hasExplicitCsrfToken = Boolean(this.csrfToken && this.csrfToken.trim() !== '');
    this.hasExplicitRpcTarget = this.hasExplicitEndpointUrl || this.hasExplicitPort;
    this.overageEnabledProvider = options.overageEnabledProvider;
    this.minRefreshIntervalMs = options.minRefreshIntervalMs ?? 3000;
    this.fetchFn = options.fetchFn;
    this.execFileFn = options.execFileFn ?? (defaultExecFileAsync as any);
  }

  async fetchQuota(force = false): Promise<QuotaSnapshot[]> {
    if (force) {
      this.clearFailureState();
    } else {
      this.throwIfCoolingDown();
      if (this.hasFreshCache()) {
        this.logger.debug(
          'Quota cache hit: serving %d snapshot(s) %dms old',
          this.lastKnownSnapshots.length,
          Date.now() - this.lastFetchedAt
        );
        return this.lastKnownSnapshots;
      }
    }

    // Everyone who arrives while a probe is running rides that one, so a burst of HTTP, Discord and
    // timer callers cannot spawn a parallel `agy` process each. A forced call still needs its own
    // fresh probe, so it waits for the in-flight one to settle instead of returning stale data.
    if (this.inFlightFetch) {
      if (!force) {
        this.logger.debug('Quota probe already in flight; coalescing onto the shared probe');
        return this.inFlightFetch;
      }
      try {
        await this.inFlightFetch;
      } catch {}
    }

    const probe = this.probeQuota(force);
    this.inFlightFetch = probe;
    try {
      return await probe;
    } finally {
      if (this.inFlightFetch === probe) this.inFlightFetch = null;
    }
  }

  private clearFailureState(): void {
    this.authBlockedUntil = 0;
    this.lastAuthErrorMessage = undefined;
    this.lastFailedAt = 0;
    this.lastProbeError = undefined;
  }

  private throwIfCoolingDown(): void {
    if (Date.now() < this.authBlockedUntil && this.lastAuthErrorMessage) {
      throw new LanguageServerError(this.lastAuthErrorMessage, 'AUTH_REQUIRED');
    }
    if (
      this.lastProbeError &&
      Date.now() - this.lastFailedAt < ConnectRpcQuotaClient.PROBE_FAILURE_COOLDOWN_MS
    ) {
      throw this.lastProbeError;
    }
  }

  private hasFreshCache(): boolean {
    return (
      this.minRefreshIntervalMs > 0 &&
      Array.isArray(this.lastKnownSnapshots) &&
      this.lastKnownSnapshots.length > 0 &&
      Date.now() - this.lastFetchedAt < this.minRefreshIntervalMs
    );
  }

  private async probeQuota(force: boolean): Promise<QuotaSnapshot[]> {
    const preferCliPrimary = this.enableCli && !this.hasExplicitRpcTarget;
    let primaryCliError: Error | null = null;
    let cliProbeAttempted = false;

    if (preferCliPrimary) {
      cliProbeAttempted = true;
      try {
        const cliSnapshots = await this.probeViaCli();
        if (cliSnapshots && cliSnapshots.length > 0) {
          return this.recordProbeSuccess(cliSnapshots, 'cli');
        }
      } catch (cliErr: unknown) {
        this.activeProvider = 'unknown';
        this.nextRpcProbeAt = 0;
        this.lastFailedAt = Date.now();
        if (isCliAuthFailure(cliErr)) {
          throw this.blockOnCliAuthFailure(cliErr);
        }
        primaryCliError = cliErr instanceof Error ? cliErr : new Error(String(cliErr));
        this.logger.debug(
          'Primary CLI quota probe failed: %s; falling back to Connect-RPC',
          primaryCliError.message
        );
      }
    }

    const shouldProbeRpc =
      preferCliPrimary ||
      force ||
      this.activeProvider === 'rpc' ||
      this.activeProvider === 'unknown' ||
      Date.now() >= this.nextRpcProbeAt;

    if (!shouldProbeRpc && this.enableCli) {
      cliProbeAttempted = true;
      try {
        const cliSnapshots = await this.probeViaCli();
        if (cliSnapshots && cliSnapshots.length > 0) {
          return this.recordProbeSuccess(cliSnapshots, 'cli');
        }
      } catch (cliErr: unknown) {
        this.activeProvider = 'unknown';
        this.nextRpcProbeAt = 0;
        this.lastFailedAt = Date.now();
        if (isCliAuthFailure(cliErr)) {
          throw this.blockOnCliAuthFailure(cliErr);
        }
      }
    }

    let rpcError: Error | null = null;

    if (
      this.enableProcessDiscovery &&
      !this.hasExplicitEndpointUrl &&
      (!this.lastFetchedAt || this.port === 60643)
    ) {
      try {
        const discovered = await discoverLocalLanguageServer(this.execFileFn as any);
        this.applyDiscoveredCredentials(discovered);
      } catch (err: unknown) {
        this.logger.debug(
          'Local language server discovery failed for %s: %s',
          this.endpointUrl ?? `http://${this.host}:${this.port}`,
          errorMessage(err)
        );
      }
    }

    try {
      const snapshots = await this.tryConnectRpc();
      if (snapshots && snapshots.length > 0) {
        return this.recordProbeSuccess(snapshots, 'rpc', 'connect_rpc');
      }
    } catch (err: unknown) {
      rpcError = err instanceof Error ? err : new Error(String(err));
    }

    if (this.enableProcessDiscovery) {
      try {
        const discovered = await discoverLocalLanguageServer(this.execFileFn as any);
        if (this.applyDiscoveredCredentials(discovered)) {
          const snapshots = await this.tryConnectRpc();
          if (snapshots && snapshots.length > 0) {
            return this.recordProbeSuccess(snapshots, 'rpc', 'connect_rpc');
          }
        }
      } catch {}
    }

    if (this.enableCli && !preferCliPrimary && !cliProbeAttempted) {
      this.logger.info('Querying Antigravity CLI (/usage) via %s...', this.agyBinPath);
      try {
        const cliSnapshots = await this.probeViaCli();
        if (cliSnapshots && cliSnapshots.length > 0) {
          this.nextRpcProbeAt = Date.now() + 15 * 60 * 1000;
          this.logger.info('Retrieved %d model pools via Antigravity CLI', cliSnapshots.length);
          return this.recordProbeSuccess(cliSnapshots, 'cli');
        }
      } catch (cliErr: unknown) {
        this.activeProvider = 'unknown';
        this.nextRpcProbeAt = 0;
        this.lastFailedAt = Date.now();

        if (isCliAuthFailure(cliErr)) {
          throw this.blockOnCliAuthFailure(cliErr);
        }

        const cliError = cliErr instanceof Error ? cliErr : new Error(String(cliErr));
        this.logger.error('CLI quota probe failed: %s', cliError.message);
        this.lastProbeError = new LanguageServerError(
          `Language Server Connect-RPC failed (${rpcError?.message ?? 'unknown'}) and CLI quota probe failed (${cliError.message})`,
          'LANGUAGE_SERVER_UNAVAILABLE',
          { rpcError, cliError }
        );
        throw this.lastProbeError;
      }
    }

    this.lastFailedAt = Date.now();
    this.lastProbeError = new LanguageServerError(
      primaryCliError
        ? `CLI quota probe failed (${primaryCliError.message}) and Connect-RPC fallback failed (${rpcError?.message ?? 'Endpoint unreachable'})`
        : `Language Server Connect-RPC failed: ${rpcError?.message ?? 'Endpoint unreachable'}`,
      'LANGUAGE_SERVER_UNAVAILABLE',
      primaryCliError ? { cliError: primaryCliError, rpcError } : rpcError
    );
    throw this.lastProbeError;
  }

  /**
   * Every successful probe lands here, so a recovered probe clears the failure state the same way
   * whichever transport answered.
   */
  private recordProbeSuccess(
    snapshots: QuotaSnapshot[],
    provider: 'rpc' | 'cli',
    source: 'connect_rpc' | 'cli' = 'cli'
  ): QuotaSnapshot[] {
    this.activeProvider = provider;
    this.lastProbeSource = source;
    this.lastKnownSnapshots = snapshots;
    this.lastFetchedAt = Date.now();
    this.lastFailedAt = 0;
    this.lastProbeError = undefined;
    this.authBlockedUntil = 0;
    this.lastAuthErrorMessage = undefined;
    return snapshots;
  }

  /** One auth-block transition for every CLI path: a dead login must not become a retry loop. */
  private blockOnCliAuthFailure(cause: unknown): LanguageServerError {
    this.authBlockedUntil = Date.now() + ConnectRpcQuotaClient.AUTH_FAILURE_COOLDOWN_MS;
    this.lastAuthErrorMessage = buildCliAuthErrorMessage();
    this.logger.error(
      '[Error] %s (Pausing CLI queries for 5m to prevent retry loops)',
      this.lastAuthErrorMessage
    );
    const authError = new LanguageServerError(this.lastAuthErrorMessage, 'AUTH_REQUIRED', cause);
    this.lastProbeError = authError;
    return authError;
  }

  private applyDiscoveredCredentials(discovered: any): boolean {
    let applied = false;
    if (!this.hasExplicitCsrfToken && discovered?.csrfToken) {
      this.csrfToken = discovered.csrfToken;
      applied = true;
    }
    if (!this.hasExplicitPort) {
      if (discovered?.ports && discovered.ports.length > 0) {
        this.port = Math.max(...discovered.ports);
        this.fallbackPorts = Array.from(new Set([...discovered.ports, ...this.fallbackPorts]));
        applied = true;
      } else if (discovered?.port && discovered.port > 1) {
        this.port = discovered.port;
        this.fallbackPorts = Array.from(new Set([discovered.port, ...this.fallbackPorts]));
        applied = true;
      }
    }
    if (applied) {
      this.logger.info(
        'Discovered local language_server (port: %d, csrf: %s)',
        this.port,
        this.csrfToken ? 'configured' : 'none'
      );
    }
    return applied;
  }

  public getLastProbeSource(): 'connect_rpc' | 'cli' {
    return this.lastProbeSource;
  }

  public getCachedSnapshots(): QuotaSnapshot[] {
    return this.lastKnownSnapshots;
  }

  public updateConfig(config: {
    antigravityEndpointUrl?: string;
    antigravityCsrfToken?: string;
    minRefreshIntervalMs?: number;
  }): void {
    if (config.minRefreshIntervalMs !== undefined) {
      this.minRefreshIntervalMs = config.minRefreshIntervalMs;
    }
    if (config.antigravityEndpointUrl !== undefined) {
      this.endpointUrl = config.antigravityEndpointUrl;
      this.hasExplicitEndpointUrl = Boolean(this.endpointUrl && this.endpointUrl.trim() !== '');
      this.hasExplicitRpcTarget = this.hasExplicitEndpointUrl || this.hasExplicitPort;
    }
    if (config.antigravityCsrfToken !== undefined) {
      this.csrfToken = config.antigravityCsrfToken;
      this.hasExplicitCsrfToken = Boolean(this.csrfToken && this.csrfToken.trim() !== '');
    }
    this.lastFetchedAt = 0;
    this.activeProvider = 'unknown';
    this.nextRpcProbeAt = 0;
    this.authBlockedUntil = 0;
    this.lastAuthErrorMessage = undefined;
    this.lastFailedAt = 0;
    this.lastProbeError = undefined;
    this.logger.info(
      'Updated Language Server config (endpoint: %s)',
      this.endpointUrl ?? 'dynamic'
    );
  }

  public getRemainingCredits(force = false): Promise<number | null> {
    void this.triggerCreditsRefreshInBackground(force);
    return Promise.resolve(this.cachedRemainingCredits);
  }

  public async triggerCreditsRefreshInBackground(force = false): Promise<number | null> {
    const now = Date.now();
    if (!force && now < this.authBlockedUntil) {
      return this.cachedRemainingCredits;
    }
    if (
      !force &&
      this.cachedRemainingCredits !== null &&
      now - this.lastCreditsProbeAt < ConnectRpcQuotaClient.CREDITS_TTL_MS
    ) {
      return this.cachedRemainingCredits;
    }
    if (this.isCreditsProbing) {
      return this.cachedRemainingCredits;
    }
    this.isCreditsProbing = true;

    const startedAt = Date.now();
    try {
      const res = await this.execFileFn(
        this.agyBinPath,
        ['--output-format', 'json', '-p', '/credits'],
        { timeout: 15000, windowsHide: true }
      );
      const stdout = res.stdout;

      const creditsJson = extractCliJsonPayload(stdout) as any;
      if (typeof creditsJson?.command?.data?.remaining_credits === 'number') {
        const credits = creditsJson.command.data.remaining_credits;
        this.cachedRemainingCredits = credits;
        this.lastCreditsProbeAt = Date.now();
        if (this.lastKnownSnapshots && this.lastKnownSnapshots.length > 0) {
          for (const s of this.lastKnownSnapshots) {
            s.remainingCredits = credits;
          }
        }
        this.logger.debug(
          'CLI /credits probe succeeded in %dms; remaining credits: %d',
          Date.now() - startedAt,
          credits
        );
        return credits;
      }
    } catch (err: unknown) {
      if (isCliAuthFailure(err)) {
        this.authBlockedUntil = Date.now() + ConnectRpcQuotaClient.AUTH_FAILURE_COOLDOWN_MS;
        this.lastAuthErrorMessage = buildCliAuthErrorMessage();
      }
      this.logger.debug(
        'Background credits query failed after %dms: %s',
        Date.now() - startedAt,
        errorMessage(err)
      );
    } finally {
      this.isCreditsProbing = false;
    }
    return this.cachedRemainingCredits;
  }

  private logQuotaStatus(snapshots: QuotaSnapshot[]): void {
    const summary = snapshots
      .map((s) => `${s.displayName || s.poolGroup}: ${(s.remainingFraction * 100).toFixed(1)}%`)
      .join(', ');
    const signature = snapshots
      .map((s) => `${s.poolId}=${Math.round(s.remainingFraction * 100)}@${s.resetTime}`)
      .sort()
      .join('|');
    const unchanged = snapshots.length > 0 && signature === this.lastLoggedQuotaSignature;
    this.lastLoggedQuotaSignature = snapshots.length > 0 ? signature : undefined;

    if (unchanged) {
      this.logger.debug('Quota status: %s', summary);
      return;
    }
    this.logger.info('Quota status: %s', summary);
  }

  // The epoch, an empty string and an absent field all normalise to '' downstream, so a pool that
  // loses its deadline leaves nothing on record unless the raw value is logged here.
  private logUnusableResetTimes(entries: Array<{ bucketId: string; raw: unknown }>): void {
    const describe = (raw: unknown): string =>
      typeof raw === 'string' ? JSON.stringify(raw) : String(raw);
    const unusable = entries.filter(
      (entry) => typeof entry.raw !== 'string' || !isValidResetTime(entry.raw)
    );
    const signature = unusable
      .map((entry) => `${entry.bucketId}=${describe(entry.raw)}`)
      .sort()
      .join('|');
    if (signature === this.lastUnusableResetSignature) return;
    this.lastUnusableResetSignature = signature;
    for (const entry of unusable) {
      this.logger.info(
        'Quota bucket %s reported no usable reset time (raw: %s)',
        entry.bucketId,
        describe(entry.raw)
      );
    }
  }

  private async tryConnectRpc(): Promise<QuotaSnapshot[]> {
    const targetBases: string[] = [];

    if (this.endpointUrl && this.endpointUrl.trim() !== '') {
      const base = this.endpointUrl.endsWith('/')
        ? this.endpointUrl.slice(0, -1)
        : this.endpointUrl;
      const stripped = base.replace(RPC_PATH, '').replace(QUOTA_SUMMARY_RPC_PATH, '');
      targetBases.push(stripped);
    } else {
      const distinctPorts = Array.from(new Set([this.port, ...this.fallbackPorts]));
      for (const p of distinctPorts) {
        targetBases.push(`http://${this.host}:${p}`);
      }
    }

    const kyInstance = this.fetchFn ? ky.create({ fetch: this.fetchFn }) : ky;
    const unreachableBases = new Set<string>();

    for (const base of targetBases) {
      try {
        const summaryUrl = `${base}${QUOTA_SUMMARY_RPC_PATH}`;
        const response = await kyInstance.post(summaryUrl, {
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-codeium-csrf-token': this.csrfToken,
          },
          json: {},
          timeout: this.timeoutMs,
          retry: {
            limit: 0,
          },
        });

        const rawJson = await response.json();
        const parsed = RetrieveUserQuotaSummaryResponseSchema.safeParse(rawJson);
        if (parsed.success && parsed.data.response?.groups?.length > 0) {
          this.logUnusableResetTimes(
            parsed.data.response.groups.flatMap((group) =>
              group.buckets.map((bucket) => ({
                bucketId: bucket.bucketId,
                raw: bucket.resetTime,
              }))
            )
          );
          const remainingCredits = await this.getRemainingCredits();
          const overageEnabled = await this.probeOverageEnabled(kyInstance, base);
          const snapshots = aggregateUserQuotaSummary(parsed.data, Date.now(), {
            remainingCredits,
            overageEnabled,
          });
          this.logQuotaStatus(snapshots);
          return snapshots;
        }
      } catch (err: unknown) {
        if (isConnectionRefused(err)) {
          unreachableBases.add(base);
        }
        this.logger.debug(
          'RetrieveUserQuotaSummary probe failed on %s: %s',
          base,
          errorMessage(err)
        );
      }
    }

    const reachableBases = targetBases.filter((b) => !unreachableBases.has(b));
    let lastError: Error | null = null;
    for (const base of reachableBases) {
      try {
        const cascadeUrl = `${base}${RPC_PATH}`;
        const response = await kyInstance.post(cascadeUrl, {
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-codeium-csrf-token': this.csrfToken,
          },
          json: {},
          timeout: this.timeoutMs,
          retry: {
            limit: 0,
          },
        });

        const rawJson = await response.json();
        const parsed = LanguageServerResponseSchema.parse(rawJson);
        const remainingCredits = await this.getRemainingCredits();
        const snapshots = aggregateQuotaPools(parsed.clientModelConfigs, Date.now(), {
          remainingCredits,
          overageEnabled: this.overageEnabledProvider?.(),
        });
        this.logQuotaStatus(snapshots);
        return snapshots;
      } catch (err: unknown) {
        lastError = err instanceof Error ? err : new Error(String(err));
        this.logger.debug('CascadeModelConfig probe failed on %s: %s', base, lastError.message);
      }
    }

    this.logger.debug(
      'Connect-RPC failed across all target ports: %s',
      lastError?.message ?? 'Endpoint unreachable'
    );
    throw lastError || new LanguageServerError('Failed to connect to Language Server RPC');
  }

  // Returns undefined (not false) when no signal is available, so "unknown" stays distinct from "disabled".
  private async probeOverageEnabled(
    kyInstance: typeof ky,
    base: string
  ): Promise<boolean | undefined> {
    try {
      const response = await kyInstance.post(`${base}${USER_STATUS_RPC_PATH}`, {
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': this.csrfToken,
        },
        json: {},
        timeout: this.timeoutMs,
        retry: {
          limit: 0,
        },
      });
      const rawJson = await response.json();
      const parsed = GetUserStatusResponseSchema.safeParse(rawJson);
      if (parsed.success) {
        return deriveOverageEnabled(parsed.data);
      }
    } catch (err: unknown) {
      this.logger.debug('GetUserStatus probe failed: %s', errorMessage(err));
    }
    return undefined;
  }

  async probeViaCli(): Promise<QuotaSnapshot[]> {
    const spawnStartedAt = Date.now();
    let usageStdout: string;
    try {
      ({ stdout: usageStdout } = await this.execFileFn(
        this.agyBinPath,
        ['--output-format', 'json', '-p', '/usage'],
        { timeout: 15000, windowsHide: true }
      ));
    } catch (err: unknown) {
      this.logger.debug(
        'CLI /usage spawn failed after %dms: %s',
        Date.now() - spawnStartedAt,
        errorMessage(err)
      );
      throw err;
    }
    this.logger.debug('CLI /usage spawn succeeded in %dms', Date.now() - spawnStartedAt);

    const usageJson = extractCliJsonPayload(usageStdout) as any;
    if (usageJson?.command?.name === 'usage' && usageJson?.command?.data?.groups) {
      const remainingCredits = await this.getRemainingCredits();

      const groups = usageJson.command.data.groups.map((g: any) => ({
        displayName: g.name,
        description: g.description,
        buckets: (g.buckets || []).map((b: any) => ({
          bucketId: b.id,
          displayName: b.name,
          description: b.description,
          window: b.window,
          remainingFraction: b.remaining_fraction,
          resetTime: b.reset_time,
          disabled: b.disabled,
        })),
      }));

      const transformed = {
        response: {
          groups,
          description: usageJson.command.data.description,
        },
      };

      this.logUnusableResetTimes(
        groups.flatMap((group: any) =>
          (group.buckets ?? []).map((bucket: any) => ({
            bucketId: bucket.bucketId,
            raw: bucket.resetTime,
          }))
        )
      );

      const parsed = RetrieveUserQuotaSummaryResponseSchema.safeParse(transformed);
      if (parsed.success) {
        const snapshots = aggregateUserQuotaSummary(parsed.data, Date.now(), {
          remainingCredits,
        });
        if (snapshots.length > 0) {
          this.logQuotaStatus(snapshots);
          return snapshots;
        }
      }
    }

    throw new LanguageServerError(
      'Antigravity CLI /usage returned no quota pools',
      'CLI_USAGE_ERROR'
    );
  }
}
