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
import {
  PR_POLICY_VALUES,
  MAX_REGISTRATION_TOKEN_TTL_MS,
  type PrPolicy,
  type RunnersResponse,
} from '../../shared/contracts.js';
import { DEFAULT_DISPATCH_MODEL } from '../../shared/models.js';
import { extractClientIp } from '../../net/ip.js';
import { CLONE_URL_VALIDATION_ERROR, isAllowedCloneUrl } from '../../shared/urls.js';
import { clearAuthFailures, recordAuthFailure } from '../authFailures.js';
import { logger } from '../../logs/logger.js';
import { BUILTIN_DEFAULTS } from '../../config/registry.js';
import { Coordinator } from '../../coordinator/coordinator.js';
import { RegistrationTokenError, type SwarmTask } from '../../coordinator/queue.js';
import type { RunnerLeaseBlockReason } from '../../coordinator/models.js';
import {
  annotateModelsWithQuota,
  resolveDefaultDispatchModel,
  CANONICAL_AGY_MODELS,
  isTerminalTaskStatus,
  normalizeCascade,
  resolveConcreteModelId,
  ScheduleModeSchema,
  TaskStatusSchema,
  type CascadeHop,
  type ReasoningEffort,
  type ScheduleMode,
  type TaskStatus,
} from '../../coordinator/models.js';

const coordinatorCache = new WeakMap<WebServerOptions, Coordinator>();

const retryInFlight = new Set<string>();

const knownModelIds = (options: WebServerOptions): readonly string[] => [
  ...CANONICAL_AGY_MODELS.map((m) => m.id),
  ...(options.modelCatalog?.getModels() ?? []).map((m) => m.id),
];

interface CascadeRequestOptions {
  fallbackModel?: string;
  fallbackEffort?: ReasoningEffort;
  knownModels?: readonly string[];
}

type CascadeParseResult = { ok: true; cascade: CascadeHop[] } | { ok: false; error: string };

const parseCascadeRequest = (
  raw: unknown,
  options: CascadeRequestOptions = {}
): CascadeParseResult => {
  const fallbackModel = options.fallbackModel?.trim() || DEFAULT_DISPATCH_MODEL;

  if (raw === undefined || raw === null) {
    const seeded = options.fallbackEffort
      ? [{ model: fallbackModel, effort: options.fallbackEffort }]
      : [{ model: fallbackModel }];
    return { ok: true, cascade: normalizeCascade(seeded, fallbackModel) };
  }

  if (!Array.isArray(raw)) {
    return { ok: false, error: 'cascade must be an array of { model, effort } hops' };
  }
  if (raw.length === 0) {
    return { ok: false, error: 'cascade must contain at least one hop' };
  }

  const known = new Set<string>([
    ...CANONICAL_AGY_MODELS.map((m) => m.id),
    ...(options.knownModels ?? []),
  ]);

  for (let index = 0; index < raw.length; index += 1) {
    const hop: unknown = raw[index];
    if (hop === null || typeof hop !== 'object' || Array.isArray(hop)) {
      return {
        ok: false,
        error: `cascade[${index}] must be an object with a model and an effort`,
      };
    }
    const model = (hop as { model?: unknown }).model;
    if (typeof model !== 'string' || model.trim() === '') {
      return { ok: false, error: `cascade[${index}].model must be a non-empty string` };
    }
    const concrete = resolveConcreteModelId(model, fallbackModel);
    if (!known.has(concrete)) {
      return { ok: false, error: `cascade[${index}].model '${model}' is not a known model` };
    }
    const effort = (hop as { effort?: unknown }).effort;
    if (effort !== undefined && effort !== null && typeof effort !== 'string') {
      return { ok: false, error: `cascade[${index}].effort must be a string` };
    }
  }

  return { ok: true, cascade: normalizeCascade(raw, fallbackModel) };
};

