import os from 'node:os';
import type { ExecFileAsyncFn } from '../sentry/discovery.js';
import { logger, type Logger } from '../logs/logger.js';
import type { SwarmRunnerRecord, SwarmTask } from '../coordinator/queue.js';
import type { PrPolicy } from '../shared/contracts.js';
import { AgyUpdater, type AgyUpdaterLike } from '../agy/updater.js';
import { TaskExecutor } from './executor.js';
import {
  materializeRunnerExtensions,
  resolveRunnerExtensionsDir,
  type MaterializedExtensions,
} from './extensions.js';
import { warnLegacyGithubToken } from './git.js';
import { AgyUpdateScheduler } from './agyUpdateScheduler.js';
import { RemoteAuthGate } from './remoteAuthGate.js';
import {
  applyPersistedRunnerState,
  savePersistedRunnerState,
  writeRunnerStateAtomic as writeRunnerStateAtomicImpl,
  type PersistedRunnerState,
  type RunnerStateFsOps,
} from './remoteState.js';
import { RemoteTaskRun } from './remoteTaskRun.js';
import {
  buildAuthHeaders as buildRunnerAuthHeaders,
  collectRunnerSystemInfo,
  fetchRunnerExtensions,
  fitStatusPayload,
  pollTasks,
  registerRunner,
  reportTaskStatus,
  STATUS_BODY_MAX_BYTES,
} from './remoteTransport.js';

export const writeRunnerStateAtomic = (
  statePath: string,
  state: PersistedRunnerState,
  fsOps?: RunnerStateFsOps
): void => writeRunnerStateAtomicImpl(statePath, state, fsOps);
export type { PersistedRunnerState, RunnerStateFsOps };
export { STATUS_BODY_MAX_BYTES, fitStatusPayload, collectRunnerSystemInfo };

const CREDENTIAL_REJECT_BACKOFF_MS = 60_000;

export interface RemoteSwarmRunnerOptions {
  coordinatorUrl: string;
  runnerId?: string;
  runnerName?: string;
  labels?: string[];
  repositories?: string[];
  registrationToken?: string;
  runnerToken?: string;
  sharedSecret?: string;
  runnerStatePath?: string;
  extensionsDir?: string;
  agyBinPath?: string;
  execFileFn?: ExecFileAsyncFn;
  pollTimeoutMs?: number;
  idlePollIntervalMs?: number;
  agyUpdateIntervalHours?: number;
  agyUpdater?: AgyUpdaterLike;
  prPolicy?: PrPolicy;
  executor?: TaskExecutor;
  logger?: Logger;
}

export class RemoteSwarmRunner {
  private readonly options: RemoteSwarmRunnerOptions;
  private readonly executor: TaskExecutor;
  private readonly log: Logger;
  private readonly agyUpdater: AgyUpdaterLike;
  private readonly agyUpdateScheduler: AgyUpdateScheduler;
  private readonly authGate: RemoteAuthGate;
  private readonly taskRun = new RemoteTaskRun();
  private pollInFlight = false;
  private runnerId: string;
  private runnerName: string;
  private labels: string[];
  private repositories?: string[];
  private runnerToken?: string;
  public isRunning = false;
  private runGeneration = 0;
  private abortController: AbortController | null = null;
  private credentialRejectedUntil = 0;
  private warnedCredentialRejected = false;
  private warnedMissingLeaseCredential = false;
  private readonly extensionsDir: string;
  private lastSyncedExtensionsHash: string | null = null;
  private syncedExtensions: MaterializedExtensions | undefined;

