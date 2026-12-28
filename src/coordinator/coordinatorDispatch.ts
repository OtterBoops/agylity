import { buildContinuationBranchName } from '../runner/policy.js';
import { isUsableBranchRef } from '../runner/workspace.js';
import { type PrPolicy } from '../shared/contracts.js';
import { resolveTaskTitle } from '../shared/titles.js';
import { CLONE_URL_VALIDATION_ERROR, isAllowedCloneUrl, isHttpUrl } from '../shared/urls.js';
import {
  BACKLOG_DISPATCHABLE_STATUSES,
  BACKLOG_QUEUE_TTL_MS,
  findConfiguredRepository,
  isAddressableRepositoryId,
  onResetExpiry,
  preResetExpiry,
  type CoordinatorCore,
} from './coordinatorSupport.js';
import {
  evaluateModelDispatchEligibility,
  findPoolForGroup,
  isTerminalTaskStatus,
  modelSupportsEffort,
  normalizeCascade,
  poolDispatchEnabled,
  resolvePoolGroupForModel,
  resolvePoolGroupForModelOrNull,
  resolveReasoningEffortForModel,
  type CascadeHop,
  type ModelEligibilityResult,
  type ReasoningEffort,
  type ScheduleMode,
  type TaskTier,
} from './models.js';
import type { EnqueueTaskInput } from './queue.js';
import type { SwarmTask } from './queue.js';

export interface DispatchTaskRequest {
  repositoryId: string;
  repositoryName?: string;
  repositoryPath?: string;
  cloneUrl?: string;
  prompt: string;
  title?: string;
  tier?: TaskTier;
  originId?: string;
  originNumber?: number;
  originTitle?: string;
  requestedBy?: string;
  requestedByUserId?: string;
  prPolicy?: PrPolicy;
  scheduleMode?: ScheduleMode;
  requiredLabels?: string[];
  cascade?: CascadeHop[];
  allowOverage?: boolean;
  pushBranch?: boolean;
  autoCreatePr?: boolean;
  continueBranch?: string;
  existingPrUrl?: string;
  expiresAt?: string;
  standingTaskId?: string;
}

export interface DispatchTaskResponse {
  success: boolean;
  status?: SwarmTask['status'];
  taskId?: string;
  dispatchId?: string;
  repo: string;
  branchName?: string;
  model?: string;
  poolGroup?: string;
  scheduleMode?: ScheduleMode;
  requiredLabels?: string[];
  output?: string;
  error?: string;
  code?:
    | 'COORDINATOR_DISABLED'
    | 'OVERAGE_PROTECTION_TRIGGERED'
    | 'QUOTA_BURN_CONDITIONS_NOT_MET'
    | 'QUOTA_BURN_QUEUED'
    | 'TELEMETRY_UNAVAILABLE'
    | 'ORIGIN_NOT_DISPATCHABLE'
    | 'EXECUTION_FAILED'
    | 'task_not_terminal'
    | 'retry_in_progress';
  minDispatchHeadroomPercent?: number;
  currentHeadroomPercent?: number;
  durationMs?: number;
}

export const evaluateEligibility = (
  core: CoordinatorCore,
  params: {
    model?: string;
    scheduleMode?: ScheduleMode;
    allowOverage?: boolean;
  }
): ModelEligibilityResult => {
  const resolved = core.configStore.resolveConfig();
  const concreteModel = core.resolveDispatchModel(params.model, resolved.defaultDispatchModel);

  const poolGroup = resolvePoolGroupForModel(concreteModel);
  if (!poolDispatchEnabled(resolved, poolGroup) && !params.allowOverage) {
    return {
      allowed: false,
      resolvedModel: concreteModel,
      poolGroup: poolGroup,
      effectiveHeadroomPercent: 0,
      hoursUntilReset: null,
      code: 'OVERAGE_PROTECTION_TRIGGERED',
      reason: `Dispatch Disabled: Pool policy for ${poolGroup} disables task dispatching.`,
    };
  }

  return evaluateModelDispatchEligibility({
    requestedModel: params.model,
    defaultModel: resolved.defaultDispatchModel,
    scheduleMode: params.scheduleMode ?? 'immediate',
    pools: core.getActivePools(),
    minDispatchHeadroomPercent: resolved.minDispatchHeadroomPercent,
    allowOverage: params.allowOverage,
    quotaBurnMaxHours: resolved.quotaBurnMaxHours,
    quotaBurnMinHeadroomPercent: resolved.quotaBurnMinHeadroomPercent,
    catalog: core.activeModelCatalog(),
  });
};