/** Every write path validates a cascade against the same catalog and dispatch default. */
const cascadeOptions = (options: WebServerOptions): CascadeRequestOptions => {
  const resolved = options.configStore.resolveConfig();
  return {
    fallbackModel: resolved.defaultDispatchModel || BUILTIN_DEFAULTS.defaultDispatchModel,
    fallbackEffort: resolved.defaultDispatchEffort || BUILTIN_DEFAULTS.defaultDispatchEffort,
    knownModels: knownModelIds(options),
  };
};

export const cascadeFromBody = (raw: unknown, options: WebServerOptions): CascadeParseResult =>
  parseCascadeRequest(raw, cascadeOptions(options));

/** A body with no cascade takes the configured default rather than an implicit model. */
export const configuredCascade = (options: WebServerOptions): CascadeHop[] => {
  const parsed = cascadeFromBody(undefined, options);
  return parsed.ok ? parsed.cascade : [];
};

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

const isPrPolicy = (value: unknown): value is PrPolicy =>
  typeof value === 'string' && (PR_POLICY_VALUES as readonly string[]).includes(value);

export const resolveCoordinator = (options: WebServerOptions): Coordinator => {
  if (options.coordinator) {
    return options.coordinator;
  }
  let cached = coordinatorCache.get(options);
  if (!cached) {
    cached = new Coordinator({
      configStore: options.configStore,
      sentryState: options.sentryState,
      notifier: options.notifier,
      logger: options.logger ? options.logger.child('coordinator') : logger.child('coordinator'),
    });
    coordinatorCache.set(options, cached);
  }
  return cached;
};

const extractRunnerToken = (req: http.IncomingMessage): string | undefined => {
  const headerToken = req.headers['x-agylity-runner-token'];
  if (typeof headerToken === 'string' && headerToken.trim() !== '') {
    return headerToken.trim();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token !== '') return token;
  }
  return undefined;
};

const runnerRequestPathname = (req: http.IncomingMessage): string => {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
};

/** A runner 401 and a 200 are recorded synchronously, so the counter never lags the verdict. */
const noteRunnerAuth = (
  req: http.IncomingMessage,
  options: WebServerOptions,
  authenticated: boolean
): { clientIp: string; lockedOut: boolean } => {
  const resolved = options.configStore?.resolveConfig();
  const clientIp = extractClientIp(
    req,
    resolved?.trustedProxies ?? false,
    resolved?.trustedProxyRanges ?? [],
    resolved?.trustedProxyHeader ?? 'xff'
  );
  if (authenticated) {
    clearAuthFailures(clientIp, 'runner');
    return { clientIp, lockedOut: false };
  }
  const lockedOut = recordAuthFailure(clientIp, 'runner');
  if (lockedOut) {
    (options.logger ?? logger.child('web')).warn(
      'Runner auth lockout engaged for IP: %s (10 failed attempts)',
      clientIp
    );
  }
  return { clientIp, lockedOut };
};

/** One 401 path for every runner-authenticated route, so the failure counter cannot be skipped. */
const requireRunnerAuth = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  coordinator: Coordinator
): ReturnType<Coordinator['authenticateRunner']> | null => {
  const auth = coordinator.authenticateRunner(extractRunnerToken(req));
  if (!auth.authenticated) {
    const { clientIp } = noteRunnerAuth(req, options, false);
    // The presented token never reaches a log: only the peer and the route it tried.
    (options.logger ?? logger.child('web')).warn(
      'Rejected unauthorized runner token from IP: %s (path: %s)',
      clientIp,
      runnerRequestPathname(req)
    );
    sendJson(res, 401, { error: 'Unauthorized runner token' });
    return null;
  }
  noteRunnerAuth(req, options, true);
  return auth;
};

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
    resolved.minDispatchHeadroomPercent ?? 10,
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
      defaultEffort: resolved.defaultDispatchEffort || BUILTIN_DEFAULTS.defaultDispatchEffort,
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