  constructor(options: RemoteSwarmRunnerOptions) {
    this.options = options;
    // os.hostname() is the container id, so identity must persist across container recreation.
    this.runnerName = options.runnerName?.trim() || `runner-${os.hostname()}`;
    this.runnerId = options.runnerId?.trim() || this.runnerName;
    this.labels = options.labels ?? [];
    this.repositories = options.repositories;
    this.runnerToken = options.runnerToken?.trim() || undefined;
    this.extensionsDir = resolveRunnerExtensionsDir(options.extensionsDir, options.runnerStatePath);
    this.log = options.logger ?? logger.child(`runner:${this.runnerId}`);
    this.agyUpdater =
      options.agyUpdater ??
      new AgyUpdater({
        agyBinPath: options.agyBinPath || 'agy',
        execFileFn: options.execFileFn,
        logger: this.log.child('agy'),
      });
    this.agyUpdateScheduler = new AgyUpdateScheduler({
      agyUpdater: this.agyUpdater,
      logger: this.log,
      intervalHours: options.agyUpdateIntervalHours ?? 24,
    });
    this.authGate = new RemoteAuthGate({
      agyBinPath: options.agyBinPath,
      execFileFn: options.execFileFn,
      logger: this.log,
    });
    this.executor =
      options.executor ??
      new TaskExecutor({
        agyBinPath: options.agyBinPath || 'agy',
        execFileFn: options.execFileFn,
        logger: this.log,
        prPolicy: options.prPolicy,
        onStatusUpdate: async (status) => {
          const executingTaskId = this.taskRun.executingTaskId;
          if (executingTaskId) {
            await reportTaskStatus(
              this.baseUrl() || 'http://127.0.0.1:8484',
              this.buildAuthHeaders(),
              executingTaskId,
              {
                status: status.status,
                runnerId: this.runnerId,
                branchName: status.branchName,
                message: status.message,
              },
              this.log
            );
          }
        },
      });

    this.loadPersistedState();
  }

  public async checkAuthPreClaim(): Promise<boolean> {
    return this.authGate.check();
  }

  public getRunnerId(): string {
    return this.runnerId;
  }

  public getRunnerToken(): string | undefined {
    return this.runnerToken;
  }

  private baseUrl(): string {
    return this.options.coordinatorUrl.replace(/\/+$/, '');
  }

  private loadPersistedState(): void {
    const merged = applyPersistedRunnerState(
      {
        runnerId: this.runnerId,
        runnerName: this.runnerName,
        labels: this.labels,
        repositories: this.repositories,
        runnerToken: this.runnerToken,
      },
      {
        runnerId: this.options.runnerId,
        runnerName: this.options.runnerName,
        labels: this.options.labels,
        repositories: this.options.repositories,
      },
      this.options.runnerStatePath,
      this.log
    );
    this.runnerId = merged.runnerId;
    this.runnerName = merged.runnerName;
    this.labels = merged.labels;
    this.repositories = merged.repositories;
    this.runnerToken = merged.runnerToken;
  }

  private savePersistedState(state: PersistedRunnerState): void {
    savePersistedRunnerState(this.options.runnerStatePath, state, this.log);
  }

  public async registerIfNeeded(generation?: number): Promise<SwarmRunnerRecord | null> {
    if (this.runnerToken) {
      return null;
    }

    const regToken = this.options.registrationToken?.trim();
    if (!regToken) {
      return null;
    }

    const baseUrl = this.baseUrl();
    const res = await registerRunner(baseUrl, {
      registrationToken: regToken,
      runnerId: this.options.runnerId?.trim(),
      runnerName: this.options.runnerName?.trim() || undefined,
      labels:
        this.options.labels && this.options.labels.length > 0 ? this.options.labels : undefined,
      repositories:
        this.options.repositories && this.options.repositories.length > 0
          ? this.options.repositories
          : undefined,
      systemInfo: collectRunnerSystemInfo(this.agyUpdater.getCachedVersion()),
    });

    if (generation !== undefined && (!this.isRunning || this.runGeneration !== generation)) {
      return null;
    }

    this.runnerId = res.runner.runnerId;
    this.runnerName = res.runner.name;
    this.labels = res.runner.labels;
    if (res.runner.repositories.length > 0) {
      this.repositories = res.runner.repositories;
    }
    this.runnerToken = res.runnerToken;

    this.savePersistedState({
      runnerId: this.runnerId,
      runnerName: this.runnerName,
      labels: this.labels,
      repositories: this.repositories ?? [],
      runnerToken: this.runnerToken,
      coordinatorUrl: baseUrl,
      registeredAt: res.runner.registeredAt,
    });

    this.log.info(
      'Successfully registered runner "%s" (%s, labels=%s)',
      this.runnerName,
      this.runnerId,
      this.labels.join(',') || 'none'
    );

    return res.runner;
  }

