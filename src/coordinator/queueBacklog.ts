import { randomBytes } from 'node:crypto';
import {
  FINISHED_BACKLOG_STATUS_VALUES,
  type BacklogTaskRecord,
  type SwarmTask,
} from '../shared/contracts.js';
import { deleteRowById, type QueueContext } from './queueContext.js';
import { mapRowToBacklogTask } from './queueRows.js';
import { getTask, insertTaskRow, pruneOldTasks } from './queueSwarm.js';
import type {
  BacklogListOptions,
  BacklogOriginRef,
  CreateBacklogTaskInput,
  EnqueueTaskInput,
  UpdateBacklogTaskPatch,
} from './queueTypes.js';
import {
  bitFlag,
  coerceAttempts,
  coerceBacklogStatus,
  coerceBlockedBy,
  coerceCascade,
  coerceIssueNumber,
  coerceNullableString,
  coerceNumber,
  coerceTrimmedString,
  floorOr,
  patchFlag,
  settleStatusForAttempts,
} from './queueValues.js';

const ELIGIBLE_BACKLOG_SQL = `SELECT * FROM backlog_tasks
   WHERE status = 'pending' AND attempt_count < max_attempts
   ORDER BY priority_order ASC, task_number ASC, created_at ASC`;

const FINISHED_BACKLOG_PLACEHOLDERS = FINISHED_BACKLOG_STATUS_VALUES.map(() => '?').join(', ');

