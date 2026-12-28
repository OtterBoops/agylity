import type http from 'node:http';
import {
  sendJson,
  methodNotAllowed,
  readJsonBody,
  toStringOrUndefined,
  toTrimmedStringOrUndefined,
  toStringArray,
  toFiniteNumberOrUndefined,
  safeDecodeSegment,
} from '../http.js';
import type { WebServerOptions } from '../types.js';
import { MAX_REGISTRATION_TOKEN_TTL_MS, type RunnersResponse } from '../../shared/contracts.js';
import { logger } from '../../logs/logger.js';
import { RegistrationTokenError, type SwarmTask } from '../../coordinator/queue.js';
import { TaskStatusSchema, type RunnerLeaseBlockReason } from '../../coordinator/models.js';
import {
  resolveCoordinator,
  requireRunnerAuth,
  noteRunnerAuth,
  NO_STORE,
} from './dispatchShared.js';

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
      const extensionsHash = coordinator.queue.getRunnerExtensionsHash();
      return sendJson(
        res,
        200,
        {
          task,
          credentialsAvailable,
          extensionsHash,
          // Same channel as the token: the identity configured for this deployment, when it has one.
          ...(task && gitIdentity ? { gitIdentity } : {}),
          // The lease travels in memory on this response only: never a row, never a log.
          ...(task && githubToken ? { githubToken } : {}),
          ...(task ? { githubFooterEnabled: resolved.githubFooterEnabled } : {}),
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
