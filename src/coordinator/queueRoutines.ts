import { randomBytes } from 'node:crypto';
import type { RoutineTaskRecord } from '../shared/contracts.js';
import { deleteRowById, type QueueContext } from './queueContext.js';
import { mapRowToRoutineTask } from './queueRows.js';
import type {
  CreateRoutineTaskInput,
  RoutineAuditRunRow,
  UpdateRoutineTaskPatch,
} from './queueTypes.js';
import {
  bitFlag,
  coerceCascade,
  coerceNonNegativeInt,
  coerceNullableString,
  coerceNumber,
  coercePrMode,
  coercePrPolicy,
  coerceRepoStrategy,
  coerceRepositoryIds,
  coerceTriggerMode,
  coerceTrimmedString,
  patchFlag,
} from './queueValues.js';

export const listRoutineTasks = (ctx: QueueContext): RoutineTaskRecord[] => {
  const rows = ctx.rawDb
    .prepare('SELECT * FROM routine_tasks ORDER BY sort_order ASC, task_number ASC, created_at ASC')
    .all() as Array<Record<string, any>>;
  return rows.map((r) => mapRowToRoutineTask(r));
};

export const getRoutineTask = (ctx: QueueContext, id: string): RoutineTaskRecord | undefined => {
  const row = ctx.rawDb.prepare('SELECT * FROM routine_tasks WHERE id = ?').get(id) as
    Record<string, any> | undefined;
  return row ? mapRowToRoutineTask(row) : undefined;
};

export const createRoutineTask = (
  ctx: QueueContext,
  input: CreateRoutineTaskInput
): RoutineTaskRecord => {
  const id = input.id ?? `routine-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();
  const cascade = coerceCascade(input.cascade);
  const autoCreatePr = bitFlag(input.autoCreatePr !== false);
  const prPolicy = coercePrPolicy(input.prPolicy) ?? 'inherit';
  const prMode = coercePrMode(input.prMode, 'per_run');
  const enabled = bitFlag(input.enabled !== false);
  const sortOrder = coerceNumber(input.sortOrder, 0);
  const triggerMode = coerceTriggerMode(input.triggerMode, 'pre_reset');
  const triggerHours =
    input.triggerBeforeResetHours === undefined || input.triggerBeforeResetHours === null
      ? null
      : coerceNumber(input.triggerBeforeResetHours, 0) || null;
  const minHeadroom =
    input.minHeadroomPercent === undefined || input.minHeadroomPercent === null
      ? null
      : coerceNumber(input.minHeadroomPercent, 0);
  const repositoryIds = coerceRepositoryIds(
    input.repositoryIds,
    input.repositoryId === undefined ? [] : [input.repositoryId]
  );
  const primaryRepositoryId = repositoryIds[0];
  if (primaryRepositoryId === undefined) {
    throw new Error('A routine task requires at least one non-empty repositoryId');
  }
  const repoStrategy = coerceRepoStrategy(input.repoStrategy, 'first_only');
  const repoCursor = coerceNonNegativeInt(input.repoCursor, 0);

  ctx.inTransaction(() => {
    const taskNumber = input.taskNumber ?? ctx.nextTaskNumber('routine_tasks');

    ctx.rawDb
      .prepare(
        `INSERT INTO routine_tasks (
          id, task_number, title, prompt, repository_id, repository_ids_json,
          repo_strategy, repo_cursor, models_json,
          auto_create_pr, pr_policy, pr_mode, enabled, sort_order,
          trigger_before_reset_hours, trigger_mode, min_headroom_percent, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        taskNumber,
        input.title.trim(),
        input.prompt.trim(),
        primaryRepositoryId,
        JSON.stringify(repositoryIds),
        repoStrategy,
        repoCursor,
        JSON.stringify(cascade),
        autoCreatePr,
        prPolicy,
        prMode,
        enabled,
        sortOrder,
        triggerHours,
        triggerMode,
        minHeadroom,
        now,
        now
      );
  });

  return getRoutineTask(ctx, id)!;
};