const buildBacklogFilter = (
  options: Omit<BacklogListOptions, 'limit' | 'offset'>
): {
  whereClause: string;
  params: any[];
} => {
  const conditions: string[] = [];
  const params: any[] = [];

  if (options.status) {
    conditions.push('status = ?');
    params.push(options.status);
  }
  if (options.scope) {
    const membership = options.scope === 'finished' ? 'IN' : 'NOT IN';
    conditions.push(`status ${membership} (${FINISHED_BACKLOG_PLACEHOLDERS})`);
    params.push(...FINISHED_BACKLOG_STATUS_VALUES);
  }

  const term = options.q?.trim();
  if (term) {
    const lowered = term.toLowerCase();
    // instr keeps `%` and `_` literal in a search term, where LIKE would widen them into wildcards.
    conditions.push(
      '(instr(lower(title), ?) > 0 OR instr(lower(prompt), ?) > 0 OR instr(lower(repository_id), ?) > 0)'
    );
    params.push(lowered, lowered, lowered);
  }

  return {
    whereClause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
};

export const listBacklogTasks = (
  ctx: QueueContext,
  options: BacklogListOptions = {}
): BacklogTaskRecord[] => {
  const { whereClause, params } = buildBacklogFilter(options);
  // Finished rows arrive while a page is being read, so the newest-first order keeps paging stable.
  const orderBy =
    options.scope === 'finished'
      ? 'ORDER BY task_number DESC, id DESC'
      : 'ORDER BY priority_order ASC, task_number ASC, created_at ASC';
  const pagedParams = [...params];
  let pageClause = '';
  if (options.limit !== undefined || options.offset !== undefined) {
    // SQLite reads a negative limit as unbounded, which is what an offset without a limit needs.
    const limit =
      options.limit === undefined ? -1 : Math.min(500, Math.max(1, floorOr(options.limit, 500)));
    pageClause = 'LIMIT ? OFFSET ?';
    pagedParams.push(limit, Math.max(0, floorOr(options.offset, 0)));
  }
  const query = ['SELECT * FROM backlog_tasks', whereClause, orderBy, pageClause]
    .filter(Boolean)
    .join(' ');
  const rows = ctx.rawDb.prepare(query).all(...pagedParams) as Array<Record<string, any>>;
  return rows.map((r) => mapRowToBacklogTask(r));
};

export const countBacklogTasks = (
  ctx: QueueContext,
  options: Omit<BacklogListOptions, 'limit' | 'offset'> = {}
): number => {
  const { whereClause, params } = buildBacklogFilter(options);
  const row = ctx.rawDb
    .prepare(`SELECT COUNT(*) AS c FROM backlog_tasks ${whereClause}`)
    .get(...params) as { c?: number } | undefined;
  return Number(row?.c ?? 0);
};

export const clearFinishedBacklogTasks = (ctx: QueueContext): number => {
  const info = ctx.rawDb
    .prepare(`DELETE FROM backlog_tasks WHERE status IN (${FINISHED_BACKLOG_PLACEHOLDERS})`)
    .run(...FINISHED_BACKLOG_STATUS_VALUES) as unknown as { changes?: number };
  return Number(info?.changes ?? 0);
};

export const getBacklogTask = (ctx: QueueContext, id: string): BacklogTaskRecord | undefined => {
  const row = ctx.rawDb.prepare('SELECT * FROM backlog_tasks WHERE id = ?').get(id) as
    Record<string, any> | undefined;
  return row ? mapRowToBacklogTask(row) : undefined;
};

export const listEligibleBacklogTasks = (ctx: QueueContext): BacklogTaskRecord[] => {
  const rows = ctx.rawDb.prepare(ELIGIBLE_BACKLOG_SQL).all() as Array<Record<string, any>>;
  return rows.map((r) => mapRowToBacklogTask(r));
};

export const getNextEligibleBacklogTask = (ctx: QueueContext): BacklogTaskRecord | undefined => {
  const row = ctx.rawDb.prepare(`${ELIGIBLE_BACKLOG_SQL} LIMIT 1`).get() as
    Record<string, any> | undefined;
  return row ? mapRowToBacklogTask(row) : undefined;
};

export const listDispatchedBacklogTasks = (ctx: QueueContext): BacklogTaskRecord[] => {
  const rows = ctx.rawDb
    .prepare(
      "SELECT * FROM backlog_tasks WHERE status IN ('dispatched', 'paused') AND swarm_task_id IS NOT NULL"
    )
    .all() as Array<Record<string, any>>;
  return rows.map((r) => mapRowToBacklogTask(r));
};

export const createBacklogTask = (
  ctx: QueueContext,
  input: CreateBacklogTaskInput
): BacklogTaskRecord => {
  const id = input.id ?? `backlog-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();
  // An empty cascade means "resolve the global default model at dispatch time".
  const cascade =
    Array.isArray(input.cascade) && input.cascade.length === 0 ? [] : coerceCascade(input.cascade);
  const autoCreatePr = bitFlag(input.autoCreatePr !== false);
  const priorityOrder = coerceNumber(input.priorityOrder, 0);
  const maxAttempts = coerceAttempts(input.maxAttempts, 2, 1);
  const githubIssueNumber = coerceIssueNumber(input.githubIssueNumber ?? null, null);
  const blockedBy = coerceBlockedBy(input.blockedBy, []);

  ctx.inTransaction(() => {
    const taskNumber = input.taskNumber ?? ctx.nextTaskNumber('backlog_tasks');

    ctx.rawDb
      .prepare(
        `INSERT INTO backlog_tasks (
          id, task_number, title, prompt, repository_id, models_json,
          auto_create_pr, priority_order, status,
          attempt_count, max_attempts, github_issue_number, github_issue_url,
          blocked_by_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        taskNumber,
        input.title.trim(),
        input.prompt.trim(),
        input.repositoryId.trim(),
        JSON.stringify(cascade),
        autoCreatePr,
        priorityOrder,
        maxAttempts,
        githubIssueNumber,
        input.githubIssueUrl ?? null,
        JSON.stringify(blockedBy),
        now,
        now
      );
  });

  return getBacklogTask(ctx, id)!;
};

