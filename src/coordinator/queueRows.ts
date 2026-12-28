import type { PoolGroup } from '../sentry/models.js';
import type { BacklogTaskRecord, RoutineTaskRecord, SwarmTask } from '../shared/contracts.js';
import { resolveTaskTitle, summarizeRunOutput } from '../shared/titles.js';
import { readJsonColumn } from '../storage/json.js';
import {
  normalizeCascade,
  resolveReasoningEffortForModel,
  type BacklogStatus,
  type CascadeHop,
  type ScheduleMode,
  type TaskStatus,
  type TaskTier,
} from './models.js';
import {
  coerceCascade,
  coercePrMode,
  coerceRepoStrategy,
  coerceStoredPrPolicy,
  coerceTriggerMode,
  numberOrUndefined,
  optionalString,
  parseBlockedBy,
  parseCycleMap,
  parseIssueUrls,
  parseRepositoryIds,
} from './queueValues.js';

export const mapRowToTask = (row: Record<string, any>): SwarmTask => {
  const requiredLabels = readJsonColumn<string[]>(row.required_labels_json || '[]', []);
  const storedCascade = readJsonColumn<unknown>(row.candidate_models_json || '[]', []);

  const primaryModel = String(row.model);
  const primaryEffort = resolveReasoningEffortForModel(primaryModel, row.effort);
  const cascade: CascadeHop[] = [
    { model: primaryModel, effort: primaryEffort },
    ...normalizeCascade(storedCascade, primaryModel).filter((hop) => hop.model !== primaryModel),
  ];

  const title = resolveTaskTitle(
    typeof row.title === 'string' ? row.title : '',
    String(row.prompt || '')
  );
  const status = (row.status as TaskStatus) || 'queued';

  return {
    id: String(row.id),
    taskNumber: Number(row.task_number || 0),
    title,
    tier: (row.tier as TaskTier) || 'immediate',
    originId: optionalString(row.origin_id),
    originNumber: numberOrUndefined(row.origin_number),
    originIssueNumber: numberOrUndefined(row.origin_issue_number),
    originTitle: optionalString(row.origin_title),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    repositoryId: String(row.repository_id),
    repositoryName: String(row.repository_name),
    repositoryPath: String(row.repository_path),
    cloneUrl: optionalString(row.clone_url),
    defaultBranch: String(row.default_branch || 'main'),
    prompt: String(row.prompt),
    requestedBy: String(row.requested_by || 'web-ui'),
    prPolicy: coerceStoredPrPolicy(row.pr_policy),
    scheduleMode: (row.schedule_mode as ScheduleMode) || 'immediate',
    requiredLabels,
    model: String(row.model),
    cascade,
    poolGroup: (row.pool_group as PoolGroup) || 'gemini',
    effort: primaryEffort,
    allowOverage: row.allow_overage === 1,
    pushBranch: row.push_branch === 1,
    autoCreatePr: row.auto_create_pr !== 0,
    continueBranch: optionalString(row.continue_branch),
    existingPrUrl: optionalString(row.existing_pr_url),
    prUrl: optionalString(row.pr_url),
    issueUrls: parseIssueUrls(row.issue_urls_json),
    expiresAt: optionalString(row.expires_at),
    status,
    runnerId: optionalString(row.runner_id),
    claimedAt: optionalString(row.claimed_at),
    heartbeatAt: optionalString(row.heartbeat_at),
    completedAt: optionalString(row.completed_at),
    branchName: optionalString(row.branch_name),
    output: optionalString(row.output),
    summary:
      status === 'no_changes' ? summarizeRunOutput(row.output ?? row.output_tail) : undefined,
    error: optionalString(row.error),
    durationMs: Number(row.duration_ms || 0),
    numTurns: numberOrUndefined(row.num_turns),
    totalTokens: numberOrUndefined(row.total_tokens),
    thinkingTokens: numberOrUndefined(row.thinking_tokens),
  };
};

/** The columns `backlog_tasks` and `routine_tasks` share, read once so the two mappers cannot drift. */
const mapSharedTaskColumns = (r: Record<string, any>) => ({
  id: String(r.id),
  taskNumber: Number(r.task_number || 0),
  title: String(r.title),
  prompt: String(r.prompt),
  repositoryId: String(r.repository_id),
  cascade: coerceCascade(readJsonColumn<unknown>(r.models_json || '[]', [])),
  autoCreatePr: r.auto_create_pr !== 0,
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
});

export const mapRowToBacklogTask = (r: Record<string, any>): BacklogTaskRecord => {
  const rawModels = readJsonColumn<unknown>(r.models_json || '[]', []);
  const cascade =
    Array.isArray(rawModels) && rawModels.length === 0 ? [] : coerceCascade(rawModels);
  return {
    ...mapSharedTaskColumns(r),
    cascade,
    priorityOrder: Number(r.priority_order ?? 0),
    status: (r.status as BacklogStatus) || 'pending',
    attemptCount: Number(r.attempt_count ?? 0),
    maxAttempts: Number(r.max_attempts ?? 2),
    lastError: optionalString(r.last_error),
    swarmTaskId: optionalString(r.swarm_task_id),
    githubIssueNumber:
      r.github_issue_number !== null &&
      r.github_issue_number !== undefined &&
      Number(r.github_issue_number) > 0
        ? Number(r.github_issue_number)
        : undefined,
    githubIssueUrl: optionalString(r.github_issue_url),
    blockedBy: parseBlockedBy(r.blocked_by_json),
  };
};

export const mapRowToRoutineTask = (r: Record<string, any>): RoutineTaskRecord => {
  const repositoryId = String(r.repository_id);
  return {
    ...mapSharedTaskColumns(r),
    repositoryIds: parseRepositoryIds(r.repository_ids_json, repositoryId),
    repoStrategy: coerceRepoStrategy(r.repo_strategy, 'first_only'),
    repoCursor: Math.max(0, Math.trunc(Number(r.repo_cursor ?? 0))),
    triggerMode: coerceTriggerMode(r.trigger_mode, 'pre_reset'),
    prPolicy: coerceStoredPrPolicy(r.pr_policy),
    prMode: coercePrMode(r.pr_mode, 'per_run'),
    enabled: r.enabled !== 0,
    sortOrder: Number(r.sort_order ?? 0),
    triggerBeforeResetHours:
      r.trigger_before_reset_hours == null ? null : Number(r.trigger_before_reset_hours),
    minHeadroomPercent: r.min_headroom_percent == null ? null : Number(r.min_headroom_percent),
    lastTriggeredResetTime: optionalString(r.last_triggered_reset_time),
    lastTriggeredCycles: parseCycleMap(r.last_triggered_cycles_json),
    lastTaskId: optionalString(r.last_task_id),
  };
};
