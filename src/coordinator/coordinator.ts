import { EventEmitter } from 'node:events';
import type { ConfigStore } from '../config/store.js';
import {
  DEFAULT_AUTONOMY_QUENCH_MINUTES,
  DEFAULT_BACKLOG_AUTO_DISPATCH,
  DEFAULT_BACKLOG_MIN_HEADROOM_PERCENT,
} from '../shared/defaults.js';
import type { ModelCatalogProvider } from './catalog.js';
import { createBurnKickTracker } from './burnKick.js';
import { computeDispatchForecast } from './forecast.js';
import { removeIssueLabel } from './githubIssues.js';
import { logger, type Logger } from '../logs/logger.js';
import type { Notifier, DispatchStatusUpdate, InfoNotice } from '../notify/types.js';
import type { EarlyResetPool, SentryStateManager } from '../sentry/state.js';
import { snapshotsFromSentryState, type PoolGroup, type QuotaSnapshot } from '../sentry/models.js';
import {
  CANONICAL_AGY_MODELS,
  findPoolForGroup,
  poolGroupOfPoolId,
  resolveAvailableModelId,
  resolveConcreteModelId,
  resolveDefaultDispatchModel,
  resolvePoolGroupForModel,
  resolvePoolGroupForModelOrNull,
  type AgyModelCatalogEntry,
  type CascadeHop,
  type ModelEligibilityResult,
  type RoutineEligibilityStatus,
  type ScheduleMode,
} from './models.js';
import {
  createCoordinatorState,
  type CoordinatorCore,
  type CoordinatorState,
} from './coordinatorSupport.js';
import {
  dispatchContinuation,
  dispatchTask,
  evaluateEligibility,
  retryTask,
  type DispatchTaskRequest,
  type DispatchTaskResponse,
} from './coordinatorDispatch.js';
import { pollForTask, type RunnerPollRequest } from './coordinatorPoll.js';
import {
  promoteUnopenedRoutineCycles,
  routineEligibility,
  triggerEligibleRoutines,
  triggerRoutineRun,
} from './coordinatorRoutines.js';
import { triggerEligibleAutonomousTasks } from './coordinatorAutonomy.js';
import {
  reapStaleClaims,
  reconcileBacklogOrigins,
  reportTaskStatus,
} from './coordinatorLifecycle.js';
import type {
  CreateRegistrationTokenInput,
  ExchangeRegistrationTokenInput,
  RoutineTaskRecord,
  RunnerRegistrationTokenResult,
  SwarmRunnerRecord,
  SwarmTask,
  TaskStatusPatch,
} from './queue.js';
import { TaskQueue } from './queue.js';

export { clampPollTimeoutMs } from './coordinatorSupport.js';

interface CoordinatorOptions {
  configStore: ConfigStore;
  sentryState?: SentryStateManager;
  notifier?: Notifier;
  logger?: Logger;
  modelCatalog?: ModelCatalogProvider;
  issueLabelRemover?: typeof removeIssueLabel;
}

export class Coordinator {
  public readonly queue: TaskQueue;
  private readonly configStore: ConfigStore;
  private readonly sentryState?: SentryStateManager;
  private modelCatalog?: ModelCatalogProvider;
  private notifier?: Notifier;
  private readonly log: Logger;
  private readonly bus = new EventEmitter();
  private readonly burnKick: ReturnType<typeof createBurnKickTracker>;
  private readonly state: CoordinatorState;
  private readonly issueLabelRemover: typeof removeIssueLabel;
  private readonly core: CoordinatorCore;