  private buildAuthHeaders(): Record<string, string> {
    return buildRunnerAuthHeaders(this.runnerToken, this.options.sharedSecret);
  }

  public async pollOnce(runSignal?: AbortSignal, generation?: number): Promise<SwarmTask | null> {
    // The binary is mid-replacement, so a task claimed now would run against a half-written install.
    if (this.agyUpdateScheduler.inFlight) return null;
    // A rejected credential cannot fix itself: polling on would only repeat the same 401.
    if (Date.now() < this.credentialRejectedUntil) return null;
    if (
      generation !== undefined &&
      (!this.isRunning || this.runGeneration !== generation || runSignal?.aborted)
    ) {
      return null;
    }

    this.pollInFlight = true;
    try {
      return await this.pollOnceInner(runSignal, generation);
    } finally {
      this.pollInFlight = false;
    }
  }

  private async pollOnceInner(
    runSignal?: AbortSignal,
    generation?: number
  ): Promise<SwarmTask | null> {
    const signal = runSignal ?? this.abortController?.signal;
    const isStale = (): boolean =>
      generation !== undefined &&
      (!this.isRunning || this.runGeneration !== generation || signal?.aborted === true);
    const isAuthed = await this.checkAuthPreClaim();
    if (!isAuthed || signal?.aborted || isStale()) {
      return null;
    }

    await this.withCredentialTracking(() => this.registerIfNeeded(generation));
    if (signal?.aborted || isStale()) return null;

    const baseUrl = this.baseUrl();
    const headers = this.buildAuthHeaders();

    const res = await this.withCredentialTracking(() =>
      pollTasks(
        baseUrl,
        headers,
        {
          runnerId: this.runnerId,
          runnerName: this.runnerName,
          labels: this.labels,
          repositories: this.repositories,
          systemInfo: collectRunnerSystemInfo(this.agyUpdater.getCachedVersion()),
          timeoutMs: this.options.pollTimeoutMs ?? 0,
        },
        signal
      )
    );

    this.credentialRejectedUntil = 0;
    this.warnedCredentialRejected = false;
    this.noteCoordinatorCredentials(res.credentialsAvailable, res.leaseBlocked);
    if (isStale()) return null;
    await this.syncExtensionsIfChanged(baseUrl, headers, res.extensionsHash, signal);
    if (isStale()) return null;
    const task = res.task;
    if (!task) return null;
    this.log.debug(
      'Runner %s leased task %s "%s" (%s)',
      this.runnerId,
      task.id,
      task.title,
      task.repositoryName
    );

    return this.taskRun.run(task, {
      runnerId: this.runnerId,
      runnerName: this.runnerName,
      baseUrl,
      headers,
      isStale,
      isRunAborted: () => this.abortController?.signal.aborted === true,
      log: this.log,
      executor: this.executor,
      githubToken: res.githubToken,
      gitIdentity: res.gitIdentity,
      githubFooterEnabled: res.githubFooterEnabled,
      extensions: this.syncedExtensions,
    });
  }

  private async syncExtensionsIfChanged(
    baseUrl: string,
    headers: Record<string, string>,
    extensionsHash: string | undefined,
    signal?: AbortSignal
  ): Promise<void> {
    if (!extensionsHash || extensionsHash === this.lastSyncedExtensionsHash) return;
    try {
      const bundle = await this.withCredentialTracking(() =>
        fetchRunnerExtensions(baseUrl, headers, signal)
      );
      this.syncedExtensions = materializeRunnerExtensions(this.extensionsDir, bundle);
      this.lastSyncedExtensionsHash = bundle.hash;
      this.log.debug(
        'Synced %d runner extension(s) into %s (hash=%s)',
        bundle.extensions.length,
        this.extensionsDir,
        bundle.hash.slice(0, 12)
      );
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 401 || status === 403) throw err;
      this.log.warn(
        'Failed to sync runner extensions (keeping previous bundle): %s',
        err?.message ?? err
      );
    }
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    warnLegacyGithubToken(this.log);
    this.isRunning = true;
    const generation = ++this.runGeneration;
    const runAbort = new AbortController();
    this.abortController = runAbort;
    const isCurrentRun = (): boolean =>
      this.isRunning && this.runGeneration === generation && !runAbort.signal.aborted;

