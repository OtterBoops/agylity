import { existsSync } from 'node:fs';
import { logger, type Logger } from '../logs/logger.js';
import { AcpQuotaProbe, type SpawnAcpFn } from './acpProbe.js';
import { fetchCliCredits, probeCliUsage, type ExecFileFn } from './cliProbe.js';
import { defaultExecFileAsync, discoverLocalLanguageServer } from './discovery.js';
import { errorMessage, isCliAuthFailure, LanguageServerError } from './errors.js';
import {
  isValidResetTime,
  type QuotaClient as IQuotaClient,
  type QuotaSnapshot,
} from './models.js';
import { tryConnectRpc as probeConnectRpc } from './rpcProbe.js';

export { extractCliJsonPayload, isCliAuthFailure, LanguageServerError } from './errors.js';
export { QUOTA_SUMMARY_RPC_PATH, USER_STATUS_RPC_PATH } from './rpcProbe.js';

export interface ConnectRpcQuotaClientOptions {
  endpointUrl?: string;
  host?: string;
  port?: number;
  csrfToken?: string;
  timeoutMs?: number;
  fallbackPorts?: number[];
  agyBinPath?: string;
  enableCli?: boolean;
  enableAcp?: boolean;
  enableProcessDiscovery?: boolean;
  overageEnabledProvider?: () => boolean;
  priorResetTimeProvider?: (poolId: string) => string | undefined;
  minRefreshIntervalMs?: number;
  logger?: Logger;
  fetchFn?: typeof fetch;
  execFileFn?: ExecFileFn;
  spawnAcpFn?: SpawnAcpFn;
}

