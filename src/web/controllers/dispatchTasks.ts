import type http from 'node:http';
import { createHash } from 'node:crypto';
import {
  sendJson,
  methodNotAllowed,
  readJsonBody,
  toStringOrUndefined,
  toTrimmedStringOrUndefined,
  toStringArray,
  toFiniteNumberOrUndefined,
  safeDecodeSegment,
  dispatchRefusalStatus,
} from '../http.js';
import type { WebServerOptions } from '../types.js';
import { PR_POLICY_VALUES, type PrPolicy } from '../../shared/contracts.js';
import { BUILTIN_DEFAULTS } from '../../config/registry.js';
import { isUsableBranchRef } from '../../runner/workspace.js';
import { CLONE_URL_VALIDATION_ERROR, isAllowedCloneUrl, isHttpUrl } from '../../shared/urls.js';
import {
  annotateModelsWithQuota,
  resolveDefaultDispatchModel,
  CANONICAL_AGY_MODELS,
  isTerminalTaskStatus,
  ScheduleModeSchema,
  TaskStatusSchema,
  type ScheduleMode,
  type TaskStatus,
} from '../../coordinator/models.js';
import { cascadeFromBody, resolveCoordinator, NO_STORE } from './dispatchShared.js';

const retryInFlight = new Set<string>();

const isPrPolicy = (value: unknown): value is PrPolicy =>
  typeof value === 'string' && (PR_POLICY_VALUES as readonly string[]).includes(value);

export const handleGetModels = (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): void => {
  if (method !== 'GET') return methodNotAllowed(res);
  const resolved = options.configStore.resolveConfig();
  const coordinator = resolveCoordinator(options);

  const pools = coordinator.getActivePools();

  const catalog = options.modelCatalog?.getModels() ?? CANONICAL_AGY_MODELS;
  const models = annotateModelsWithQuota(
    pools,
    resolved.minDispatchHeadroomPercent,
    Date.now(),
    catalog
  );
  return sendJson(
    res,
    200,
    {
      defaultModel: resolveDefaultDispatchModel(
        resolved.defaultDispatchModel || BUILTIN_DEFAULTS.defaultDispatchModel,
        catalog
      ),
      defaultEffort: resolved.defaultDispatchEffort,
      models,
      unattributedModels: options.modelCatalog?.getUnattributedModels() ?? [],
    },
    NO_STORE
  );
};