export const dispatchTask = async (
  core: CoordinatorCore,
  req: DispatchTaskRequest
): Promise<DispatchTaskResponse> => {
  const resolved = core.configStore.resolveConfig();
  const repositoryId = (req.repositoryId || req.repositoryName || '').trim();
  const repositoryName = req.repositoryName?.trim() || repositoryId;
  const scheduleMode: ScheduleMode = req.scheduleMode ?? 'immediate';
  const allowOverage = Boolean(req.allowOverage);
  const tier: TaskTier = req.tier ?? 'immediate';
  const originId = req.originId ?? req.standingTaskId;
  const originNumber = req.originNumber;
  const originTitle = req.originTitle;

  if (!repositoryId) {
    return {
      success: false,
      repo: 'unknown',
      error: 'repositoryId is required',
      code: 'EXECUTION_FAILED',
    };
  }

  // An id that is not configured gets `/repos/<id>` as its working directory, so a path-shaped id
  // would run the agent outside that root, and whatever it committed would be pushed.
  if (
    !findConfiguredRepository(resolved, repositoryId) &&
    !isAddressableRepositoryId(repositoryId)
  ) {
    return {
      success: false,
      repo: repositoryName,
      error: `repositoryId ${JSON.stringify(repositoryId)} must be a configured repository or a plain slug`,
      code: 'EXECUTION_FAILED',
    };
  }

  if (
    resolved.discordOwnerUserId &&
    resolved.discordOwnerUserId.trim() !== '' &&
    req.requestedByUserId !== undefined &&
    req.requestedByUserId.trim() !== resolved.discordOwnerUserId.trim()
  ) {
    return {
      success: false,
      repo: repositoryName,
      error:
        'Single-User Binding: This Agylity instance is restricted to the configured Discord owner.',
      code: 'EXECUTION_FAILED',
    };
  }

  const backlogOrigin =
    tier === 'backlog' && originId ? core.queue.getBacklogTask(originId) : undefined;
  if (tier === 'backlog' && originId && !backlogOrigin) {
    return {
      success: false,
      repo: repositoryName,
      error: `Backlog task ${originId} not found`,
      code: 'EXECUTION_FAILED',
    };
  }
  if (backlogOrigin && !BACKLOG_DISPATCHABLE_STATUSES.has(backlogOrigin.status)) {
    return {
      success: false,
      repo: repositoryName,
      error: `Backlog task ${originId} is ${backlogOrigin.status}; only a pending, failed or running item can be queued`,
      code: 'ORIGIN_NOT_DISPATCHABLE',
    };
  }

  // A live run already holds the origin's last attempt; stacking behind it is the only way in.
  const stackedRun = backlogOrigin?.status === 'dispatched';
  if (backlogOrigin && !stackedRun && backlogOrigin.attemptCount >= backlogOrigin.maxAttempts) {
    return {
      success: false,
      repo: repositoryName,
      error: `Backlog task ${originId} has spent all ${backlogOrigin.maxAttempts} of its attempts`,
      code: 'ORIGIN_NOT_DISPATCHABLE',
    };
  }

  const configuredDefault = core.resolveDispatchModel(undefined, resolved.defaultDispatchModel);
  const requestedCascade: CascadeHop[] = normalizeCascade(
    req.cascade ?? [{ model: configuredDefault, effort: resolved.defaultDispatchEffort }],
    configuredDefault
  );
  let eligibility = core.evaluateEligibility({
    model: requestedCascade[0]!.model,
    scheduleMode,
    allowOverage,
  });
  let chosenHop: CascadeHop = {
    model: eligibility.resolvedModel,
    effort: resolveReasoningEffortForModel(eligibility.resolvedModel, requestedCascade[0]!.effort),
  };
  for (const hop of requestedCascade.slice(1)) {
    if (eligibility.allowed) break;
    if (
      eligibility.code !== 'OVERAGE_PROTECTION_TRIGGERED' &&
      eligibility.code !== 'TELEMETRY_UNAVAILABLE'
    ) {
      break;
    }
    const next = core.evaluateEligibility({
      model: hop.model,
      scheduleMode,
      allowOverage,
    });
    if (next.allowed) {
      eligibility = next;
      chosenHop = { model: next.resolvedModel, effort: hop.effort };
    }
  }

  const blockedDispatch = (
    code: 'OVERAGE_PROTECTION_TRIGGERED' | 'TELEMETRY_UNAVAILABLE'
  ): DispatchTaskResponse => {
    core.log.warn(
      'Task dispatch blocked for "%s" (model=%s, pool=%s): %s',
      repositoryName,
      eligibility.resolvedModel,
      eligibility.poolGroup,
      eligibility.reason
    );
    return {
      success: false,
      repo: repositoryName,
      model: eligibility.resolvedModel,
      poolGroup: eligibility.poolGroup ?? undefined,
      error: eligibility.reason,
      code,
      minDispatchHeadroomPercent: resolved.minDispatchHeadroomPercent,
      currentHeadroomPercent: eligibility.effectiveHeadroomPercent,
    };
  };

  if (!eligibility.allowed && eligibility.code === 'OVERAGE_PROTECTION_TRIGGERED') {
    return blockedDispatch('OVERAGE_PROTECTION_TRIGGERED');
  }

  if (!resolved.coordinatorEnabled) {
    return {
      success: false,
      error:
        'Coordinator is disabled while running in alerting-only mode. Enable coordinator in settings or set COORDINATOR_ENABLED=true.',
      code: 'COORDINATOR_DISABLED',
      dispatchId: `disp-${Date.now()}`,
      repo: repositoryName,
    };
  }

  if (!eligibility.allowed && eligibility.code === 'TELEMETRY_UNAVAILABLE') {
    return blockedDispatch('TELEMETRY_UNAVAILABLE');
  }

  if (scheduleMode === 'pre_reset') {
    const activePools = core.getActivePools();
    const hasResetDeadline = requestedCascade.some((hop) => {
      const model = core.resolveDispatchModel(hop.model, resolved.defaultDispatchModel);
      const poolGroup = resolvePoolGroupForModelOrNull(model);
      if (!poolGroup) return false;
      if (!poolDispatchEnabled(resolved, poolGroup) && !allowOverage) return false;
      const pool = findPoolForGroup(activePools, poolGroup);
      return Boolean(pool?.resetTime && Number.isFinite(Date.parse(pool.resetTime)));
    });
    if (!hasResetDeadline) {
      return {
        success: false,
        repo: repositoryName,
        error:
          'Pre-reset dispatch refused: no targeted pool reports a reset deadline yet, so a queued pre_reset task could never be claimed or swept. Use an immediate dispatch or an on_reset routine.',
        code: 'QUOTA_BURN_CONDITIONS_NOT_MET',
      };
    }
  }

  const matchedRepo = findConfiguredRepository(resolved, repositoryId);
  const repoId = matchedRepo?.id ?? repositoryId.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  const repoDisplayName = matchedRepo?.name ?? req.repositoryName ?? repositoryId;
  const repoPath =
    req.repositoryPath && req.repositoryPath.trim() !== ''
      ? req.repositoryPath.trim()
      : matchedRepo?.path || `/repos/${repoId}`;
  const cloneUrl = req.cloneUrl?.trim() || matchedRepo?.cloneUrl?.trim() || undefined;
  if (cloneUrl !== undefined && !isAllowedCloneUrl(cloneUrl)) {
    return {
      success: false,
      repo: repoDisplayName,
      error: CLONE_URL_VALIDATION_ERROR,
      code: 'EXECUTION_FAILED',
    };
  }
  const continueBranch = req.continueBranch?.trim() || undefined;
  if (continueBranch !== undefined) {
    if (
      continueBranch === 'main' ||
      continueBranch === 'master' ||
      !isUsableBranchRef(continueBranch)
    ) {
      return {
        success: false,
        repo: repoDisplayName,
        error:
          continueBranch === 'main' || continueBranch === 'master'
            ? 'continueBranch cannot target main or master'
            : `continueBranch '${continueBranch}' is not a usable git branch name`,
        code: 'EXECUTION_FAILED',
      };
    }
  }
  const existingPrUrl = req.existingPrUrl?.trim() || undefined;
  if (existingPrUrl !== undefined && !isHttpUrl(existingPrUrl)) {
    return {
      success: false,
      repo: repoDisplayName,
      error: 'existingPrUrl must be an http(s) URL',
      code: 'EXECUTION_FAILED',
    };
  }
  const defaultBranch = matchedRepo?.defaultBranch || 'main';

  const concreteModel = chosenHop.model;
  const effort: ReasoningEffort = resolveReasoningEffortForModel(chosenHop.model, chosenHop.effort);
  // Failover hops are stored resolved: a raw id the tier withholds would make the runner retry it.
  const seenHops = new Set<string>([concreteModel]);
  const failoverHops: CascadeHop[] = [];
  for (const hop of requestedCascade) {
    // A hop the dispatch gate refuses must never be reachable from the runner's capacity failover.
    const evaluation = core.evaluateEligibility({ model: hop.model, scheduleMode, allowOverage });
    if (!evaluation.allowed) continue;
    const model = evaluation.resolvedModel;
    if (seenHops.has(model)) continue;
    seenHops.add(model);
    failoverHops.push({ model, effort: resolveReasoningEffortForModel(model, hop.effort) });
  }
  const dispatchCascade: CascadeHop[] = [{ model: concreteModel, effort }, ...failoverHops];
  const requiredLabels = req.requiredLabels ?? [];

  const title = req.title;

  if (tier === 'immediate') {
    core.setLastManualDispatchAt(Date.now());
  }

  const originRoutine =
    tier === 'routine' && originId ? core.queue.getRoutineTask(originId) : undefined;
  const routinePool =
    tier === 'routine'
      ? findPoolForGroup(core.getActivePools(), resolvePoolGroupForModel(concreteModel))
      : undefined;
  const routineExpiry =
    originRoutine?.triggerMode === 'on_reset'
      ? onResetExpiry(routinePool)
      : preResetExpiry(routinePool);
  const expiresAt =
    req.expiresAt ??
    (tier === 'backlog'
      ? new Date(Date.now() + BACKLOG_QUEUE_TTL_MS).toISOString()
      : routineExpiry);

  const enqueueInput: EnqueueTaskInput = {
    repositoryId: repoId,
    repositoryName: repoDisplayName,
    repositoryPath: repoPath,
    cloneUrl,
    defaultBranch,
    prompt: req.prompt,
    title,
    tier,
    originId,
    originNumber,
    originTitle,
    originIssueNumber: backlogOrigin?.githubIssueNumber,
    requestedBy: req.requestedBy || 'web-ui',
    prPolicy: req.prPolicy ?? resolved.prPolicy,
    scheduleMode,
    requiredLabels,
    cascade: dispatchCascade,
    allowOverage,
    pushBranch: req.pushBranch ?? true,
    autoCreatePr: req.autoCreatePr ?? true,
    continueBranch,
    existingPrUrl,
    expiresAt,
  };

  // Queueing behind a live run is not a retry, so it inherits the spent attempt.
  const task = backlogOrigin
    ? core.queue.spawnBacklogTask(enqueueInput, {
        id: backlogOrigin.id,
        attemptCount: stackedRun
          ? backlogOrigin.attemptCount
          : Math.min(backlogOrigin.attemptCount + 1, backlogOrigin.maxAttempts),
      })
    : core.queue.enqueue(enqueueInput);

  if (stackedRun) {
    core.log.info(
      'Task %s stacked behind the run already executing backlog #%d',
      task.id,
      backlogOrigin.taskNumber
    );
  }

  const plannedBranch =
    continueBranch ??
    buildContinuationBranchName(task.id, resolveTaskTitle(task.title, task.prompt));

  core.log.info(
    'Task %s enqueued for %s (scheduleMode=%s, model=%s)',
    task.id,
    repoDisplayName,
    scheduleMode,
    concreteModel
  );

  await core.notifyBestEffort({
    taskId: task.id,
    status: 'polling',
    title: task.title,
    tier: task.tier,
    scheduleMode,
    repositoryName: repoDisplayName,
    repositoryPath: repoPath,
    prompt: task.prompt,
    branchName: plannedBranch,
    model: concreteModel,
    effort: modelSupportsEffort(concreteModel) ? chosenHop.effort : undefined,
    requestedBy: task.requestedBy,
  });

  core.bus.emit('task:available');

  return {
    success: true,
    status: 'queued',
    taskId: task.id,
    dispatchId: task.id,
    repo: repoDisplayName,
    branchName: plannedBranch,
    model: concreteModel,
    poolGroup: task.poolGroup,
    scheduleMode,
    requiredLabels: task.requiredLabels,
    ...(!eligibility.allowed && eligibility.code === 'QUOTA_BURN_CONDITIONS_NOT_MET'
      ? { code: 'QUOTA_BURN_QUEUED' as const }
      : {}),
  };
};

