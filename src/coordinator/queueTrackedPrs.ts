import { parseGithubPrUrl } from '../shared/github.js';
import { readJsonColumn } from '../storage/json.js';
import type {
  SwarmTask,
  TaskTier,
  TrackedPrCiState,
  TrackedPrMergeable,
  TrackedPrRecord,
  TrackedPrState,
} from '../shared/contracts.js';
import type { QueueContext } from './queueContext.js';
import {
  bitFlag,
  coerceTrackedPrCiState,
  coerceTrackedPrMergeable,
  coerceTrackedPrState,
  optionalString,
} from './queueValues.js';

export interface TrackedPrListOptions {
  state?: TrackedPrState;
  repositoryId?: string;
  originId?: string;
  limit?: number;
}

export interface UpdateTrackedPrStateInput {
  repositoryId: string;
  prNumber: number;
  state: TrackedPrState;
  isDraft: boolean;
  mergeable: TrackedPrMergeable;
  ciState: TrackedPrCiState;
  failingChecks: string[];
  headSha: string | null;
  lastAuthorLogin: string | null;
  lastPolledAt: string;
}

const mapRowToTrackedPr = (row: Record<string, any>): TrackedPrRecord => {
  const rawChecks = readJsonColumn<unknown>(row.failing_checks_json || '[]', []);
  const failingChecks = Array.isArray(rawChecks)
    ? rawChecks.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
    : [];
  const originTierRaw = optionalString(row.origin_tier);
  const originTier: TaskTier | null =
    originTierRaw === 'immediate' || originTierRaw === 'backlog' || originTierRaw === 'routine'
      ? originTierRaw
      : null;

  return {
    repositoryId: String(row.repository_id),
    prNumber: Number(row.pr_number),
    prUrl: String(row.pr_url),
    branchName: optionalString(row.branch_name) ?? null,
    headSha: optionalString(row.head_sha) ?? null,
    originTier,
    originId: optionalString(row.origin_id) ?? null,
    latestTaskId: optionalString(row.latest_task_id) ?? null,
    state: coerceTrackedPrState(row.state),
    isDraft: row.is_draft === 1,
    mergeable: coerceTrackedPrMergeable(row.mergeable),
    ciState: coerceTrackedPrCiState(row.ci_state),
    failingChecks,
    healAttempts: Math.max(0, Math.trunc(Number(row.heal_attempts ?? 0))),
    lastHealedSha: optionalString(row.last_healed_sha) ?? null,
    lastAuthorLogin: optionalString(row.last_author_login) ?? null,
    lastPolledAt: optionalString(row.last_polled_at) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
};

export const getTrackedPr = (
  ctx: QueueContext,
  repositoryId: string,
  prNumber: number
): TrackedPrRecord | undefined => {
  const row = ctx.rawDb
    .prepare('SELECT * FROM tracked_prs WHERE repository_id = ? AND pr_number = ?')
    .get(repositoryId, prNumber) as Record<string, any> | undefined;
  return row ? mapRowToTrackedPr(row) : undefined;
};

export const upsertTrackedPrFromTask = (
  ctx: QueueContext,
  task: SwarmTask
): TrackedPrRecord | undefined => {
  const parsed = parseGithubPrUrl(task.prUrl);
  if (!parsed || !task.prUrl) return undefined;

  const now = new Date().toISOString();
  const branchName = task.branchName?.trim() || task.continueBranch?.trim() || null;
  const originId = task.originId ?? null;

  ctx.rawDb
    .prepare(
      `INSERT INTO tracked_prs (
        repository_id, pr_number, pr_url, branch_name, origin_tier, origin_id,
        latest_task_id, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
      ON CONFLICT(repository_id, pr_number) DO UPDATE SET
        pr_url = excluded.pr_url,
        branch_name = COALESCE(excluded.branch_name, tracked_prs.branch_name),
        origin_tier = COALESCE(tracked_prs.origin_tier, excluded.origin_tier),
        origin_id = COALESCE(tracked_prs.origin_id, excluded.origin_id),
        latest_task_id = excluded.latest_task_id,
        updated_at = excluded.updated_at`
    )
    .run(
      task.repositoryId,
      parsed.prNumber,
      task.prUrl.trim(),
      branchName,
      task.tier,
      originId,
      task.id,
      now,
      now
    );

  return getTrackedPr(ctx, task.repositoryId, parsed.prNumber);
};

export const listTrackedPrs = (
  ctx: QueueContext,
  options: TrackedPrListOptions = {}
): TrackedPrRecord[] => {
  const conditions: string[] = [];
  const params: Array<string | number> = [];

  if (options.state) {
    conditions.push('state = ?');
    params.push(options.state);
  }
  if (options.repositoryId) {
    conditions.push('repository_id = ?');
    params.push(options.repositoryId);
  }
  if (options.originId) {
    conditions.push('origin_id = ?');
    params.push(options.originId);
  }

  const requestedLimit = options.limit ?? 100;
  const limit = Math.min(
    Math.max(1, Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : 100),
    500
  );
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = ctx.rawDb
    .prepare(`SELECT * FROM tracked_prs ${whereClause} ORDER BY updated_at DESC LIMIT ?`)
    .all(...params, limit) as Array<Record<string, any>>;
  return rows.map((row) => mapRowToTrackedPr(row));
};

export const listOpenTrackedPrs = (ctx: QueueContext): TrackedPrRecord[] => {
  const rows = ctx.rawDb
    .prepare("SELECT * FROM tracked_prs WHERE state = 'open' ORDER BY updated_at DESC")
    .all() as Array<Record<string, any>>;
  return rows.map((row) => mapRowToTrackedPr(row));
};

export const findOpenTrackedPrForOriginRepo = (
  ctx: QueueContext,
  originId: string,
  repositoryId: string
): TrackedPrRecord | undefined => {
  const row = ctx.rawDb
    .prepare(
      `SELECT * FROM tracked_prs
       WHERE origin_id = ? AND repository_id = ? AND state = 'open'
       ORDER BY updated_at DESC
       LIMIT 1`
    )
    .get(originId, repositoryId) as Record<string, any> | undefined;
  return row ? mapRowToTrackedPr(row) : undefined;
};

export const updateTrackedPrState = (
  ctx: QueueContext,
  input: UpdateTrackedPrStateInput
): TrackedPrRecord | undefined => {
  const failingChecksJson = JSON.stringify(
    Array.from(new Set(input.failingChecks.map((name) => name.trim()).filter(Boolean)))
  );
  const result = ctx.rawDb
    .prepare(
      `UPDATE tracked_prs
       SET state = ?,
           is_draft = ?,
           mergeable = ?,
           ci_state = ?,
           failing_checks_json = ?,
           head_sha = ?,
           last_author_login = ?,
           last_polled_at = ?,
           updated_at = ?
       WHERE repository_id = ? AND pr_number = ?`
    )
    .run(
      input.state,
      bitFlag(input.isDraft),
      input.mergeable,
      input.ciState,
      failingChecksJson,
      input.headSha,
      input.lastAuthorLogin,
      input.lastPolledAt,
      input.lastPolledAt,
      input.repositoryId,
      input.prNumber
    ) as unknown as { changes?: number };

  if ((result?.changes ?? 0) === 0) return undefined;
  return getTrackedPr(ctx, input.repositoryId, input.prNumber);
};

export const recordTrackedPrHealAttempt = (
  ctx: QueueContext,
  repositoryId: string,
  prNumber: number,
  headSha: string | null
): TrackedPrRecord | undefined => {
  const now = new Date().toISOString();
  const result = ctx.rawDb
    .prepare(
      `UPDATE tracked_prs
       SET heal_attempts = heal_attempts + 1,
           last_healed_sha = ?,
           updated_at = ?
       WHERE repository_id = ? AND pr_number = ?`
    )
    .run(headSha, now, repositoryId, prNumber) as unknown as { changes?: number };

  if ((result?.changes ?? 0) === 0) return undefined;
  return getTrackedPr(ctx, repositoryId, prNumber);
};

export const pruneOldTrackedPrs = (
  ctx: QueueContext,
  olderThanDays = 7,
  nowMs = Date.now()
): number => {
  const cutoffIso = new Date(nowMs - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
  const result = ctx.rawDb
    .prepare(
      `DELETE FROM tracked_prs
       WHERE state IN ('merged', 'closed') AND updated_at < ?`
    )
    .run(cutoffIso) as unknown as { changes?: number };
  return Number(result?.changes ?? 0);
};