export const updateRoutineTask = (
  ctx: QueueContext,
  id: string,
  patch: UpdateRoutineTaskPatch
): RoutineTaskRecord | undefined => {
  const existing = getRoutineTask(ctx, id);
  if (!existing) return undefined;

  const now = new Date().toISOString();
  const title = coerceTrimmedString(patch.title, existing.title);
  const prompt = coerceTrimmedString(patch.prompt, existing.prompt);
  // `repositoryIds` is the source of truth; a legacy `repositoryId` patch replaces the whole list so
  // the two can never disagree about which repository the routine targets first.
  const fallbackIds =
    patch.repositoryId === undefined
      ? existing.repositoryIds
      : [coerceTrimmedString(patch.repositoryId, existing.repositoryId)];
  const candidates = coerceRepositoryIds(patch.repositoryIds, fallbackIds);
  const repositoryIds = candidates.length > 0 ? candidates : existing.repositoryIds;
  const repositoryId = repositoryIds[0] ?? existing.repositoryId;
  const repoStrategy = coerceRepoStrategy(patch.repoStrategy, existing.repoStrategy);
  const repoCursor = coerceNonNegativeInt(patch.repoCursor, existing.repoCursor);
  const cascade = coerceCascade(patch.cascade ?? existing.cascade, existing.cascade[0]!.model);
  const autoCreatePr = patchFlag(patch.autoCreatePr, existing.autoCreatePr);
  const prPolicy =
    patch.prPolicy === null
      ? 'inherit'
      : (coercePrPolicy(patch.prPolicy) ?? existing.prPolicy ?? 'inherit');
  const prMode = coercePrMode(patch.prMode, existing.prMode);
  const enabled = patchFlag(patch.enabled, existing.enabled);
  const sortOrder = coerceNumber(patch.sortOrder, existing.sortOrder);
  const triggerMode = coerceTriggerMode(patch.triggerMode, existing.triggerMode);
  const triggerHours =
    patch.triggerBeforeResetHours === null
      ? null
      : patch.triggerBeforeResetHours === undefined
        ? existing.triggerBeforeResetHours
        : coerceNumber(patch.triggerBeforeResetHours, 0) || existing.triggerBeforeResetHours;
  const minHeadroom =
    patch.minHeadroomPercent === null
      ? null
      : patch.minHeadroomPercent === undefined
        ? existing.minHeadroomPercent
        : coerceNumber(patch.minHeadroomPercent, 0);
  const lastReset = coerceNullableString(
    patch.lastTriggeredResetTime,
    existing.lastTriggeredResetTime ?? null
  );
  const lastTriggeredCyclesJson = JSON.stringify(
    patch.lastTriggeredCycles ?? existing.lastTriggeredCycles ?? {}
  );
  const lastTaskId = coerceNullableString(patch.lastTaskId, existing.lastTaskId ?? null);

  ctx.rawDb
    .prepare(
      `UPDATE routine_tasks
       SET title = ?,
           prompt = ?,
           repository_id = ?,
           repository_ids_json = ?,
           repo_strategy = ?,
           repo_cursor = ?,
           models_json = ?,
           auto_create_pr = ?,
           pr_policy = ?,
           pr_mode = ?,
           enabled = ?,
           sort_order = ?,
           trigger_before_reset_hours = ?,
           trigger_mode = ?,
           min_headroom_percent = ?,
           last_triggered_reset_time = ?,
           last_triggered_cycles_json = ?,
           last_task_id = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .run(
      title,
      prompt,
      repositoryId,
      JSON.stringify(repositoryIds),
      repoStrategy,
      repoCursor,
      JSON.stringify(cascade),
      autoCreatePr,
      prPolicy,
      prMode,
      enabled,
      sortOrder,
      triggerHours,
      triggerMode,
      minHeadroom,
      lastReset,
      lastTriggeredCyclesJson,
      lastTaskId,
      now,
      id
    );

  return getRoutineTask(ctx, id);
};

export const deleteRoutineTask = (ctx: QueueContext, id: string): boolean =>
  deleteRowById(ctx.rawDb, 'routine_tasks', id);

export const listRoutineAuditRuns = (ctx: QueueContext): RoutineAuditRunRow[] => {
  const rows = ctx.rawDb
    .prepare(
      "SELECT origin_id, status, duration_ms, total_tokens FROM swarm_tasks WHERE tier = 'routine' ORDER BY created_at ASC, id ASC"
    )
    .all() as Array<Record<string, any>>;
  return rows.map((row) => ({
    originId: row.origin_id == null ? null : String(row.origin_id),
    status: (row.status as RoutineAuditRunRow['status']) || 'queued',
    durationMs: Number(row.duration_ms ?? 0) || 0,
    totalTokens: row.total_tokens == null ? null : Number(row.total_tokens),
  }));
};