export const handlePostDispatch = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);

  const parsed = await readJsonBody(req, res);
  if (!parsed.ok) return;
  const payload: any = parsed.body;
  const dispatchRefusal = (repo: string, error: string) =>
    sendJson(res, 400, { success: false, repo, error, code: 'EXECUTION_FAILED' });

  if (!payload || typeof payload !== 'object' || !payload.repositoryId) {
    return dispatchRefusal(
      toTrimmedStringOrUndefined(payload?.repositoryName) ?? '',
      'repositoryId is required'
    );
  }

  const repositoryId = String(payload.repositoryId).trim();
  const repoLabel = toTrimmedStringOrUndefined(payload.repositoryName) ?? repositoryId;
  if (!repositoryId) {
    return dispatchRefusal(repoLabel, 'repositoryId is required');
  }

  const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  if (!prompt) {
    return dispatchRefusal(repoLabel, 'prompt is required');
  }

  const scheduleModeParse = ScheduleModeSchema.safeParse(payload.scheduleMode ?? 'immediate');
  if (!scheduleModeParse.success) {
    return dispatchRefusal(repoLabel, "scheduleMode must be 'immediate' or 'pre_reset'");
  }
  const scheduleMode: ScheduleMode = scheduleModeParse.data;

  const cascadeParse = cascadeFromBody(payload.cascade, options);
  if (!cascadeParse.ok) {
    return dispatchRefusal(repoLabel, cascadeParse.error);
  }

  const requiredLabels = toStringArray(payload.requiredLabels);

  const requestedRepoPath = toTrimmedStringOrUndefined(payload.repositoryPath);
  if (requestedRepoPath !== undefined) {
    const resolved = options.configStore.resolveConfig();
    const repoKey = repositoryId.toLowerCase();
    const configuredRepo = resolved.repositories.find(
      (repo) => repo.id.toLowerCase() === repoKey || repo.name.toLowerCase() === repoKey
    );
    const configuredPath = configuredRepo?.path?.trim();
    if (!configuredPath || configuredPath !== requestedRepoPath) {
      return dispatchRefusal(repoLabel, 'repositoryPath must match a configured repository path');
    }
  }

  const cloneUrl = toTrimmedStringOrUndefined(payload.cloneUrl);
  if (cloneUrl !== undefined && !isAllowedCloneUrl(cloneUrl)) {
    return dispatchRefusal(repoLabel, CLONE_URL_VALIDATION_ERROR);
  }

  const continueBranch = toTrimmedStringOrUndefined(payload.continueBranch);
  if (continueBranch !== undefined) {
    if (continueBranch === 'main' || continueBranch === 'master') {
      return dispatchRefusal(repoLabel, 'continueBranch cannot target main or master');
    }
    if (!isUsableBranchRef(continueBranch)) {
      return dispatchRefusal(
        repoLabel,
        `continueBranch '${continueBranch}' is not a usable git branch name`
      );
    }
  }

  const existingPrUrl = toTrimmedStringOrUndefined(payload.existingPrUrl);
  if (existingPrUrl !== undefined && !isHttpUrl(existingPrUrl)) {
    return dispatchRefusal(repoLabel, 'existingPrUrl must be an http(s) URL');
  }

  const coordinator = resolveCoordinator(options);
  const result = await coordinator.dispatch({
    repositoryId,
    repositoryName: toStringOrUndefined(payload.repositoryName),
    repositoryPath: requestedRepoPath,
    cloneUrl,
    prompt,
    title: toStringOrUndefined(payload.title),
    tier: payload.tier === 'backlog' || payload.tier === 'routine' ? payload.tier : 'immediate',
    originId: toStringOrUndefined(payload.originId),
    originNumber: toFiniteNumberOrUndefined(payload.originNumber),
    originTitle: toStringOrUndefined(payload.originTitle),
    requestedBy: toStringOrUndefined(payload.requestedBy) ?? 'web-ui',
    prPolicy: isPrPolicy(payload.prPolicy) ? payload.prPolicy : undefined,
    scheduleMode,
    requiredLabels,
    cascade: cascadeParse.cascade,
    allowOverage: payload.allowOverage === true,
    pushBranch: typeof payload.pushBranch === 'boolean' ? payload.pushBranch : true,
    autoCreatePr: typeof payload.autoCreatePr === 'boolean' ? payload.autoCreatePr : true,
    continueBranch,
    existingPrUrl,
    expiresAt: toStringOrUndefined(payload.expiresAt),
    standingTaskId: toStringOrUndefined(payload.standingTaskId),
  });

  if (!result.success) {
    return sendJson(res, dispatchRefusalStatus(result.code), result);
  }

  return sendJson(res, 200, result);
};

export const handleGetTasks = (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  url: URL,
  method: string
): void => {
  if (method !== 'GET') return methodNotAllowed(res);
  const coordinator = resolveCoordinator(options);

  const requestedLimit = Number(url.searchParams.get('limit') ?? 50);
  const limit = Math.min(
    Math.max(1, Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : 50),
    500
  );
  const requestedOffset = Number(url.searchParams.get('offset') ?? 0);
  const offset = Math.max(0, Number.isFinite(requestedOffset) ? Math.floor(requestedOffset) : 0);

  const statusParam = url.searchParams.get('status')?.trim();
  let status: TaskStatus | undefined;
  let statuses: TaskStatus[] | undefined;
  if (statusParam) {
    const parts = statusParam
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '');
    const parsedStatuses: TaskStatus[] = [];
    for (const part of parts) {
      const parsedStatus = TaskStatusSchema.safeParse(part);
      if (!parsedStatus.success) {
        return sendJson(res, 400, { error: `Unknown task status: ${part}` }, NO_STORE);
      }
      parsedStatuses.push(parsedStatus.data);
    }
    if (parsedStatuses.length === 1) {
      status = parsedStatuses[0];
    } else if (parsedStatuses.length > 1) {
      statuses = parsedStatuses;
    }
  }

  const taskNumberParam = url.searchParams.get('taskNumber')?.trim();
  let taskNumber: number | undefined;
  if (taskNumberParam) {
    const parsed = Number(taskNumberParam);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return sendJson(
        res,
        400,
        { error: `taskNumber must be a positive integer: ${taskNumberParam}` },
        NO_STORE
      );
    }
    taskNumber = parsed;
  }

  const q = url.searchParams.get('q')?.trim() || undefined;
  const filters = { status, statuses, q, taskNumber };

  const tasks = coordinator.queue.listTasks({ ...filters, limit, offset });
  const total = coordinator.queue.countTasks(filters);

  return sendJson(res, 200, { tasks, total, offset, limit }, NO_STORE);
};