export const retryTask = async (
  core: CoordinatorCore,
  task: SwarmTask,
  dispatch: (req: DispatchTaskRequest) => Promise<DispatchTaskResponse>
): Promise<DispatchTaskResponse> => {
  if (!isTerminalTaskStatus(task.status)) {
    return {
      success: false,
      repo: task.repositoryName,
      status: task.status,
      code: 'task_not_terminal',
      error: `Task ${task.id} is still ${task.status}; only a finished task can be retried`,
    };
  }
  if (core.retryInFlight.has(task.id)) {
    return {
      success: false,
      repo: task.repositoryName,
      status: task.status,
      code: 'retry_in_progress',
      error: `Task ${task.id} retry is already in progress`,
    };
  }

  core.retryInFlight.add(task.id);
  let result: DispatchTaskResponse;
  try {
    const expiresAt =
      task.expiresAt && Date.parse(task.expiresAt) > Date.now() ? task.expiresAt : undefined;
    result = await dispatch({
      repositoryId: task.repositoryId,
      repositoryName: task.repositoryName,
      repositoryPath: task.repositoryPath,
      cloneUrl: task.cloneUrl,
      prompt: task.prompt,
      title: task.title,
      tier: task.tier,
      originId: task.originId,
      originNumber: task.originNumber,
      originTitle: task.originTitle,
      requestedBy: 'web-ui (retry)',
      prPolicy: task.prPolicy,
      scheduleMode: task.scheduleMode,
      cascade: task.cascade,
      requiredLabels: task.requiredLabels,
      expiresAt,
      allowOverage: task.allowOverage,
      pushBranch: task.pushBranch,
      autoCreatePr: task.autoCreatePr,
      continueBranch: task.continueBranch,
      existingPrUrl: task.existingPrUrl,
    });
  } finally {
    core.retryInFlight.delete(task.id);
  }

  if (result.success && result.taskId && task.tier === 'routine' && task.originId) {
    core.queue.updateRoutineTask(task.originId, { lastTaskId: result.taskId });
  }

  return result;
};