    try {
      await this.registerIfNeeded(generation);
    } catch (err: any) {
      this.log.warn(
        'Initial runner registration failed for %s; retrying in the poll loop: %s',
        this.runnerId,
        err?.message ?? err
      );
    }
    if (!isCurrentRun()) return;

    this.scheduleAgyUpdateTimer(generation);

    const idleIntervalMs = this.options.idlePollIntervalMs ?? 2000;
    this.log.info(
      'Starting outbound swarm runner loop (%s -> %s)',
      this.runnerId,
      this.options.coordinatorUrl
    );

    while (isCurrentRun()) {
      try {
        const claimed = await this.pollOnce(runAbort.signal, generation);
        if (!isCurrentRun()) break;
        if (!claimed && idleIntervalMs > 0) {
          await this.sleep(idleIntervalMs, runAbort.signal);
        }
      } catch (err: any) {
        if (!isCurrentRun()) break;
        this.log.warn('Poll cycle error on runner %s: %s', this.runnerId, err?.message ?? err);
        await this.sleep(Math.max(idleIntervalMs, 3000), runAbort.signal);
      }
    }
  }

  /**
   * Surfaces the one coordinator-side misconfiguration that strands GitHub work: with no token
   * configured, every GitHub-remote task is withheld and this runner would otherwise just idle.
   */
  private noteCoordinatorCredentials(
    credentialsAvailable: boolean | undefined,
    leaseBlocked: 'missing_github_token' | undefined
  ): void {
    if (credentialsAvailable !== false) {
      this.warnedMissingLeaseCredential = false;
      return;
    }
    if (this.warnedMissingLeaseCredential) return;
    this.warnedMissingLeaseCredential = true;
    this.log.error(
      leaseBlocked === 'missing_github_token'
        ? 'Coordinator has no GitHub token configured: GitHub-remote tasks cannot be leased until one is set in the dashboard settings'
        : 'Coordinator reports no GitHub token configured: GitHub work will be refused until one is set in the dashboard settings'
    );
  }

  private scheduleAgyUpdateTimer(generation: number): void {
    this.agyUpdateScheduler.schedule(
      () => this.isRunning && this.runGeneration === generation,
      () => !this.pollInFlight && this.taskRun.executingTaskId === null
    );
  }

  /** Idle-only: an active poll or executing task owns the binary, so the refresh waits for idle. */
  public async runScheduledAgyUpdate(): Promise<boolean> {
    return this.agyUpdateScheduler.runNow(
      () => !this.pollInFlight && this.taskRun.executingTaskId === null
    );
  }

  private sleep(
    ms: number,
    signal: AbortSignal | undefined = this.abortController?.signal
  ): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** A 401/403 is terminal for the credential, so it is noted before the error propagates. */
  private async withCredentialTracking<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      this.noteCredentialRejection(err);
      throw err;
    }
  }

  /** Treats a 401/403 as terminal for this credential and backs polling off instead of looping. */
  private noteCredentialRejection(err: unknown): void {
    const status = (err as { response?: { status?: number } } | undefined)?.response?.status;
    if (status !== 401 && status !== 403) return;

    this.credentialRejectedUntil = Date.now() + CREDENTIAL_REJECT_BACKOFF_MS;
    if (this.warnedCredentialRejected) return;
    this.warnedCredentialRejected = true;
    this.log.warn(
      '[Blocked] The coordinator rejected this runner credential (HTTP %d). Pausing polling for %ds; mint a new registration token to rejoin.',
      status,
      CREDENTIAL_REJECT_BACKOFF_MS / 1000
    );
  }

  public stop(): void {
    this.isRunning = false;
    this.runGeneration += 1;
    this.agyUpdateScheduler.stop();
    this.abortController?.abort();
    this.taskRun.abort();
  }
}