export const handlePollTasks = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string,
  shutdownSignal?: AbortSignal
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);

  const resolved = options.configStore.resolveConfig();
  const coordinator = resolveCoordinator(options);
  const auth = requireRunnerAuth(req, res, options, coordinator);
  if (!auth) return;

  const githubToken = resolved.githubToken?.trim() || undefined;
  const credentialsAvailable = Boolean(githubToken);
  const gitIdentityName = resolved.gitAuthorName?.trim();
  const gitIdentityEmail = resolved.gitAuthorEmail?.trim();
  const gitIdentity =
    gitIdentityName || gitIdentityEmail
      ? { name: gitIdentityName, email: gitIdentityEmail }
      : undefined;

  if (!resolved.coordinatorEnabled) {
    return sendJson(res, 200, {
      task: null,
      coordinatorEnabled: false,
      credentialsAvailable,
    });
  }

  const parsed = await readJsonBody(req, res, { emptyBody: 'allow' });
  if (!parsed.ok) return;
  const payload: any = parsed.body;

  // A per-runner token binds identity to the registered record, never to the poll payload.
  const runnerId =
    auth.runner?.runnerId ?? toTrimmedStringOrUndefined(payload?.runnerId) ?? 'runner-default';
  const runnerName =
    auth.runner?.name ?? toTrimmedStringOrUndefined(payload?.runnerName) ?? runnerId;
  const labels = auth.runner ? auth.runner.labels : (toStringArray(payload?.labels) ?? []);
  const repositories = auth.runner
    ? auth.runner.repositories
    : (toStringArray(payload?.repositories) ?? []);
  const systemInfo =
    payload?.systemInfo && typeof payload.systemInfo === 'object' ? payload.systemInfo : undefined;
  const timeoutMs = toFiniteNumberOrUndefined(payload?.timeoutMs) ?? 0;

  const abortController = new AbortController();
  const onClose = () => abortController.abort();
  if (shutdownSignal?.aborted) {
    abortController.abort();
  } else {
    shutdownSignal?.addEventListener('abort', onClose, { once: true });
  }
  // The request's 'close' has already fired after the body read; only the response reports a mid-poll hangup.
  res.once('close', onClose);

  let leaseBlocked: RunnerLeaseBlockReason | undefined;
  const onLeaseBlocked = (task: SwarmTask, reason: RunnerLeaseBlockReason) => {
    if (reason !== 'missing_github_token') return;
    leaseBlocked = reason;
    options.logger?.warn?.(
      'Withholding task %s on %s: the coordinator has no GitHub token and tokenless leasing is off',
      task.id,
      task.repositoryName
    );
  };

  try {
    const task = await coordinator.pollForTask(
      {
        runnerId,
        runnerName,
        labels,
        repositories,
        systemInfo,
        timeoutMs,
        // A non-GitHub remote needs no credential, so only the flag can keep it leasable.
        leaseGithubTasks: credentialsAvailable || resolved.allowTokenlessRunner,
        onLeaseBlocked,
      },
      abortController.signal
    );

    if (!res.writableEnded) {
      return sendJson(
        res,
        200,
        {
          task,
          credentialsAvailable,
          // Same channel as the token: the identity configured for this deployment, when it has one.
          ...(task && gitIdentity ? { gitIdentity } : {}),
          // The lease travels in memory on this response only: never a row, never a log.
          ...(task && githubToken ? { githubToken } : {}),
          ...(task ? {} : leaseBlocked ? { leaseBlocked } : {}),
        },
        NO_STORE
      );
    }
  } finally {
    res.off('close', onClose);
    shutdownSignal?.removeEventListener('abort', onClose);
  }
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

