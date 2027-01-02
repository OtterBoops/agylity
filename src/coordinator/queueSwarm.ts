import { HEARTBEAT_TAIL_BYTES, type CascadeHop, type SwarmTask } from '../shared/contracts.js';
import { headWindow, tailWindow } from '../shared/text.js';
import { resolveTaskTitle } from '../shared/titles.js';
import { isHttpUrl } from '../shared/urls.js';
import { SWARM_TASK_COLUMNS } from '../storage/migrations.js';
import { settleBacklogOrigin, type BacklogOriginStore } from './backlogOrigin.js';
import {
  isTerminalTaskStatus,
  resolvePoolGroupForModel,
  resolveReasoningEffortForModel,
  TERMINAL_TASK_STATUSES,
  type ReasoningEffort,
  type ScheduleMode,
  type TaskTier,
} from './models.js';
import type { QueueContext } from './queueContext.js';
import { mapRowToTask } from './queueRows.js';
import type {
  ClaimTaskOptions,
  EnqueueTaskInput,
  TaskListFilters,
  TaskListOptions,
  TaskStatusPatch,
} from './queueTypes.js';
import { bitFlag, capOutput, coerceCascade, escapeLikeTerm } from './queueValues.js';
import type { RunnerRegistry } from './runnerRegistry.js';

const TASK_LIST_COLUMNS = [
  ...SWARM_TASK_COLUMNS.filter((column) => column.name !== 'output').map((column) => column.name),
  "CASE WHEN status = 'no_changes' THEN output END AS output_tail",
].join(', ');

const TERMINAL_STATUS_SQL = TERMINAL_TASK_STATUSES.map((s) => `'${s}'`).join(', ');
const ACTIVE_STATUS_SQL = "'queued', 'claimed', 'executing'";