const buildCliAuthErrorMessage = (): string => {
  const isContainer =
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
  private acpProbe?: AcpQuotaProbe;
  private enableProcessDiscovery: boolean;
  private hasExplicitRpcTarget: boolean;
  private hasExplicitEndpointUrl: boolean;
  private hasExplicitPort: boolean;
  private hasExplicitCsrfToken: boolean;
  private isCreditsProbing: boolean = false;
  private overageEnabledProvider?: () => boolean;
  private priorResetTimeProvider?: (poolId: string) => string | undefined;
  private lastKnownSnapshots: QuotaSnapshot[] = [];
  private lastLoggedQuotaSignature?: string;
  private lastUnusableResetSignature?: string;
  private minRefreshIntervalMs: number;
  private lastFetchedAt: number = 0;
  private inFlightFetch: Promise<QuotaSnapshot[]> | null = null;
  private activeProvider: 'rpc' | 'cli' | 'unknown' = 'unknown';
  private lastProbeSource: 'connect_rpc' | 'acp' | 'cli' = 'connect_rpc';
  private nextRpcProbeAt: number = 0;
  private authBlockedUntil: number = 0;
  private lastAuthErrorMessage?: string;
  private lastProbeError?: Error;
  private lastFailedAt: number = 0;
  private fetchFn?: typeof fetch;
  private logger: Logger;
  private cachedRemainingCredits: number | null = null;
  private lastCreditsProbeAt: number = 0;
  private execFileFn: ExecFileFn;

  constructor(options: ConnectRpcQuotaClientOptions = {}) {
    this.logger = options.logger ?? logger.child('sentry');
    this.endpointUrl = options.endpointUrl ?? process.env.ANTIGRAVITY_ENDPOINT_URL;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 60643;
    this.csrfToken = options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '';
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.fallbackPorts =
      options.fallbackPorts ?? (this.port === 60643 ? [60643, 60642] : [this.port, 60643, 60642]);
    this.agyBinPath = options.agyBinPath ?? process.env.AGY_BIN_PATH ?? 'agy';
    this.enableCli = options.enableCli ?? true;
    const enableAcp = options.enableAcp ?? options.execFileFn === undefined;
    this.enableProcessDiscovery = options.enableProcessDiscovery ?? true;
    this.hasExplicitEndpointUrl = Boolean(this.endpointUrl && this.endpointUrl.trim() !== '');
    this.hasExplicitPort = options.port !== undefined;
    this.hasExplicitCsrfToken = Boolean(this.csrfToken && this.csrfToken.trim() !== '');
    this.hasExplicitRpcTarget = this.hasExplicitEndpointUrl || this.hasExplicitPort;
    this.overageEnabledProvider = options.overageEnabledProvider;
    this.priorResetTimeProvider = options.priorResetTimeProvider;
    this.minRefreshIntervalMs = options.minRefreshIntervalMs ?? 3000;
    this.fetchFn = options.fetchFn;
    this.execFileFn = options.execFileFn ?? (defaultExecFileAsync as any);
    if (this.enableCli && enableAcp) {
      this.acpProbe = new AcpQuotaProbe({
        agyBinPath: this.agyBinPath,
        logger: this.logger,
        spawnFn: options.spawnAcpFn,
      });
    }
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
        const cliResult = await this.probeViaAcpOrCli();
        if (cliResult.snapshots.length > 0) {
          return this.recordProbeSuccess(cliResult.snapshots, 'cli', cliResult.source);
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
        const cliResult = await this.probeViaAcpOrCli();
        if (cliResult.snapshots.length > 0) {
          return this.recordProbeSuccess(cliResult.snapshots, 'cli', cliResult.source);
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
      if (snapshots.length > 0) {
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
          if (snapshots.length > 0) {
            return this.recordProbeSuccess(snapshots, 'rpc', 'connect_rpc');
          }
        }
      } catch {}
    }

    if (this.enableCli && !preferCliPrimary && !cliProbeAttempted) {
      this.logger.info('Querying Antigravity CLI (/usage) via %s...', this.agyBinPath);
      try {
        const cliResult = await this.probeViaAcpOrCli();
        if (cliResult.snapshots.length > 0) {
          this.nextRpcProbeAt = Date.now() + 15 * 60 * 1000;
          this.logger.info(
            'Retrieved %d model pools via Antigravity %s',
            cliResult.snapshots.length,
            cliResult.source === 'acp' ? 'ACP' : 'CLI'
          );
          return this.recordProbeSuccess(cliResult.snapshots, 'cli', cliResult.source);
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
    source: 'connect_rpc' | 'acp' | 'cli' = 'cli'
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

  public getLastProbeSource(): 'connect_rpc' | 'acp' | 'cli' {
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
    void this.acpProbe?.close();
    this.logger.info(
      'Updated Language Server config (endpoint: %s)',
      this.endpointUrl ?? 'dynamic'
    );
  }

  public async close(): Promise<void> {
    await this.acpProbe?.close();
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
      const credits = await fetchCliCredits({
        execFileFn: this.execFileFn,
        agyBinPath: this.agyBinPath,
      });
      if (credits !== null) {
        this.cachedRemainingCredits = credits;
        this.lastCreditsProbeAt = Date.now();
        if (this.lastKnownSnapshots.length > 0) {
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

  private tryConnectRpc(): Promise<QuotaSnapshot[]> {
    return probeConnectRpc({
      endpointUrl: this.endpointUrl,
      host: this.host,
      port: this.port,
      fallbackPorts: this.fallbackPorts,
      csrfToken: this.csrfToken,
      timeoutMs: this.timeoutMs,
      fetchFn: this.fetchFn,
      logger: this.logger,
      overageEnabledProvider: this.overageEnabledProvider,
      getRemainingCredits: () => this.getRemainingCredits(),
      logQuotaStatus: (snapshots) => this.logQuotaStatus(snapshots),
      logUnusableResetTimes: (entries) => this.logUnusableResetTimes(entries),
    });
  }

  private preserveSameMinuteResetTimes(snapshots: QuotaSnapshot[]): QuotaSnapshot[] {
    if (this.lastKnownSnapshots.length === 0 && !this.priorResetTimeProvider) return snapshots;
    const priorByPool = new Map(this.lastKnownSnapshots.map((s) => [s.poolId, s]));
    const align = (
      acpReset: string | undefined,
      priorReset: string | undefined
    ): string | undefined => {
      if (!acpReset || !priorReset) return acpReset;
      const acpMs = Date.parse(acpReset);
      const priorMs = Date.parse(priorReset);
      if (
        Number.isFinite(acpMs) &&
        Number.isFinite(priorMs) &&
        priorMs >= acpMs &&
        priorMs - acpMs < 60_000
      ) {
        return priorReset;
      }
      return acpReset;
    };
    return snapshots.map((snap) => {
      const prior = priorByPool.get(snap.poolId);
      const storedReset = prior?.resetTime ?? this.priorResetTimeProvider?.(snap.poolId);
      if (!prior && !storedReset) return snap;
      const resetTime = align(snap.resetTime, storedReset) ?? snap.resetTime;
      const weekly = snap.weekly
        ? {
            ...snap.weekly,
            resetTime: align(snap.weekly.resetTime, prior?.weekly?.resetTime ?? storedReset),
          }
        : undefined;
      const shortTerm = snap.shortTerm
        ? {
            ...snap.shortTerm,
            resetTime: align(snap.shortTerm.resetTime, prior?.shortTerm?.resetTime),
          }
        : undefined;
      return { ...snap, resetTime, weekly, shortTerm };
    });
  }

  private async probeViaAcpOrCli(): Promise<{
    snapshots: QuotaSnapshot[];
    source: 'acp' | 'cli';
  }> {
    if (this.acpProbe && !this.acpProbe.isUnsupported()) {
      try {
        const snapshots = await this.acpProbe.probe({
          getRemainingCredits: () => this.getRemainingCredits(),
          logUnusableResetTimes: (entries) => this.logUnusableResetTimes(entries),
          logQuotaStatus: (items) => this.logQuotaStatus(items),
        });
        if (snapshots.length > 0) {
          return { snapshots: this.preserveSameMinuteResetTimes(snapshots), source: 'acp' };
        }
      } catch (err: unknown) {
        if (isCliAuthFailure(err)) {
          throw err;
        }
        this.logger.debug(
          'ACP /usage probe failed (%s); falling back to CLI /usage',
          errorMessage(err)
        );
      }
    }
    return { snapshots: await this.probeViaCli(), source: 'cli' };
  }

  public probeViaCli(): Promise<QuotaSnapshot[]> {
    return probeCliUsage({
      execFileFn: this.execFileFn,
      agyBinPath: this.agyBinPath,
      logger: this.logger,
      getRemainingCredits: () => this.getRemainingCredits(),
      logUnusableResetTimes: (entries) => this.logUnusableResetTimes(entries),
      logQuotaStatus: (snapshots) => this.logQuotaStatus(snapshots),
    });
  }
}