export const handleRunnerHeartbeat = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);

  const coordinator = resolveCoordinator(options);
  const auth = requireRunnerAuth(req, res, options, coordinator);
  if (!auth) return;

  const parsed = await readJsonBody(req, res, { emptyBody: 'allow' });
  if (!parsed.ok) return;
  const payload: any = parsed.body;

  const taskId = toTrimmedStringOrUndefined(payload?.taskId);
  if (!taskId) return sendJson(res, 400, { error: 'taskId is required' });

  const result = coordinator.heartbeatTask(
    taskId,
    auth.runner?.runnerId ?? toTrimmedStringOrUndefined(payload?.runnerId) ?? 'runner-default',
    toFiniteNumberOrUndefined(payload?.leaseDurationMs),
    toStringOrUndefined(payload?.outputTail)
  );

  if (!result) return sendJson(res, 404, { error: `Task ${taskId} not found` });
  return sendJson(res, result.applied ? 200 : 409, {
    leaseOk: result.applied,
    status: result.task.status,
    task: result.task,
  });
};

export const handleTaskStatus = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  pathname: string,
  method: string
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);

  const coordinator = resolveCoordinator(options);
  const auth = requireRunnerAuth(req, res, options, coordinator);
  if (!auth) return;

  const match = /^\/api\/tasks\/([^/]+)\/status$/.exec(pathname);
  const taskId = match?.[1] ? safeDecodeSegment(match[1]) : '';
  if (!taskId) {
    return sendJson(res, 400, { error: 'taskId is required' });
  }

  const parsed = await readJsonBody(req, res);
  if (!parsed.ok) return;
  const payload: any = parsed.body;

  const statusParse = TaskStatusSchema.safeParse(payload?.status);
  if (!statusParse.success) {
    return sendJson(res, 400, { error: 'Valid status is required' });
  }

  const result = await coordinator.reportTaskStatus(taskId, {
    status: statusParse.data,
    runnerId: auth.runner?.runnerId ?? toStringOrUndefined(payload.runnerId),
    // A runner that discarded its branch sends null, which clears the column instead of keeping it.
    branchName: payload.branchName === null ? null : toStringOrUndefined(payload.branchName),
    prUrl: toStringOrUndefined(payload.prUrl),
    issueUrls: Array.isArray(payload.issueUrls) ? toStringArray(payload.issueUrls) : undefined,
    title: toStringOrUndefined(payload.title),
    output: toStringOrUndefined(payload.output),
    error: toStringOrUndefined(payload.error),
    durationMs: toFiniteNumberOrUndefined(payload.durationMs),
    numTurns: toFiniteNumberOrUndefined(payload.numTurns),
    totalTokens: toFiniteNumberOrUndefined(payload.totalTokens),
    thinkingTokens: toFiniteNumberOrUndefined(payload.thinkingTokens),
    message: toStringOrUndefined(payload.message),
  });

  if (!result) {
    return sendJson(res, 404, { error: `Task ${taskId} not found` });
  }

  if (!result.applied) {
    return sendJson(res, 409, {
      error: `Task ${taskId} status update refused; current status is ${result.task.status}`,
      status: result.task.status,
      task: result.task,
    });
  }

  if (payload.message && typeof payload.message === 'string') {
    logger.child('runner').info('[%s] %s', taskId, payload.message);
  }

  return sendJson(res, 200, { success: true, task: result.task });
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

export const handleGetRunners = (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): void => {
  if (method !== 'GET') return methodNotAllowed(res);
  const coordinator = resolveCoordinator(options);
  const runners = coordinator.listRunners();
  const credentialsAvailable = Boolean(options.configStore.resolveConfig().githubToken?.trim());
  const payload: RunnersResponse = { runners, credentialsAvailable };
  return sendJson(res, 200, payload, NO_STORE);
};