export const handleGetTaskById = (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  pathname: string,
  method: string
): void => {
  if (method !== 'GET' && method !== 'DELETE') return methodNotAllowed(res);
  const match = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
  const taskId = match?.[1] ? safeDecodeSegment(match[1]) : '';
  if (!taskId) return sendJson(res, 400, { error: 'taskId is required' });

  const coordinator = resolveCoordinator(options);

  if (method === 'DELETE') {
    const result = coordinator.queue.deleteTask(taskId);
    if (!result.deleted) {
      if (result.reason === 'active') {
        return sendJson(res, 409, { error: 'Cannot delete an active run; abort it first' });
      }
      return sendJson(res, 404, { error: `Task ${taskId} not found` });
    }
    return sendJson(res, 200, { deleted: true, id: taskId }, NO_STORE);
  }

  const task = coordinator.queue.getTask(taskId);
  if (!task) return sendJson(res, 404, { error: `Task ${taskId} not found` });
  const fingerprint = createHash('sha1')
    .update(
      `${task.status}\u0000${task.updatedAt}\u0000${task.output ?? ''}\u0000${task.error ?? ''}`
    )
    .digest('hex')
    .slice(0, 16);
  return sendJson(res, 200, { ...task, fingerprint }, NO_STORE);
};

export const handleTaskCancel = async (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  pathname: string,
  method: string
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);
  const match = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(pathname);
  const taskId = match?.[1] ? safeDecodeSegment(match[1]) : '';
  if (!taskId) return sendJson(res, 400, { error: 'taskId is required' });

  const coordinator = resolveCoordinator(options);
  const result = await coordinator.cancelTask(taskId);
  if (!result) return sendJson(res, 404, { error: `Task ${taskId} not found` });
  if (!result.applied) {
    return sendJson(res, 409, {
      error: `Task ${taskId} cannot be cancelled; current status is ${result.task.status}`,
      status: result.task.status,
      task: result.task,
    });
  }
  return sendJson(res, 200, { success: true, task: result.task });
};

export const handleTaskRetry = async (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  pathname: string,
  method: string
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);
  const match = /^\/api\/tasks\/([^/]+)\/retry$/.exec(pathname);
  const taskId = match?.[1] ? safeDecodeSegment(match[1]) : '';
  if (!taskId) return sendJson(res, 400, { error: 'taskId is required' });

  const coordinator = resolveCoordinator(options);
  const task = coordinator.queue.getTask(taskId);
  if (!task) return sendJson(res, 404, { error: `Task ${taskId} not found` });
  if (!isTerminalTaskStatus(task.status)) {
    return sendJson(res, 409, {
      error: `Task ${taskId} is still ${task.status}; only a finished task can be retried`,
      status: task.status,
    });
  }
  if (retryInFlight.has(taskId)) {
    return sendJson(res, 409, {
      error: `Task ${taskId} retry is already in progress`,
      status: task.status,
    });
  }

  retryInFlight.add(taskId);
  let retryRes;
  try {
    retryRes = await coordinator.retryTask(task);
  } finally {
    retryInFlight.delete(taskId);
  }

  return sendJson(res, retryRes.success ? 200 : dispatchRefusalStatus(retryRes.code), retryRes);
};
