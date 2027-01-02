import { randomBytes } from 'node:crypto';
import type { AppDatabase } from '../storage/db.js';
import { applyMigrations } from '../storage/migrations.js';
import type { BacklogStatus, TaskTier } from './models.js';
import type {
  BacklogTaskRecord,
  RoutineTaskRecord,
  RunnerExtensionsBundle,
  RunnerExtensionRecord,
  RunnerRegistrationTokenResult,
  RunnerSystemInfo,
  SwarmRunnerRecord,
  SwarmTask,
  TrackedPrRecord,
} from '../shared/contracts.js';
import type {
  RepositoryReconciliationPlan,
  RepositoryReconciliationResult,
} from './repositoryReconcile.js';
import {
  clearFinishedBacklogTasks,
  countBacklogTasks,
  createBacklogTask,
  deleteBacklogTask,
  getBacklogTask,
  getNextEligibleBacklogTask,
  listBacklogTasks,
  listDispatchedBacklogTasks,
  listEligibleBacklogTasks,
  spawnBacklogTask,
  updateBacklogTask,
} from './queueBacklog.js';
import { QueueContext } from './queueContext.js';
import { reconcileRepositoryReferences } from './queueReconcile.js';
import {
  createRoutineTask,
  deleteRoutineTask,
  getRoutineTask,
  listRoutineAuditRuns,
  listRoutineTasks,
  updateRoutineTask,
} from './queueRoutines.js';
import {
  claimNext,
  countActiveBacklogTasks,
  countTasks,
  deleteTask,
  getLatestTaskForOrigin,
  getTask,
  hasActiveTaskForBranch,
  hasActiveTaskForOrigin,
  hasActiveTaskForOriginRepo,
  hasDeliveredRunForOrigin,
  heartbeatTask,
  insertTaskRow,
  listActiveBacklogTasks,
  listActiveTasks,
  listTasks,
  pruneOldTasks,
  reapExpiredQueuedTasks,
  reapStaleClaims,
  taskSpawnSpentAttempt,
  transferSpawnSpentAttempt,
  updateTaskStatus,
} from './queueSwarm.js';
import {
  createRunnerExtension,
  deleteRunnerExtension,
  getRunnerExtension,
  getRunnerExtensionsBundle,
  getRunnerExtensionsHash,
  listRunnerExtensions,
  updateRunnerExtension,
  type CreateRunnerExtensionInput,
  type ListRunnerExtensionsOptions,
  type UpdateRunnerExtensionPatch,
} from './queueExtensions.js';
import {
  findOpenTrackedPrForOriginRepo,
  getTrackedPr,
  listOpenTrackedPrs,
  listTrackedPrs,
  pruneOldTrackedPrs,
  recordTrackedPrHealAttempt,
  updateTrackedPrState,
  upsertTrackedPrFromTask,
  type TrackedPrListOptions,
  type UpdateTrackedPrStateInput,
} from './queueTrackedPrs.js';
import type {
  BacklogListOptions as BacklogListOptionsBase,
  BacklogScope,
  ClaimTaskOptions,
  CreateBacklogTaskInput,
  CreateRoutineTaskInput,
  EnqueueTaskInput as EnqueueTaskInputBase,
  RoutineAuditRunRow,
  TaskListFilters,
  TaskListOptions,
  TaskStatusPatch,
  UpdateBacklogTaskPatch,
  UpdateRoutineTaskPatch,
} from './queueTypes.js';
import { RunnerRegistry } from './runnerRegistry.js';

export type { TaskTier, BacklogStatus };

export type {
  BacklogTaskRecord,
  RoutineTaskRecord,
  RunnerExtensionsBundle,
  RunnerExtensionRecord,
  RunnerRegistrationTokenResult,
  RunnerSystemInfo,
  SwarmRunnerRecord,
  SwarmTask,
};

export type { BacklogScope, RoutineAuditRunRow, TaskStatusPatch };

export interface EnqueueTaskInput extends EnqueueTaskInputBase {
  tier?: TaskTier;
}

export interface BacklogListOptions extends BacklogListOptionsBase {
  status?: BacklogStatus;
}

export { OUTPUT_CAP, capOutput } from './queueValues.js';

export class TaskQueue {
  public readonly runners: RunnerRegistry;
  private readonly ctx: QueueContext;

  constructor(database: AppDatabase) {
    const rawDb = database.getRawDb();
    applyMigrations(rawDb);
    this.ctx = new QueueContext(rawDb);
    this.runners = new RunnerRegistry(rawDb, (fn) => this.ctx.inTransaction(fn));
  }

  public getRuntimeValue(key: string): string | undefined {
    const row = this.ctx.rawDb.prepare('SELECT value FROM runtime_state WHERE key = ?').get(key) as
      { value?: string } | undefined;
    return row?.value ?? undefined;
  }