  constructor(options: CoordinatorOptions) {
    this.issueLabelRemover = options.issueLabelRemover ?? removeIssueLabel;
    this.configStore = options.configStore;
    this.queue = new TaskQueue(options.configStore.getDatabase());
    this.sentryState = options.sentryState;
    this.modelCatalog = options.modelCatalog;
    this.notifier = options.notifier;
    this.log = options.logger ?? logger.child('coordinator');
    this.bus.setMaxListeners(100);
    this.burnKick = createBurnKickTracker({
      runtime: {
        get: (key) => this.queue.getRuntimeValue(key),
        set: (key, value) => this.queue.setRuntimeValue(key, value),
      },
      log: this.log,
      notifier: () => this.notifier,
      resolveConfig: () => this.configStore.resolveConfig(),
      getActivePools: () => this.getActivePools(),
    });
    this.state = createCoordinatorState();
    this.state.lastManualDispatchAt =
      Number(this.queue.getRuntimeValue('lastManualDispatchAt') ?? 0) || 0;
    this.state.autonomyQuenchUntil =
      Number(this.queue.getRuntimeValue('autonomyQuenchUntil') ?? 0) || 0;
    this.state.backlogRunArmed = this.queue.getRuntimeValue('backlogRunArmed') === '1';
    this.core = {
      configStore: this.configStore,
      queue: this.queue,
      sentryState: this.sentryState,
      log: this.log,
      bus: this.bus,
      burnKick: this.burnKick,
      state: this.state,
      retryInFlight: this.state.retryInFlight,
      issueLabelRemover: this.issueLabelRemover,
      getActivePools: () => this.getActivePools(),
      resolveDispatchModel: (model, configuredDefault) =>
        this.resolveDispatchModel(model, configuredDefault),
      activeModelCatalog: () => this.activeModelCatalog(),
      getAutonomyQuench: (nowMs) => this.getAutonomyQuench(nowMs),
      setLastManualDispatchAt: (timestampMs) => this.setLastManualDispatchAt(timestampMs),
      isBacklogRunArmed: () => this.isBacklogRunArmed(),
      disarmBacklogRun: () => this.disarmBacklogRun(),
      evaluateEligibility: (params) => this.evaluateEligibility(params),
      triggerEligibleRoutines: (snapshots) => this.triggerEligibleRoutines(snapshots),
      reconcileBacklogOrigins: () => this.reconcileBacklogOrigins(),
      notifyBestEffort: (update) => this.notifyBestEffort(update),
      notifyInfoBestEffort: (notice) => this.notifyInfoBestEffort(notice),
    };
  }

  public setNotifier(notifier: Notifier): void {
    this.notifier = notifier;
  }

  public setModelCatalog(catalog: ModelCatalogProvider): void {
    this.modelCatalog = catalog;
  }

  private activeModelCatalog(): readonly AgyModelCatalogEntry[] {
    const models = this.modelCatalog?.getModels() ?? [];
    return models.length > 0 ? models : CANONICAL_AGY_MODELS;
  }

  // The configured default can name a model this account tier withholds; resolve it to the newest
  // model the same pool group still serves, so a downgraded tier never dispatches an absent id.
  private resolveDispatchModel(model: string | undefined, configuredDefault: string): string {
    const catalog = this.activeModelCatalog();
    const fallback = resolveDefaultDispatchModel(configuredDefault, catalog);
    return resolveAvailableModelId(resolveConcreteModelId(model, fallback), catalog);
  }

  private async notifyBestEffort(update: DispatchStatusUpdate): Promise<void> {
    try {
      await this.notifier?.notifyDispatchStatus(update);
    } catch (notifyErr) {
      this.log.warn('Dispatch notification failed for %s: %s', update.taskId, notifyErr);
    }
  }

  private async notifyInfoBestEffort(notice: InfoNotice): Promise<void> {
    try {
      await this.notifier?.notifyInfo(notice);
    } catch (notifyErr) {
      this.log.warn('Info notification failed for %s: %s', notice.kind, notifyErr);
    }
  }

  public isBacklogRunArmed(): boolean {
    return this.state.backlogRunArmed;
  }

  private disarmBacklogRun(): void {
    if (!this.state.backlogRunArmed) return;
    this.state.backlogRunArmed = false;
    this.queue.setRuntimeValue('backlogRunArmed', '0');
  }

  public async setBacklogRunArmed(
    armed: boolean
  ): Promise<{ armed: boolean; spawnedCount: number }> {
    this.state.backlogRunArmed = armed;
    this.queue.setRuntimeValue('backlogRunArmed', armed ? '1' : '0');
    if (!armed) {
      return { armed: false, spawnedCount: 0 };
    }
    const pools = this.getActivePools();
    if (pools.length === 0) {
      return { armed: this.state.backlogRunArmed, spawnedCount: 0 };
    }
    const spawned = await this.triggerEligibleAutonomousTasks(pools);
    if (spawned.length > 0) {
      this.bus.emit('task:available');
    }
    return { armed: this.state.backlogRunArmed, spawnedCount: spawned.length };
  }