export const dispatchContinuation = async (
  core: CoordinatorCore,
  params: {
    taskId?: string;
    branchName?: string;
    prompt: string;
    requestedBy?: string;
    requestedByUserId?: string;
    cascade?: CascadeHop[];
    repositoryName?: string;
    repositoryId?: string;
    scheduleMode?: ScheduleMode;
  },
  dispatch: (req: DispatchTaskRequest) => Promise<DispatchTaskResponse>
): Promise<DispatchTaskResponse> => {
  const parentTask = params.taskId ? core.queue.getTask(params.taskId) : null;
  const continuationCascade = params.cascade?.length ? params.cascade : parentTask?.cascade;
  const continueBranch = params.branchName?.trim() || undefined;
  const existingPrUrl =
    continueBranch && parentTask && parentTask.branchName === continueBranch
      ? (parentTask.prUrl ?? parentTask.existingPrUrl)
      : undefined;
  return dispatch({
    repositoryId:
      parentTask?.repositoryId || params.repositoryId || params.repositoryName || 'default',
    repositoryName: parentTask?.repositoryName || params.repositoryName || 'unknown',
    repositoryPath: parentTask?.repositoryPath,
    cloneUrl: parentTask?.cloneUrl,
    prompt: params.prompt,
    requestedBy: params.requestedBy || parentTask?.requestedBy,
    requestedByUserId: params.requestedByUserId,
    tier: parentTask?.tier ?? 'immediate',
    prPolicy: parentTask?.prPolicy,
    cascade: continuationCascade,
    scheduleMode: params.scheduleMode || parentTask?.scheduleMode,
    continueBranch,
    existingPrUrl,
  });
};