// Assumes the caller holds the write transaction, so a spawn can add its own origin write to it.
export const insertTaskRow = (
  ctx: QueueContext,
  id: string,
  input: EnqueueTaskInput,
  spawnSpentAttempt = false
): void => {
  const now = new Date().toISOString();
  const repoId = (input.repositoryId || input.repositoryName).trim();
  const repoName = input.repositoryName.trim();
  const repoPath = (input.repositoryPath || `/repos/${repoId}`).trim();
  const defaultBranch = (input.defaultBranch || 'main').trim();
  const prompt = headWindow(input.prompt, 20000);
  const requestedBy = (input.requestedBy || 'web-ui').trim();
  const prPolicy = input.prPolicy ?? 'inherit';
  const scheduleMode: ScheduleMode = input.scheduleMode ?? 'immediate';
  const requiredLabels = Array.from(
    new Set((input.requiredLabels ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean))
  );
  const cascade = coerceCascade(input.cascade);
  const primaryHop = cascade[0]!;
  const model = primaryHop.model;
  const poolGroup = resolvePoolGroupForModel(model);
  const effort: ReasoningEffort = primaryHop.effort;
  const allowOverage = Boolean(input.allowOverage);
  const pushBranch = input.pushBranch !== false;
  const autoCreatePr = input.autoCreatePr !== false;

  const title = resolveTaskTitle(input.title, prompt);
  const tier: TaskTier = input.tier ?? 'immediate';
  const originId = input.originId ?? null;
  const originNumber = input.originNumber ?? null;
  const originTitle = input.originTitle ?? null;
  const originIssueNumber = input.originIssueNumber ?? null;

  const taskNumber = input.taskNumber ?? ctx.nextTaskNumber('swarm_tasks');
  ctx.rawDb
    .prepare(
      `INSERT INTO swarm_tasks (
      id, task_number, title, tier, origin_id, origin_number, origin_title, origin_issue_number,
      created_at, updated_at, repository_id, repository_name, repository_path,
      clone_url, default_branch, prompt, requested_by, pr_policy, schedule_mode,
      required_labels_json, model, candidate_models_json, pool_group, effort, allow_overage,
      push_branch, auto_create_pr, continue_branch, existing_pr_url, expires_at, spawn_spent_attempt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      taskNumber,
      title,
      tier,
      originId,
      originNumber,
      originTitle,
      originIssueNumber,
      now,
      now,
      repoId,
      repoName,
      repoPath,
      input.cloneUrl ?? null,
      defaultBranch,
      prompt,
      requestedBy,
      prPolicy,
      scheduleMode,
      JSON.stringify(requiredLabels),
      model,
      JSON.stringify(cascade),
      poolGroup,
      effort,
      allowOverage ? 1 : 0,
      pushBranch ? 1 : 0,
      autoCreatePr ? 1 : 0,
      input.continueBranch ?? null,
      input.existingPrUrl ?? null,
      input.expiresAt ?? null,
      bitFlag(spawnSpentAttempt)
    );
};

export const pruneOldTasks = (ctx: QueueContext, keepTerminalCount = 250): void => {
  try {
    ctx.rawDb
      .prepare(
        `DELETE FROM swarm_tasks
         WHERE status IN (${TERMINAL_STATUS_SQL})
           AND id NOT IN (
             SELECT id FROM swarm_tasks
             WHERE status IN (${TERMINAL_STATUS_SQL})
             ORDER BY updated_at DESC
             LIMIT ?
           )
           -- The terminal row is the reconciler's proof its backlog origin ran; dropping it re-dispatches work.
           AND NOT (
             tier = 'backlog'
             AND origin_id IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM backlog_tasks AS b
               WHERE b.id = swarm_tasks.origin_id AND b.status IN ('dispatched', 'paused')
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM routine_tasks AS r
             WHERE r.last_task_id = swarm_tasks.id
           )`
      )
      .run(keepTerminalCount);
  } catch {}
};

export const getTask = (ctx: QueueContext, id: string): SwarmTask | undefined => {
  const row = ctx.rawDb.prepare('SELECT * FROM swarm_tasks WHERE id = ?').get(id) as
    Record<string, any> | undefined;
  return row ? mapRowToTask(row) : undefined;
};

export const getLatestTaskForOrigin = (
  ctx: QueueContext,
  originId: string,
  poolGroup?: string,
  repositoryId?: string
): SwarmTask | undefined => {
  const clauses = ['origin_id = ?'];
  const params: string[] = [originId];
  if (poolGroup) {
    clauses.push('pool_group = ?');
    params.push(poolGroup);
  }
  if (repositoryId) {
    clauses.push('repository_id = ?');
    params.push(repositoryId);
  }
  const row = ctx.rawDb
    .prepare(
      `SELECT * FROM swarm_tasks
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(...params) as Record<string, any> | undefined;
  return row ? mapRowToTask(row) : undefined;
};

// A delivered run or an open PR finishes the origin; a later failed stacked run must not re-dispatch it.
export const hasDeliveredRunForOrigin = (ctx: QueueContext, originId: string): boolean => {
  const row = ctx.rawDb
    .prepare(
      `SELECT 1 AS delivered FROM swarm_tasks
       WHERE origin_id = ? AND (status IN ('completed', 'no_changes') OR pr_url IS NOT NULL)
       LIMIT 1`
    )
    .get(originId) as { delivered?: number } | undefined;
  return row?.delivered === 1;
};

// Whether this task's own spawn consumed a backlog attempt (stacked spawns never do).
export const taskSpawnSpentAttempt = (ctx: QueueContext, taskId: string): boolean => {
  const row = ctx.rawDb
    .prepare('SELECT spawn_spent_attempt FROM swarm_tasks WHERE id = ?')
    .get(taskId) as { spawn_spent_attempt?: number } | undefined;
  return Number(row?.spawn_spent_attempt) === 1;
};

/** Hands a refundable spawn-attempt flag to one surviving active sibling for the same origin. */
export const transferSpawnSpentAttempt = (
  ctx: QueueContext,
  fromTaskId: string,
  originId: string
): boolean => {
  return ctx.inTransaction(() => {
    if (!taskSpawnSpentAttempt(ctx, fromTaskId)) return false;
    const recipient = ctx.rawDb
      .prepare(
        `SELECT id FROM swarm_tasks
         WHERE origin_id = ? AND id != ? AND status NOT IN (${TERMINAL_STATUS_SQL})
           AND spawn_spent_attempt = 0
         ORDER BY created_at ASC, rowid ASC
         LIMIT 1`
      )
      .get(originId, fromTaskId) as { id?: string } | undefined;
    if (!recipient?.id) return false;
    ctx.rawDb
      .prepare('UPDATE swarm_tasks SET spawn_spent_attempt = 0 WHERE id = ?')
      .run(fromTaskId);
    ctx.rawDb
      .prepare('UPDATE swarm_tasks SET spawn_spent_attempt = 1 WHERE id = ?')
      .run(recipient.id);
    return true;
  });
};

export const hasActiveTaskForOrigin = (
  ctx: QueueContext,
  originId: string,
  excludeTaskId?: string
): boolean => {
  const row = ctx.rawDb
    .prepare(
      `SELECT 1 AS active FROM swarm_tasks
       WHERE origin_id = ? AND status NOT IN (${TERMINAL_STATUS_SQL})
       ${excludeTaskId ? 'AND id != ?' : ''}
       LIMIT 1`
    )
    .get(...(excludeTaskId ? [originId, excludeTaskId] : [originId])) as
    { active?: number } | undefined;
  return row?.active === 1;
};

/** The per-repository half of the origin guard, so a `parallel` fan-out cannot double up on one repo. */
export const hasActiveTaskForOriginRepo = (
  ctx: QueueContext,
  originId: string,
  repositoryId: string
): boolean => {
  const row = ctx.rawDb
    .prepare(
      `SELECT 1 AS active FROM swarm_tasks
       WHERE origin_id = ? AND repository_id = ? AND status NOT IN (${TERMINAL_STATUS_SQL})
       LIMIT 1`
    )
    .get(originId, repositoryId) as { active?: number } | undefined;
  return row?.active === 1;
};

export const hasActiveTaskForBranch = (
  ctx: QueueContext,
  repositoryId: string,
  branchName: string
): boolean => {
  const row = ctx.rawDb
    .prepare(
      `SELECT 1 AS active FROM swarm_tasks
       WHERE repository_id = ?
         AND (branch_name = ? OR continue_branch = ?)
         AND status IN (${ACTIVE_STATUS_SQL})
       LIMIT 1`
    )
    .get(repositoryId, branchName, branchName) as { active?: number } | undefined;
  return row?.active === 1;
};

// Active statuses are the exact complement of TERMINAL_TASK_STATUSES; using IN lets SQLite seek idx_swarm_tasks_queue.
export const countActiveBacklogTasks = (ctx: QueueContext): number => {
  const row = ctx.rawDb
    .prepare(
      `SELECT COUNT(*) AS active FROM swarm_tasks
       WHERE tier = 'backlog' AND status IN (${ACTIVE_STATUS_SQL})`
    )
    .get() as { active?: number } | undefined;
  return Number(row?.active ?? 0);
};

export const listActiveBacklogTasks = (ctx: QueueContext): SwarmTask[] => {
  const rows = ctx.rawDb
    .prepare(
      `SELECT * FROM swarm_tasks
       WHERE tier = 'backlog' AND status IN (${ACTIVE_STATUS_SQL})`
    )
    .all() as Array<Record<string, any>>;
  return rows.map((row) => mapRowToTask(row));
};

export const listActiveTasks = (ctx: QueueContext): SwarmTask[] => {
  const rows = ctx.rawDb
    .prepare(
      `SELECT * FROM swarm_tasks
       WHERE status IN ('claimed', 'executing')
       ORDER BY COALESCE(claimed_at, created_at) ASC`
    )
    .all() as Array<Record<string, any>>;
  return rows.map((row) => mapRowToTask(row));
};

const buildTaskFilter = (options: TaskListFilters): { whereClause: string; params: any[] } => {
  const conditions: string[] = [];
  const params: any[] = [];

  if (options.statuses && options.statuses.length > 0) {
    conditions.push(`status IN (${options.statuses.map(() => '?').join(', ')})`);
    params.push(...options.statuses);
  } else if (options.status) {
    conditions.push('status = ?');
    params.push(options.status);
  }
  if (options.scheduleMode) {
    conditions.push('schedule_mode = ?');
    params.push(options.scheduleMode);
  }
  if (options.taskNumber !== undefined && Number.isFinite(options.taskNumber)) {
    conditions.push('task_number = ?');
    params.push(Math.trunc(options.taskNumber));
  }

  const term = options.q?.trim();
  if (term) {
    const pattern = `%${escapeLikeTerm(term)}%`;
    conditions.push(
      "(title LIKE ? ESCAPE '\\' OR repository_name LIKE ? ESCAPE '\\' OR origin_title LIKE ? ESCAPE '\\' OR model LIKE ? ESCAPE '\\')"
    );
    params.push(pattern, pattern, pattern, pattern);
  }

  return {
    whereClause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
};

export const listTasks = (ctx: QueueContext, options: TaskListOptions = {}): SwarmTask[] => {
  const requestedLimit = options.limit ?? 50;
  const limit = Math.min(
    Math.max(1, Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : 50),
    500
  );
  const requestedOffset = options.offset ?? 0;
  const offset = Math.max(0, Number.isFinite(requestedOffset) ? Math.floor(requestedOffset) : 0);
  const { whereClause, params } = buildTaskFilter(options);

  const rows = ctx.rawDb
    .prepare(
      `SELECT ${TASK_LIST_COLUMNS} FROM swarm_tasks ${whereClause} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as Array<Record<string, any>>;
  return rows.map((r) => mapRowToTask(r));
};

export const countTasks = (ctx: QueueContext, options: TaskListFilters = {}): number => {
  const { whereClause, params } = buildTaskFilter(options);
  const row = ctx.rawDb
    .prepare(`SELECT COUNT(*) AS c FROM swarm_tasks ${whereClause}`)
    .get(...params) as { c?: number } | undefined;
  return Number(row?.c ?? 0);
};

export const deleteTask = (
  ctx: QueueContext,
  store: BacklogOriginStore,
  id: string
): { deleted: boolean; reason?: 'not_found' | 'active' } => {
  return ctx.inTransaction(() => {
    const row = ctx.rawDb
      .prepare('SELECT status, origin_id, claimed_at FROM swarm_tasks WHERE id = ?')
      .get(id) as
      { status?: string; origin_id?: string | null; claimed_at?: string | null } | undefined;
    if (!row) return { deleted: false, reason: 'not_found' };
    if (row.status === 'claimed' || row.status === 'executing') {
      return { deleted: false, reason: 'active' };
    }
    // An unclaimed queued run never spent its backlog attempt; settle its origin before the row is gone.
    // Already-terminal rows (e.g. aborted/expired) were settled on transition and must not refund again.
    if (row.status === 'queued' && row.origin_id && !row.claimed_at) {
      settleBacklogOrigin(store, {
        originId: row.origin_id,
        taskId: id,
        status: 'aborted',
        claimed: false,
        error: 'Task deleted before it was claimed',
      });
    }
    ctx.rawDb.prepare('DELETE FROM swarm_tasks WHERE id = ?').run(id);
    ctx.rawDb
      .prepare('UPDATE routine_tasks SET last_task_id = NULL WHERE last_task_id = ?')
      .run(id);
    ctx.rawDb
      .prepare('UPDATE backlog_tasks SET swarm_task_id = NULL WHERE swarm_task_id = ?')
      .run(id);
    return { deleted: true };
  });
};

export const claimNext = (
  ctx: QueueContext,
  runners: RunnerRegistry,
  store: BacklogOriginStore,
  options: ClaimTaskOptions
): SwarmTask | null => {
  // Fast read-only exit on long-poll wakeups so losing runners skip BEGIN IMMEDIATE write locks.
  if (options.skipIdleHeartbeat) {
    const queued = ctx.rawDb
      .prepare("SELECT 1 AS hit FROM swarm_tasks WHERE status = 'queued' LIMIT 1")
      .get();
    if (!queued) return null;
  }

  return ctx.inTransaction(() => {
    const existingRunner = runners.getRunner(options.runnerId);
    // A non-empty registration narrows the poll payload; an empty one declares no restriction.
    const registeredLabels = existingRunner?.labels ?? [];
    const effectiveLabels = registeredLabels.length > 0 ? registeredLabels : (options.labels ?? []);
    const runnerLabelSet = new Set(effectiveLabels.map((l) => l.toLowerCase()));

    const registeredRepos = existingRunner?.repositories ?? [];
    const effectiveRepos =
      registeredRepos.length > 0 ? registeredRepos : (options.repositories ?? []);
    // A registered runner keeps its stored identity; only an ad-hoc runner adopts the poll payload.
    const persistedLabels = existingRunner ? registeredLabels : effectiveLabels;
    const persistedRepos = existingRunner ? registeredRepos : effectiveRepos;
    const beat = (status: 'idle' | 'busy', activeTaskId?: string): void =>
      runners.registerRunnerHeartbeat({
        runnerId: options.runnerId,
        name: options.runnerName,
        labels: persistedLabels,
        repositories: persistedRepos,
        systemInfo: options.systemInfo,
        activeTaskId,
        status,
      });
    if (existingRunner && !existingRunner.enabled) {
      beat('idle');
      return null;
    }

    // One active task per runner: a second claim would overwrite active_task_id and leave the
    // first task's lease to expire with no one executing it.
    if (existingRunner?.activeTaskId) {
      const activeTask = getTask(ctx, existingRunner.activeTaskId);
      if (activeTask && (activeTask.status === 'claimed' || activeTask.status === 'executing')) {
        return null;
      }
      // A finished or vanished task leaves a stale pointer behind; clearing it is what lets a
      // runner whose final status report was lost ever claim again.
      beat('idle');
    }

    const repoFilter =
      effectiveRepos.length > 0 ? new Set(effectiveRepos.map((r) => r.toLowerCase())) : null;

    const candidates = ctx.rawDb
      .prepare(
        `SELECT * FROM swarm_tasks
         WHERE status = 'queued'
         ORDER BY created_at ASC, rowid ASC`
      )
      .all() as Array<Record<string, any>>;

    // Keyed per (origin, repository) rather than per origin: a `parallel` routine run fans out one
    // task per repo, and those must execute concurrently across runners while stacked runs on the
    // same repo still wait their turn.
    const activeOriginKeys = new Set(
      (
        ctx.rawDb
          .prepare(
            `SELECT DISTINCT origin_id, repository_id FROM swarm_tasks
             WHERE origin_id IS NOT NULL AND status IN ('claimed', 'executing')`
          )
          .all() as Array<{ origin_id: string; repository_id: string }>
      ).map((row) => `${row.origin_id}\u0000${row.repository_id}`)
    );

    const now = new Date().toISOString();
    const nowEpoch = Date.now();

    for (const row of candidates) {
      const task = mapRowToTask(row);

      if (task.expiresAt) {
        const expEpoch = Date.parse(task.expiresAt);
        if (!Number.isNaN(expEpoch) && nowEpoch >= expEpoch) {
          expireQueuedTask(ctx, store, task, now);
          continue;
        }
      }

      // Serialize stacked runs of the same routine on the same repository: at most one
      // claimed/executing task per (origin, repository) so concurrent runners do not duplicate the
      // same investigation from the same base commit.
      if (task.originId && activeOriginKeys.has(`${task.originId}\u0000${task.repositoryId}`)) {
        continue;
      }

      if (task.requiredLabels.length > 0) {
        const hasAllLabels = task.requiredLabels.every((reqLabel) =>
          runnerLabelSet.has(reqLabel.toLowerCase())
        );
        if (!hasAllLabels) {
          continue;
        }
      }

      if (
        repoFilter &&
        !repoFilter.has(task.repositoryId.toLowerCase()) &&
        !repoFilter.has(task.repositoryName.toLowerCase())
      ) {
        continue;
      }

      let updatedModel = task.model;
      let updatedEffort = task.effort;
      let claimCascade: CascadeHop[];
      if (options.eligibilityCheck) {
        const check = options.eligibilityCheck(task);
        if (!check.allowed) {
          continue;
        }
        if (check.cascade !== undefined && check.cascade.length > 0) {
          claimCascade = check.cascade.map((hop) => ({ model: hop.model, effort: hop.effort }));
          updatedModel = claimCascade[0]!.model;
          updatedEffort = claimCascade[0]!.effort;
        } else {
          if (check.resolvedModel) {
            updatedModel = check.resolvedModel;
            const hop = task.cascade.find((candidate) => candidate.model === updatedModel);
            updatedEffort =
              hop?.effort ?? resolveReasoningEffortForModel(updatedModel, task.effort);
          }
          claimCascade = [
            { model: updatedModel, effort: updatedEffort },
            ...task.cascade.filter((candidate) => candidate.model !== updatedModel),
          ];
        }
      } else {
        claimCascade = [
          { model: updatedModel, effort: updatedEffort },
          ...task.cascade.filter((candidate) => candidate.model !== updatedModel),
        ];
      }

      const updateResult = ctx.rawDb
        .prepare(
          `UPDATE swarm_tasks
           SET status = 'claimed',
               runner_id = ?,
               model = ?,
               candidate_models_json = ?,
               pool_group = ?,
               effort = ?,
               claimed_at = ?,
               heartbeat_at = ?,
               updated_at = ?
           WHERE id = ? AND status = 'queued'`
        )
        .run(
          options.runnerId,
          updatedModel,
          JSON.stringify(claimCascade),
          resolvePoolGroupForModel(updatedModel),
          updatedEffort,
          now,
          now,
          now,
          task.id
        ) as unknown as { changes?: number };

      if ((updateResult?.changes ?? 0) > 0) {
        beat('busy', task.id);
        return getTask(ctx, task.id) ?? null;
      }
    }

    if (!options.skipIdleHeartbeat) {
      beat('idle');
    }

    return null;
  });
};

export const updateTaskStatus = (
  ctx: QueueContext,
  runners: RunnerRegistry,
  taskId: string,
  patch: TaskStatusPatch,
  options: { preserveRunnerLastSeen?: boolean } = {}
): { task: SwarmTask; applied: boolean } | undefined => {
  const existing = getTask(ctx, taskId);
  if (!existing) return undefined;

  const refused = { task: existing, applied: false };

  if (patch.runnerId !== undefined && patch.runnerId.trim() === '') return refused;

  const existingTerminal = isTerminalTaskStatus(existing.status);
  if (existingTerminal) {
    return refused;
  }

  const patchIsActive = patch.status === 'claimed' || patch.status === 'executing';
  if (patchIsActive && existing.status === 'queued') {
    return refused;
  }
  // A runner may not put its own task back in the claim pool.
  if (patch.runnerId !== undefined && (patch.status === 'queued' || patch.status === 'claimed')) {
    return refused;
  }

  // An external report claims ownership: a runner may only touch the task it was given.
  if (patch.runnerId !== undefined && existing.runnerId !== patch.runnerId) return refused;

  const now = new Date().toISOString();
  const isTerminal = isTerminalTaskStatus(patch.status);
  const completedAt = isTerminal ? now : (existing.completedAt ?? null);
  const elapsedMs = existing.claimedAt
    ? Date.now() - new Date(existing.claimedAt).getTime()
    : Number.NaN;
  const durationMs =
    patch.durationMs !== undefined
      ? Math.max(0, Math.round(patch.durationMs))
      : existing.claimedAt && isTerminal && Number.isFinite(elapsedMs)
        ? Math.max(0, elapsedMs)
        : existing.durationMs;

  const branchName =
    patch.branchName === null ? null : (patch.branchName ?? existing.branchName ?? null);
  // A blank title never erases one: only a non-empty settled title replaces the stored title.
  const title = patch.title?.trim()
    ? resolveTaskTitle(patch.title, existing.prompt)
    : existing.title;
  // A runner is the least-trusted writer here: anything but a web URL is dropped at the door.
  const prUrl =
    patch.prUrl !== undefined
      ? isHttpUrl(patch.prUrl)
        ? patch.prUrl
        : null
      : (existing.prUrl ?? null);
  const issueUrls =
    patch.issueUrls !== undefined ? patch.issueUrls.filter(isHttpUrl) : (existing.issueUrls ?? []);
  // The column is NOT NULL DEFAULT '[]', so "no issues" is an empty array, never NULL.
  const issueUrlsJson = JSON.stringify(issueUrls);
  const output = patch.output !== undefined ? capOutput(patch.output) : (existing.output ?? null);
  const error =
    patch.error !== undefined ? headWindow(patch.error, 4000) : (existing.error ?? null);
  const runnerId = patch.runnerId ?? existing.runnerId ?? null;
  const numTurns = patch.numTurns !== undefined ? patch.numTurns : (existing.numTurns ?? null);
  const totalTokens =
    patch.totalTokens !== undefined ? patch.totalTokens : (existing.totalTokens ?? null);
  const thinkingTokens =
    patch.thinkingTokens !== undefined ? patch.thinkingTokens : (existing.thinkingTokens ?? null);

  // Internal settlement (cancel, reaper) carries no runner id and may settle any task; a runner
  // report must match runner_id, so a queued task is only ever settled by the coordinator itself.
  const ownershipClause = patch.runnerId !== undefined ? 'AND runner_id = ?' : '';
  const ownershipParams = patch.runnerId !== undefined ? [patch.runnerId] : [];

  // Ownership and the queued->active guard sit in the predicate so the check and write are atomic.
  const updateResult = ctx.rawDb
    .prepare(
      `UPDATE swarm_tasks
       SET status = ?,
           runner_id = ?,
           title = ?,
           branch_name = ?,
           pr_url = ?,
           issue_urls_json = ?,
           output = ?,
           error = ?,
           duration_ms = ?,
           num_turns = ?,
           total_tokens = ?,
           thinking_tokens = ?,
           heartbeat_at = ?,
           completed_at = ?,
           updated_at = ?
       WHERE id = ?
         ${ownershipClause}
         AND status NOT IN (${TERMINAL_STATUS_SQL})
         AND NOT (status = 'queued' AND ? IN ('claimed', 'executing'))
         AND NOT (? IS NOT NULL AND ? IN ('queued', 'claimed'))`
    )
    .run(
      patch.status,
      runnerId,
      title,
      branchName,
      prUrl,
      issueUrlsJson,
      output,
      error,
      durationMs,
      numTurns,
      totalTokens,
      thinkingTokens,
      now,
      completedAt,
      now,
      taskId,
      ...ownershipParams,
      patch.status,
      patch.runnerId ?? null,
      patch.status
    ) as unknown as { changes?: number };

  if ((updateResult?.changes ?? 0) === 0) {
    return { task: getTask(ctx, taskId) ?? existing, applied: false };
  }

  if (isTerminal) {
    pruneOldTasks(ctx);
  }

  if (runnerId && runners.getRunner(runnerId)) {
    runners.registerRunnerHeartbeat(
      {
        runnerId,
        activeTaskId: isTerminal ? null : taskId,
        status: isTerminal ? 'idle' : 'busy',
      },
      { touchLastSeen: !options.preserveRunnerLastSeen }
    );
  }

  return { task: getTask(ctx, taskId) ?? existing, applied: true };
};

export const heartbeatTask = (
  ctx: QueueContext,
  runners: RunnerRegistry,
  taskId: string,
  runnerId: string,
  leaseDurationMs?: number,
  outputTail?: string
): { task: SwarmTask; applied: boolean } | undefined => {
  const existing = getTask(ctx, taskId);
  if (!existing) return undefined;

  if (existing.status !== 'claimed' && existing.status !== 'executing') {
    return { task: existing, applied: false };
  }
  if (!runnerId || existing.runnerId !== runnerId) {
    return { task: existing, applied: false };
  }

  const lastBeatMs = Date.parse(existing.heartbeatAt ?? existing.claimedAt ?? existing.updatedAt);
  if (
    leaseDurationMs !== undefined &&
    leaseDurationMs > 0 &&
    !Number.isNaN(lastBeatMs) &&
    Date.now() - lastBeatMs > leaseDurationMs
  ) {
    return { task: existing, applied: false };
  }

  const now = new Date().toISOString();
  const tail =
    outputTail && outputTail.length > 0 ? tailWindow(outputTail, HEARTBEAT_TAIL_BYTES) : undefined;
  const updateResult = ctx.rawDb
    .prepare(
      `UPDATE swarm_tasks
       SET heartbeat_at = ?,
           output = COALESCE(?, output),
           updated_at = ?
       WHERE id = ? AND runner_id = ? AND status IN ('claimed', 'executing')`
    )
    .run(now, tail ?? null, now, taskId, runnerId) as unknown as { changes?: number };

  if ((updateResult?.changes ?? 0) === 0) {
    return { task: getTask(ctx, taskId) ?? existing, applied: false };
  }

  runners.registerRunnerHeartbeat({ runnerId, activeTaskId: taskId, status: 'busy' });
  return { task: getTask(ctx, taskId) ?? existing, applied: true };
};

// A queued row is settled by the coordinator alone, so the runner that never received it is not
// blamed and an unclaimed backlog origin returns to pending without burning a retry it never used.
const expireQueuedTask = (
  ctx: QueueContext,
  store: BacklogOriginStore,
  task: SwarmTask,
  now: string
): boolean => {
  // A pre-reset or routine task expires with the reset window it was queued for; a backlog or
  // immediate task expires because no runner claimed it. The two tell the operator different things.
  const resetWindowExpired = task.scheduleMode === 'pre_reset' || task.tier === 'routine';
  const error = resetWindowExpired
    ? 'Expired: weekly quota reset window passed'
    : 'Expired: no runner claimed the task within its queue window';

  const result = ctx.rawDb
    .prepare(
      `UPDATE swarm_tasks
       SET status = 'aborted', error = ?, completed_at = ?, updated_at = ?
       WHERE id = ? AND status = 'queued'`
    )
    .run(error, now, now, task.id) as unknown as { changes?: number };
  if ((result?.changes ?? 0) === 0) return false;

  if (!task.originId || task.claimedAt) return true;
  settleBacklogOrigin(
    store,
    { originId: task.originId, taskId: task.id, status: 'aborted', claimed: false, error },
    undefined
  );
  return true;
};

// The claim path expires lazily, which never runs when no runner polls at all; this sweep is what
// stops an offline runner or a pool dip from wedging the backlog tier indefinitely.
export const reapExpiredQueuedTasks = (
  ctx: QueueContext,
  store: BacklogOriginStore,
  nowMs = Date.now()
): SwarmTask[] => {
  const rows = ctx.rawDb
    .prepare("SELECT * FROM swarm_tasks WHERE status = 'queued' AND expires_at IS NOT NULL")
    .all() as Array<Record<string, any>>;

  const now = new Date(nowMs).toISOString();
  const expired: SwarmTask[] = [];
  for (const row of rows) {
    const task = mapRowToTask(row);
    const expEpoch = task.expiresAt ? Date.parse(task.expiresAt) : NaN;
    if (Number.isNaN(expEpoch) || nowMs < expEpoch) continue;
    if (expireQueuedTask(ctx, store, task, now)) {
      const reaped = getTask(ctx, task.id);
      if (reaped) expired.push(reaped);
    }
  }
  return expired;
};

export const reapStaleClaims = (
  ctx: QueueContext,
  runners: RunnerRegistry,
  leaseTimeoutMs = 10 * 60 * 1000,
  nowMs = Date.now()
): SwarmTask[] => {
  const activeRows = ctx.rawDb
    .prepare("SELECT * FROM swarm_tasks WHERE status IN ('claimed', 'executing')")
    .all() as Array<Record<string, any>>;

  const reapedTasks: SwarmTask[] = [];
  for (const row of activeRows) {
    const task = mapRowToTask(row);
    const lastBeat = task.heartbeatAt || task.claimedAt || task.updatedAt;
    const beatEpoch = new Date(lastBeat).getTime();
    if (!Number.isNaN(beatEpoch) && nowMs - beatEpoch > leaseTimeoutMs) {
      const claimedEpoch = task.claimedAt ? new Date(task.claimedAt).getTime() : NaN;
      const durationMs = Number.isNaN(claimedEpoch) ? nowMs - beatEpoch : nowMs - claimedEpoch;
      const updated = updateTaskStatus(
        ctx,
        runners,
        task.id,
        {
          status: 'failed',
          error: `Runner lease expired after ${Math.round(leaseTimeoutMs / 1000)}s without heartbeat`,
          durationMs: Math.max(0, durationMs),
        },
        // The reaper must not refresh last_seen_at, or the offline sweep below misses the dead runner.
        { preserveRunnerLastSeen: true }
      );
      if (updated?.applied) reapedTasks.push(updated.task);
    }
  }

  const runnerOfflineThresholdMs = Math.min(leaseTimeoutMs, 2 * 60 * 1000);
  const runnerRows = ctx.rawDb
    .prepare("SELECT * FROM swarm_runners WHERE status != 'offline'")
    .all() as Array<Record<string, any>>;
  for (const w of runnerRows) {
    const seenEpoch = new Date(String(w.last_seen_at)).getTime();
    const threshold = w.status === 'busy' ? leaseTimeoutMs : runnerOfflineThresholdMs;
    if (!Number.isNaN(seenEpoch) && nowMs - seenEpoch > threshold) {
      ctx.rawDb
        .prepare(
          "UPDATE swarm_runners SET status = 'offline', active_task_id = NULL WHERE runner_id = ?"
        )
        .run(String(w.runner_id));
    }
  }

  runners.pruneOldRunners();

  return reapedTasks;
};