  public getLastManualDispatchAt(): number {
    return this.state.lastManualDispatchAt;
  }

  public getAutonomyQuench(nowMs: number = Date.now()): { quenched: boolean; remainingMs: number } {
    const quenchMinutes =
      this.configStore.resolveConfig().autonomyQuenchMinutes ?? DEFAULT_AUTONOMY_QUENCH_MINUTES;
    const autoRemainingMs =
      quenchMinutes > 0 && this.state.lastManualDispatchAt > 0
        ? Math.max(0, this.state.lastManualDispatchAt + quenchMinutes * 60_000 - nowMs)
        : 0;
    const manualRemainingMs =
      this.state.autonomyQuenchUntil > 0 ? Math.max(0, this.state.autonomyQuenchUntil - nowMs) : 0;
    const remainingMs = Math.max(autoRemainingMs, manualRemainingMs);
    return { quenched: remainingMs > 0, remainingMs };
  }

  public setLastManualDispatchAt(timestampMs: number): void {
    this.state.lastManualDispatchAt = timestampMs;
    this.queue.setRuntimeValue('lastManualDispatchAt', String(timestampMs));
  }

  public setAutonomyQuench(
    durationMinutes: number,
    nowMs: number = Date.now()
  ): { quenched: boolean; remainingMs: number; until: string | null } {
    const untilMs = durationMinutes > 0 ? nowMs + durationMinutes * 60_000 : 0;
    this.state.autonomyQuenchUntil = untilMs;
    this.queue.setRuntimeValue('autonomyQuenchUntil', String(untilMs));
    const status = this.getAutonomyQuench(nowMs);
    return {
      quenched: status.quenched,
      remainingMs: status.remainingMs,
      until: status.quenched ? new Date(nowMs + status.remainingMs).toISOString() : null,
    };
  }

  public clearAutonomyQuench(nowMs: number = Date.now()): {
    quenched: boolean;
    remainingMs: number;
    until: string | null;
  } {
    this.state.lastManualDispatchAt = 0;
    this.state.autonomyQuenchUntil = 0;
    this.queue.setRuntimeValue('lastManualDispatchAt', '0');
    this.queue.setRuntimeValue('autonomyQuenchUntil', '0');
    const pools = this.getActivePools();
    if (pools.length > 0) {
      void this.triggerEligibleAutonomousTasks(pools).catch((autonomyErr) =>
        this.log.error('Autonomous evaluator failed after clearing quench: %s', autonomyErr)
      );
      this.bus.emit('task:available');
    }
    const status = this.getAutonomyQuench(nowMs);
    return { quenched: status.quenched, remainingMs: status.remainingMs, until: null };
  }

  public getActivePools(): QuotaSnapshot[] {
    // A stale snapshot must not authorise dispatch: return nothing so eligibility fails closed.
    const intervalMs = (this.configStore.resolveConfig().quotaCheckIntervalSeconds ?? 60) * 1000;
    const maxAgeMs = Math.max(intervalMs * 2, 60_000);

    if (
      this.state.latestSnapshots.length > 0 &&
      Date.now() - this.state.lastSnapshotAt <= maxAgeMs
    ) {
      return this.state.latestSnapshots;
    }
    const state = this.sentryState?.getState();
    if (!state) return [];
    if (state.authRequired === true) return [];
    if (
      state.lastProbeSource !== 'connect_rpc' &&
      state.lastProbeSource !== 'acp' &&
      state.lastProbeSource !== 'cli'
    )
      return [];
    const probedAt = Date.parse(state.lastProbeAt);
    if (!Number.isFinite(probedAt) || Date.now() - probedAt > maxAgeMs) return [];
    return snapshotsFromSentryState(state);
  }

  public reapStaleClaims(): SwarmTask[] {
    return reapStaleClaims(this.core);
  }