export const updateBacklogTask = (
  ctx: QueueContext,
  id: string,
  patch: UpdateBacklogTaskPatch
): BacklogTaskRecord | undefined => {
  const existing = getBacklogTask(ctx, id);
  if (!existing) return undefined;

  const now = new Date().toISOString();
  const title = coerceTrimmedString(patch.title, existing.title);
  const prompt = coerceTrimmedString(patch.prompt, existing.prompt);
  const repositoryId = coerceTrimmedString(patch.repositoryId, existing.repositoryId);
  const cascade =
    patch.cascade === undefined
      ? existing.cascade
      : patch.cascade.length === 0
        ? []
        : coerceCascade(patch.cascade, existing.cascade[0]?.model);
  const autoCreatePr = patchFlag(patch.autoCreatePr, existing.autoCreatePr);
  const priorityOrder = coerceNumber(patch.priorityOrder, existing.priorityOrder);
  const requestedStatus = coerceBacklogStatus(patch.status ?? existing.status, existing.status);
  const attemptCount = coerceAttempts(patch.attemptCount, existing.attemptCount, 0);
  const maxAttempts = coerceAttempts(patch.maxAttempts, existing.maxAttempts, 1);
  const status =
    requestedStatus === 'pending'
      ? settleStatusForAttempts(attemptCount, maxAttempts)
      : requestedStatus;
  const lastError = coerceNullableString(patch.lastError, existing.lastError ?? null);
  const swarmTaskId = coerceNullableString(patch.swarmTaskId, existing.swarmTaskId ?? null);
  const githubIssueNumber = coerceIssueNumber(
    patch.githubIssueNumber,
    existing.githubIssueNumber ?? null
  );
  const githubIssueUrl = coerceNullableString(
    patch.githubIssueUrl,
    existing.githubIssueUrl ?? null
  );
  const blockedBy =
    patch.blockedBy === undefined ? existing.blockedBy : coerceBlockedBy(patch.blockedBy, []);

  ctx.rawDb
    .prepare(
      `UPDATE backlog_tasks
       SET title = ?,
           prompt = ?,
           repository_id = ?,
           models_json = ?,
           auto_create_pr = ?,
           priority_order = ?,
           status = ?,
           attempt_count = ?,
           max_attempts = ?,
           last_error = ?,
           swarm_task_id = ?,
           github_issue_number = ?,
           github_issue_url = ?,
           blocked_by_json = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .run(
      title,
      prompt,
      repositoryId,
      JSON.stringify(cascade),
      autoCreatePr,
      priorityOrder,
      status,
      attemptCount,
      maxAttempts,
      lastError,
      swarmTaskId,
      githubIssueNumber,
      githubIssueUrl,
      JSON.stringify(blockedBy),
      now,
      id
    );

  return getBacklogTask(ctx, id);
};

export const deleteBacklogTask = (ctx: QueueContext, id: string): boolean =>
  deleteRowById(ctx.rawDb, 'backlog_tasks', id);

// A tier that must also settle its origin row commits both writes here, because a crash between
// them strands the origin and wedges the tier behind a run nothing will ever settle.
export const spawnBacklogTask = (
  ctx: QueueContext,
  input: EnqueueTaskInput,
  origin: BacklogOriginRef
): SwarmTask => {
  const id = input.id ?? `task-${Date.now()}-${randomBytes(3).toString('hex')}`;
  ctx.inTransaction(() => {
    const current = getBacklogTask(ctx, origin.id);
    if (!current) {
      throw new Error(`Backlog origin ${origin.id} no longer exists`);
    }
    // Only a fresh dispatch consumes an attempt; a stacked spawn reuses the count.
    const spawnSpentAttempt = origin.attemptCount > current.attemptCount;
    insertTaskRow(ctx, id, input, spawnSpentAttempt);
    const settled = ctx.rawDb
      .prepare(
        `UPDATE backlog_tasks
         SET status = 'dispatched', attempt_count = ?, swarm_task_id = ?, last_error = NULL,
             updated_at = ?
         WHERE id = ?`
      )
      .run(origin.attemptCount, id, new Date().toISOString(), origin.id) as unknown as {
      changes?: number;
    };
    // Neither write may land alone, so a vanished origin rolls the task insert back with it.
    if ((settled?.changes ?? 0) === 0) {
      throw new Error(`Backlog origin ${origin.id} no longer exists`);
    }
  });
  pruneOldTasks(ctx);
  return getTask(ctx, id)!;
};