export const handleCreateRegistrationToken = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);

  const parsed = await readJsonBody(req, res, { emptyBody: 'allow' });
  if (!parsed.ok) return;
  const payload: any = parsed.body;

  const labels = toStringArray(payload?.labels) ?? [];
  const repositories = toStringArray(payload?.repositories) ?? [];
  const nameHint = toTrimmedStringOrUndefined(payload?.nameHint);
  const rawTtl = payload?.ttlMs;
  let ttlMs: number | undefined;
  if (rawTtl !== undefined && rawTtl !== null) {
    if (
      typeof rawTtl !== 'number' ||
      !Number.isFinite(rawTtl) ||
      rawTtl <= 0 ||
      rawTtl > MAX_REGISTRATION_TOKEN_TTL_MS
    ) {
      return sendJson(
        res,
        400,
        { error: `ttlMs must be a positive number up to ${MAX_REGISTRATION_TOKEN_TTL_MS}` },
        NO_STORE
      );
    }
    ttlMs = rawTtl;
  }

  const coordinator = resolveCoordinator(options);
  const result = coordinator.createRegistrationToken({ nameHint, labels, repositories, ttlMs });

  return sendJson(res, 200, result, NO_STORE);
};

export const handleRegisterRunner = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);

  const parsed = await readJsonBody(req, res);
  if (!parsed.ok) return;
  const payload: any = parsed.body;

  const registrationToken =
    typeof payload?.registrationToken === 'string' ? payload.registrationToken.trim() : '';
  if (!registrationToken) {
    return sendJson(res, 400, { error: 'registrationToken is required' });
  }

  const labels = toStringArray(payload?.labels);
  const repositories = toStringArray(payload?.repositories);
  const systemInfo =
    payload?.systemInfo && typeof payload.systemInfo === 'object' ? payload.systemInfo : undefined;

  const coordinator = resolveCoordinator(options);
  try {
    const registered = coordinator.registerRunner({
      registrationToken,
      runnerId: toStringOrUndefined(payload?.runnerId),
      runnerName: toStringOrUndefined(payload?.runnerName),
      labels,
      repositories,
      systemInfo,
    });

    if (!registered) {
      noteRunnerAuth(req, options, false);
      return sendJson(res, 401, {
        error: 'Invalid, expired, or already-consumed registration token',
      });
    }

    noteRunnerAuth(req, options, true);
    return sendJson(
      res,
      200,
      {
        success: true,
        runner: registered.runner,
        runnerToken: registered.runnerToken,
      },
      NO_STORE
    );
  } catch (err: any) {
    if (err instanceof RegistrationTokenError) {
      noteRunnerAuth(req, options, false);
      return sendJson(res, 401, { error: err.message });
    }
    logger.child('web').error('Runner registration failed: %s', err?.stack ?? err);
    return sendJson(res, 500, { error: 'Runner registration failed' });
  }
};

export const handleManageRunnerById = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  pathname: string,
  method: string
): Promise<void> => {
  const match = /^\/api\/runners\/([^/]+)$/.exec(pathname);
  const runnerId = match?.[1] ? (safeDecodeSegment(match[1]) ?? '').trim() : '';
  if (!runnerId) {
    return sendJson(res, 400, { error: 'runnerId is required' });
  }

  const coordinator = resolveCoordinator(options);

  if (method === 'DELETE') {
    const revoked = coordinator.revokeRunner(runnerId);
    if (!revoked) {
      return sendJson(res, 404, { error: `Runner ${runnerId} not found` });
    }
    return sendJson(res, 200, { success: true, revoked: true, runnerId });
  }

  if (method === 'PATCH') {
    const parsed = await readJsonBody(req, res);
    if (!parsed.ok) return;
    const payload: any = parsed.body;

    if (typeof payload?.enabled !== 'boolean') {
      return sendJson(res, 400, { error: 'enabled (boolean) is required' });
    }

    const updated = coordinator.setRunnerEnabled(runnerId, payload.enabled);
    if (!updated) {
      return sendJson(res, 404, { error: `Runner ${runnerId} not found` });
    }
    return sendJson(res, 200, { success: true, runner: updated });
  }

  return methodNotAllowed(res);
};