  public onQuotaUpdated(snapshots: QuotaSnapshot[]): void {
    this.state.latestSnapshots = snapshots;
    this.state.lastSnapshotAt = Date.now();
    this.reapStaleClaims();
    promoteUnopenedRoutineCycles(this.core, snapshots);
    void this.triggerEligibleAutonomousTasks(snapshots).catch((autonomyErr) =>
      this.log.error('Autonomous evaluator failed: %s', autonomyErr)
    );
    this.bus.emit('task:available');
  }

  public onEarlyQuotaReset(earlyResets: EarlyResetPool[]): void {
    if (earlyResets.length === 0) return;

    const cycles = this.burnKick.readCycles();
    let changed = false;
    for (const pool of earlyResets) {
      // Burn-kick cycles are keyed by pool group, so a `<group>:<slug>` id must clear its group.
      for (const key of new Set([poolGroupOfPoolId(pool.poolId), pool.poolId])) {
        if (Object.hasOwn(cycles, key)) {
          delete cycles[key];
          changed = true;
        }
      }
    }
    if (changed) this.burnKick.writeCycles(cycles);

    const routines = this.queue.listRoutineTasks();
    if (routines.length === 0) return;

    const { defaultDispatchModel } = this.configStore.resolveConfig();
    for (const rt of routines) {
      const poolGroups = new Set<string>(
        rt.cascade.map((hop) =>
          resolvePoolGroupForModel(this.resolveDispatchModel(hop.model, defaultDispatchModel))
        )
      );

      // A cycle stamp outlives its reset time, so either one identifies the replenished cycle.
      const matchedGroups = new Set<string>();
      let resetTimeMatched = false;
      for (const pool of earlyResets) {
        const group = poolGroupOfPoolId(pool.poolId);
        if (!poolGroups.has(group)) continue;
        const timeMatched =
          pool.previousResetTime === rt.lastTriggeredResetTime ||
          pool.resetTime === rt.lastTriggeredResetTime;
        const cycleMatched = Object.keys(rt.lastTriggeredCycles ?? {}).some(
          (cycleKey) => poolGroupOfPoolId(cycleKey) === group
        );
        if (!timeMatched && !cycleMatched) continue;
        matchedGroups.add(group);
        if (timeMatched) resetTimeMatched = true;
      }
      if (matchedGroups.size === 0) continue;

      // Only the replenished groups forget their cycle; a sibling pool's stamp must survive.
      const survivingCycles = Object.fromEntries(
        Object.entries(rt.lastTriggeredCycles ?? {}).filter(
          ([cycleKey]) => !matchedGroups.has(poolGroupOfPoolId(cycleKey))
        )
      );
      this.queue.updateRoutineTask(rt.id, {
        lastTriggeredResetTime:
          resetTimeMatched || Object.keys(survivingCycles).length === 0
            ? null
            : (rt.lastTriggeredResetTime ?? null),
        lastTriggeredCycles: survivingCycles,
      });
    }
  }

  public seedOnResetRoutineCycles(
    rt: RoutineTaskRecord,
    options: { preserveExisting?: boolean } = {}
  ): RoutineTaskRecord {
    const resolved = this.configStore.resolveConfig();
    const activePools = this.getActivePools();
    const cycles: Record<string, string> = options.preserveExisting
      ? { ...(rt.lastTriggeredCycles ?? {}) }
      : {};
    const poolGroups = new Set<PoolGroup>();
    for (const hop of rt.cascade) {
      const model = this.resolveDispatchModel(hop.model, resolved.defaultDispatchModel);
      const poolGroup = resolvePoolGroupForModelOrNull(model);
      if (poolGroup) poolGroups.add(poolGroup);
    }
    for (const poolGroup of poolGroups) {
      const pool = findPoolForGroup(activePools, poolGroup);
      const resetTime = pool?.resetTime;
      if (!pool || !resetTime || !Number.isFinite(Date.parse(resetTime))) continue;
      const poolKey = pool.poolId || pool.poolGroup;
      if (Object.hasOwn(cycles, poolKey)) continue;
      cycles[poolKey] = resetTime;
    }
    return (
      this.queue.updateRoutineTask(rt.id, {
        lastTriggeredCycles: cycles,
        ...(options.preserveExisting ? {} : { lastTriggeredResetTime: null }),
      }) ?? rt
    );
  }