  public inTransaction<T>(fn: () => T): T {
    return this.ctx.inTransaction(fn);
  }

  public setRuntimeValue(key: string, value: string): void {
    this.ctx.rawDb
      .prepare(
        `INSERT INTO runtime_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, value, new Date().toISOString());
  }

  public enqueue(input: EnqueueTaskInput): SwarmTask {
    const id = input.id ?? `task-${Date.now()}-${randomBytes(3).toString('hex')}`;
    this.ctx.inTransaction(() => insertTaskRow(this.ctx, id, input));
    this.pruneOldTasks();
    return this.getTask(id)!;
  }

  public spawnBacklogTask(
    input: EnqueueTaskInput,
    origin: { id: string; attemptCount: number }
  ): SwarmTask {
    return spawnBacklogTask(this.ctx, input, origin);
  }

  public pruneOldTasks(keepTerminalCount = 250): void {
    pruneOldTasks(this.ctx, keepTerminalCount);
  }

  public getTask(id: string): SwarmTask | undefined {
    return getTask(this.ctx, id);
  }

  public getLatestTaskForOrigin(
    originId: string,
    poolGroup?: string,
    repositoryId?: string
  ): SwarmTask | undefined {
    return getLatestTaskForOrigin(this.ctx, originId, poolGroup, repositoryId);
  }

  public hasDeliveredRunForOrigin(originId: string): boolean {
    return hasDeliveredRunForOrigin(this.ctx, originId);
  }

  public taskSpawnSpentAttempt(taskId: string): boolean {
    return taskSpawnSpentAttempt(this.ctx, taskId);
  }

  public transferSpawnSpentAttempt(fromTaskId: string, originId: string): boolean {
    return transferSpawnSpentAttempt(this.ctx, fromTaskId, originId);
  }

  public hasActiveTaskForOrigin(originId: string, excludeTaskId?: string): boolean {
    return hasActiveTaskForOrigin(this.ctx, originId, excludeTaskId);
  }

  public hasActiveTaskForOriginRepo(originId: string, repositoryId: string): boolean {
    return hasActiveTaskForOriginRepo(this.ctx, originId, repositoryId);
  }

  public hasActiveTaskForBranch(repositoryId: string, branchName: string): boolean {
    return hasActiveTaskForBranch(this.ctx, repositoryId, branchName);
  }

  public countActiveBacklogTasks(): number {
    return countActiveBacklogTasks(this.ctx);
  }

  public listActiveBacklogTasks(): SwarmTask[] {
    return listActiveBacklogTasks(this.ctx);
  }

  public listActiveTasks(): SwarmTask[] {
    return listActiveTasks(this.ctx);
  }

  public listTasks(options: TaskListOptions = {}): SwarmTask[] {
    return listTasks(this.ctx, options);
  }

  public countTasks(options: TaskListFilters = {}): number {
    return countTasks(this.ctx, options);
  }

  public deleteTask(id: string): { deleted: boolean; reason?: 'not_found' | 'active' } {
    return deleteTask(this.ctx, this, id);
  }

  public claimNext(options: ClaimTaskOptions): SwarmTask | null {
    return claimNext(this.ctx, this.runners, this, options);
  }

  public updateTaskStatus(
    taskId: string,
    patch: TaskStatusPatch,
    options: { preserveRunnerLastSeen?: boolean } = {}
  ): { task: SwarmTask; applied: boolean } | undefined {
    return updateTaskStatus(this.ctx, this.runners, taskId, patch, options);
  }

  public heartbeatTask(
    taskId: string,
    runnerId: string,
    leaseDurationMs?: number,
    outputTail?: string
  ): { task: SwarmTask; applied: boolean } | undefined {
    return heartbeatTask(this.ctx, this.runners, taskId, runnerId, leaseDurationMs, outputTail);
  }

  public reapExpiredQueuedTasks(nowMs = Date.now()): SwarmTask[] {
    return reapExpiredQueuedTasks(this.ctx, this, nowMs);
  }

  public reapStaleClaims(leaseTimeoutMs = 10 * 60 * 1000, nowMs = Date.now()): SwarmTask[] {
    return reapStaleClaims(this.ctx, this.runners, leaseTimeoutMs, nowMs);
  }

  public listBacklogTasks(options: BacklogListOptions = {}): BacklogTaskRecord[] {
    return listBacklogTasks(this.ctx, options);
  }

  public countBacklogTasks(options: Omit<BacklogListOptions, 'limit' | 'offset'> = {}): number {
    return countBacklogTasks(this.ctx, options);
  }

  public clearFinishedBacklogTasks(): number {
    return clearFinishedBacklogTasks(this.ctx);
  }

  public getBacklogTask(id: string): BacklogTaskRecord | undefined {
    return getBacklogTask(this.ctx, id);
  }

  public listEligibleBacklogTasks(): BacklogTaskRecord[] {
    return listEligibleBacklogTasks(this.ctx);
  }

  public getNextEligibleBacklogTask(): BacklogTaskRecord | undefined {
    return getNextEligibleBacklogTask(this.ctx);
  }

  public listDispatchedBacklogTasks(): BacklogTaskRecord[] {
    return listDispatchedBacklogTasks(this.ctx);
  }

  public createBacklogTask(input: CreateBacklogTaskInput): BacklogTaskRecord {
    return createBacklogTask(this.ctx, input);
  }

  public updateBacklogTask(
    id: string,
    patch: UpdateBacklogTaskPatch
  ): BacklogTaskRecord | undefined {
    return updateBacklogTask(this.ctx, id, patch);
  }

  public deleteBacklogTask(id: string): boolean {
    return deleteBacklogTask(this.ctx, id);
  }

  public listRoutineTasks(): RoutineTaskRecord[] {
    return listRoutineTasks(this.ctx);
  }

  public getRoutineTask(id: string): RoutineTaskRecord | undefined {
    return getRoutineTask(this.ctx, id);
  }

  public createRoutineTask(input: CreateRoutineTaskInput): RoutineTaskRecord {
    return createRoutineTask(this.ctx, input);
  }

  public updateRoutineTask(
    id: string,
    patch: UpdateRoutineTaskPatch
  ): RoutineTaskRecord | undefined {
    return updateRoutineTask(this.ctx, id, patch);
  }

  public deleteRoutineTask(id: string): boolean {
    return deleteRoutineTask(this.ctx, id);
  }

  public listRoutineAuditRuns(): RoutineAuditRunRow[] {
    return listRoutineAuditRuns(this.ctx);
  }

  public reconcileRepositoryReferences(
    plan: RepositoryReconciliationPlan
  ): RepositoryReconciliationResult {
    return reconcileRepositoryReferences(this.ctx, plan);
  }

  public upsertTrackedPrFromTask(task: SwarmTask): TrackedPrRecord | undefined {
    return upsertTrackedPrFromTask(this.ctx, task);
  }

  public getTrackedPr(repositoryId: string, prNumber: number): TrackedPrRecord | undefined {
    return getTrackedPr(this.ctx, repositoryId, prNumber);
  }

  public listTrackedPrs(options: TrackedPrListOptions = {}): TrackedPrRecord[] {
    return listTrackedPrs(this.ctx, options);
  }

  public listOpenTrackedPrs(): TrackedPrRecord[] {
    return listOpenTrackedPrs(this.ctx);
  }

  public findOpenTrackedPrForOriginRepo(
    originId: string,
    repositoryId: string
  ): TrackedPrRecord | undefined {
    return findOpenTrackedPrForOriginRepo(this.ctx, originId, repositoryId);
  }

  public updateTrackedPrState(input: UpdateTrackedPrStateInput): TrackedPrRecord | undefined {
    return updateTrackedPrState(this.ctx, input);
  }

  public recordTrackedPrHealAttempt(
    repositoryId: string,
    prNumber: number,
    headSha: string | null
  ): TrackedPrRecord | undefined {
    return recordTrackedPrHealAttempt(this.ctx, repositoryId, prNumber, headSha);
  }

  public pruneOldTrackedPrs(olderThanDays = 7, nowMs = Date.now()): number {
    return pruneOldTrackedPrs(this.ctx, olderThanDays, nowMs);
  }

  public listRunnerExtensions(options: ListRunnerExtensionsOptions = {}): RunnerExtensionRecord[] {
    return listRunnerExtensions(this.ctx, options);
  }

  public getRunnerExtension(id: string): RunnerExtensionRecord | undefined {
    return getRunnerExtension(this.ctx, id);
  }

  public createRunnerExtension(input: CreateRunnerExtensionInput): RunnerExtensionRecord {
    return createRunnerExtension(this.ctx, input);
  }

  public updateRunnerExtension(
    id: string,
    patch: UpdateRunnerExtensionPatch
  ): RunnerExtensionRecord | undefined {
    return updateRunnerExtension(this.ctx, id, patch);
  }

  public deleteRunnerExtension(id: string): boolean {
    return deleteRunnerExtension(this.ctx, id);
  }

  public getRunnerExtensionsBundle(): RunnerExtensionsBundle {
    return getRunnerExtensionsBundle(this.ctx);
  }

  public getRunnerExtensionsHash(): string {
    return getRunnerExtensionsHash(this.ctx);
  }
}

export { RunnerExtensionError } from './queueExtensions.js';

export { RegistrationTokenError } from './runnerRegistry.js';
export type {
  CreateRegistrationTokenInput,
  ExchangeRegistrationTokenInput,
} from './runnerRegistry.js';