  public computeRoutineEligibility(
    rt: RoutineTaskRecord,
    snapshots?: QuotaSnapshot[]
  ): RoutineEligibilityStatus {
    return routineEligibility(this.core, rt, snapshots);
  }

  public async triggerEligibleAutonomousTasks(snapshots: QuotaSnapshot[]): Promise<SwarmTask[]> {
    return triggerEligibleAutonomousTasks(this.core, snapshots);
  }

  public triggerEligibleRoutines(snapshots: QuotaSnapshot[]): Promise<SwarmTask[]> {
    return triggerEligibleRoutines(this.core, snapshots);
  }

  /** Manual run: one task per targeted repository, skipping repos that already hold a live run. */
  public async triggerRoutineRun(rt: RoutineTaskRecord): Promise<DispatchTaskResponse> {
    return triggerRoutineRun(this.core, rt, (req) => this.dispatch(req));
  }

  public heartbeatTask(
    taskId: string,
    runnerId: string,
    leaseDurationMs?: number,
    outputTail?: string
  ): { task: SwarmTask; applied: boolean } | undefined {
    const result = this.queue.heartbeatTask(taskId, runnerId, leaseDurationMs, outputTail);
    if (result?.applied) this.bus.emit(`task:updated:${taskId}`, result.task);
    return result;
  }

  public getDispatchForecast(nowMs: number = Date.now()) {
    const resolved = this.configStore.resolveConfig();
    const quotas = this.getActivePools();
    const state = this.sentryState?.getState();
    const allRunners = this.queue.runners.listRunners();
    const runnerNames = new Map(allRunners.map((runner) => [runner.runnerId, runner.name]));
    const runnersOnline = allRunners.filter(
      (runner) => runner.enabled && runner.status !== 'offline'
    ).length;
    const activeRuns = this.queue.listActiveTasks().map((task) => ({
      id: task.id,
      title: task.title,
      poolGroup: task.poolGroup,
      startedAt: task.claimedAt ?? task.createdAt,
      runnerName: task.runnerId ? (runnerNames.get(task.runnerId) ?? null) : null,
    }));
    const pendingBacklog = this.queue.listEligibleBacklogTasks().map((item) => ({
      title: item.title,
      repositoryId: item.repositoryId,
      cascade: item.cascade,
      blockedBy: item.blockedBy,
    }));
    const activeBacklogRepositoryIds = this.queue
      .listActiveBacklogTasks()
      .map((task) => task.repositoryId);
    const routines = this.queue.listRoutineTasks().map((routine) => ({
      title: routine.title,
      cascade: routine.cascade,
      enabled: routine.enabled,
      eligibility: this.computeRoutineEligibility(routine, quotas),
    }));
    return computeDispatchForecast({
      nowMs,
      coordinatorEnabled: resolved.coordinatorEnabled !== false,
      routinesEnabled: resolved.routinesEnabled !== false,
      authRequired: Boolean(state?.authRequired),
      authErrorMessage: state?.authErrorMessage,
      quotas,
      defaultModel: resolved.defaultDispatchModel,
      minDispatchHeadroomPercent: resolved.minDispatchHeadroomPercent,
      quotaBurnMaxHours: resolved.quotaBurnMaxHours,
      allowOverage: Boolean(resolved.allowOverage),
      poolGroupPolicies: resolved.poolGroupPolicies,
      autonomy: this.getAutonomyQuench(nowMs),
      runnersOnline,
      activeRuns,
      catalog: this.activeModelCatalog(),
      backlog: {
        pendingItems: pendingBacklog,
        activeRepositoryIds: activeBacklogRepositoryIds,
        activeCount: this.queue.countActiveBacklogTasks(),
        concurrency: resolved.backlogConcurrency,
        autoDispatch:
          (resolved.backlogAutoDispatch ?? DEFAULT_BACKLOG_AUTO_DISPATCH) ||
          this.isBacklogRunArmed(),
        minHeadroomPercent: Math.max(
          resolved.backlogMinHeadroomPercent ?? DEFAULT_BACKLOG_MIN_HEADROOM_PERCENT,
          resolved.minDispatchHeadroomPercent ?? 0
        ),
      },
      routines,
    });
  }

  public evaluateEligibility(params: {
    model?: string;
    scheduleMode?: ScheduleMode;
    allowOverage?: boolean;
  }): ModelEligibilityResult {
    return evaluateEligibility(this.core, params);
  }

  public async dispatch(req: DispatchTaskRequest): Promise<DispatchTaskResponse> {
    return dispatchTask(this.core, req);
  }

  public async retryTask(task: SwarmTask): Promise<DispatchTaskResponse> {
    return retryTask(this.core, task, (req) => this.dispatch(req));
  }

  public async dispatchContinuation(params: {
    taskId?: string;
    branchName?: string;
    prompt: string;
    requestedBy?: string;
    requestedByUserId?: string;
    cascade?: CascadeHop[];
    repositoryName?: string;
    repositoryId?: string;
    scheduleMode?: ScheduleMode;
  }): Promise<DispatchTaskResponse> {
    return dispatchContinuation(this.core, params, (req) => this.dispatch(req));
  }

  public createRegistrationToken(
    input: CreateRegistrationTokenInput = {}
  ): RunnerRegistrationTokenResult {
    const res = this.queue.runners.createRegistrationToken(input);
    this.log.info(
      'Created one-time runner registration token %s (expires=%s)',
      res.id,
      res.expiresAt
    );
    return res;
  }

  public registerRunner(input: ExchangeRegistrationTokenInput): {
    runner: SwarmRunnerRecord;
    runnerToken: string;
  } | null {
    const result = this.queue.runners.exchangeRegistrationToken(input);
    this.log.info(
      'Registered swarm runner "%s" (%s, labels=%s)',
      result.runner.name,
      result.runner.runnerId,
      result.runner.labels.join(',') || 'none'
    );
    return result;
  }

  public authenticateRunner(providedToken?: string): {
    authenticated: boolean;
    runner?: SwarmRunnerRecord;
    viaSharedSecret?: boolean;
    isSharedSecret?: boolean;
  } {
    const resolved = this.configStore.resolveConfig();
    const res = this.queue.runners.authenticateRunner(providedToken, resolved.runnerSharedSecret);
    // A registration token is spent on first authenticated use, not on exchange, so a runner that
    // crashed before persisting runner.json can still re-exchange it.
    if (res.authenticated && res.runner) {
      this.queue.runners.markRegistrationTokenUsed(res.runner.runnerId);
    }
    return {
      ...res,
      isSharedSecret: res.viaSharedSecret,
    };
  }

  public async pollForTask(
    pollReq: RunnerPollRequest,
    abortSignal?: AbortSignal
  ): Promise<SwarmTask | null> {
    return pollForTask(this.core, pollReq, abortSignal);
  }

  public reconcileBacklogOrigins(): number {
    return reconcileBacklogOrigins(this.core);
  }

  public async cancelTask(
    taskId: string
  ): Promise<{ task: SwarmTask; applied: boolean } | undefined> {
    return this.reportTaskStatus(taskId, {
      status: 'aborted',
      error: 'Task aborted by user',
      message: `Task ${taskId} cancelled`,
    });
  }

  public async reportTaskStatus(
    taskId: string,
    patch: TaskStatusPatch & { message?: string }
  ): Promise<{ task: SwarmTask; applied: boolean } | undefined> {
    return reportTaskStatus(this.core, taskId, patch);
  }

  public listRunners(): SwarmRunnerRecord[] {
    return this.queue.runners.listRunners();
  }

  public setRunnerEnabled(runnerId: string, enabled: boolean): SwarmRunnerRecord | undefined {
    const updated = this.queue.runners.setRunnerEnabled(runnerId, enabled);
    if (updated) {
      this.log.info('Swarm runner "%s" (%s) enabled=%s', updated.name, runnerId, String(enabled));
      if (enabled) {
        this.bus.emit('task:available');
      }
    }
    return updated;
  }

  public revokeRunner(runnerId: string): boolean {
    const revoked = this.queue.runners.revokeRunner(runnerId);
    if (revoked) {
      this.log.info('Revoked swarm runner %s and returned any active claims to queue', runnerId);
      this.bus.emit('task:available');
    }
    return revoked;
  }
}
