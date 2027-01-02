import type http from 'node:http';
import { logger } from '../../logs/logger.js';
import { methodNotAllowed, readJsonObject, sendJson } from '../http.js';
import type { WebServerOptions } from '../types.js';
import { NO_STORE, resolveCoordinator } from './dispatchShared.js';
import {
  ALL_EFFORTS,
  CANONICAL_AGY_MODELS,
  DEFAULT_DISPATCH_EFFORT,
  DEFAULT_DISPATCH_MODEL,
  resolveConcreteModelId,
  resolveReasoningEffortForModel,
  type ReasoningEffort,
} from '../../shared/models.js';
import type { Coordinator } from '../../coordinator/coordinator.js';
import type { RoutineAuditReport } from '../../shared/contracts.js';
import {
  applyRoutineAuditAction,
  buildRoutineAuditPrompt,
  buildRoutineAuditResponse,
  clearRoutineAuditReport,
  collectRoutineAuditSources,
  computeRoutineAuditStats,
  computeRoutinesAuditHash,
  createRoutineAuditRunner,
  parseRoutineAuditOutput,
  removeRoutineAuditFinding,
  RoutineAuditActionSchema,
  RoutineAuditApplyError,
  writeRoutineAuditReport,
  type RoutineAuditRunner,
} from '../../coordinator/routineAudit.js';

const auditsInFlight = new WeakSet<Coordinator>();
const EFFORT_SET: ReadonlySet<string> = new Set(ALL_EFFORTS);

const resolveAuditRunner = (options: WebServerOptions): RoutineAuditRunner => {
  if (options.routineAuditRunner) return options.routineAuditRunner;
  return createRoutineAuditRunner({
    logger: options.logger ? options.logger.child('routine-audit') : undefined,
  });
};

export const handleRoutineAudit = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string,
  url?: URL,
  shutdownSignal?: AbortSignal
): Promise<void> => {
  const coordinator = resolveCoordinator(options);

  if (method === 'GET') {
    const response = buildRoutineAuditResponse(coordinator.queue, {
      inFlight: auditsInFlight.has(coordinator),
    });
    return sendJson(res, 200, response, NO_STORE);
  }
  if (method === 'DELETE') {
    const findingId = url?.searchParams.get('findingId')?.trim();
    if (findingId) {
      removeRoutineAuditFinding(coordinator.queue, findingId);
    } else {
      clearRoutineAuditReport(coordinator.queue);
    }
    const response = buildRoutineAuditResponse(coordinator.queue, {
      inFlight: auditsInFlight.has(coordinator),
    });
    return sendJson(res, 200, response, NO_STORE);
  }
  if (method !== 'POST') return methodNotAllowed(res);

  const payload = await readJsonObject(req, res, { emptyBody: 'allow', emptyBodyValue: {} });
  if (!payload) return;

  if (
    payload.model !== undefined &&
    (typeof payload.model !== 'string' || payload.model.trim() === '')
  ) {
    return sendJson(res, 400, { error: 'model must be a non-empty string' });
  }
  if (
    payload.effort !== undefined &&
    (typeof payload.effort !== 'string' || !EFFORT_SET.has(payload.effort))
  ) {
    return sendJson(res, 400, { error: `effort must be one of ${ALL_EFFORTS.join(', ')}` });
  }
  if (auditsInFlight.has(coordinator)) {
    return sendJson(res, 409, { error: 'A routine audit is already running' });
  }

  const resolvedConfig = options.configStore.resolveConfig();
  const configuredDefault = resolvedConfig.defaultDispatchModel || DEFAULT_DISPATCH_MODEL;
  const requestedModel = typeof payload.model === 'string' ? payload.model : undefined;
  const model = resolveConcreteModelId(requestedModel, configuredDefault);
  if (requestedModel !== undefined) {
    const known = new Set([
      ...CANONICAL_AGY_MODELS.map((entry) => entry.id),
      ...(options.modelCatalog?.getModels() ?? []).map((entry) => entry.id),
    ]);
    if (!known.has(model)) {
      return sendJson(res, 400, { error: `model '${requestedModel}' is not a known model` });
    }
  }
  const effort: ReasoningEffort = resolveReasoningEffortForModel(
    model,
    typeof payload.effort === 'string'
      ? payload.effort
      : (resolvedConfig.defaultDispatchEffort ?? DEFAULT_DISPATCH_EFFORT)
  );

  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  if (shutdownSignal?.aborted) {
    abortController.abort();
  } else {
    shutdownSignal?.addEventListener('abort', onAbort, { once: true });
  }
  res.once('close', onAbort);

  auditsInFlight.add(coordinator);
  try {
    const sources = collectRoutineAuditSources(coordinator.queue);
    const stats = computeRoutineAuditStats({ ...sources });
    const routinesHash = computeRoutinesAuditHash(sources.routines, sources.extensions);
    const prompt = buildRoutineAuditPrompt({
      routines: sources.routines,
      stats,
      extensions: sources.extensions,
      prTrackingEnabled: resolvedConfig.prAutoHealEnabled,
    });
    const stdout = await resolveAuditRunner(options)({
      prompt,
      model,
      effort,
      signal: abortController.signal,
    });
    const { summary, findings } = parseRoutineAuditOutput(stdout, sources.routines);
    const report: RoutineAuditReport = {
      generatedAt: new Date().toISOString(),
      model,
      effort,
      routinesHash,
      summary,
      findings,
    };
    writeRoutineAuditReport(coordinator.queue, report);
    if (!res.writableEnded && !res.destroyed) {
      sendJson(
        res,
        200,
        buildRoutineAuditResponse(coordinator.queue, { inFlight: false }),
        NO_STORE
      );
    }
  } catch (err) {
    if (abortController.signal.aborted) {
      logger
        .child('web')
        .info('Routine audit aborted (client disconnected or server shutting down)');
      return;
    }
    logger
      .child('web')
      .error(
        'Routine audit failed: %s',
        err instanceof Error ? (err.stack ?? err.message) : String(err)
      );
    if (!res.writableEnded && !res.destroyed) {
      sendJson(res, 502, {
        error: 'Routine audit runner failed; check server logs for details',
      });
    }
  } finally {
    res.off('close', onAbort);
    shutdownSignal?.removeEventListener('abort', onAbort);
    auditsInFlight.delete(coordinator);
  }
};

export const handleRoutineAuditApply = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);

  const payload = await readJsonObject(req, res, { emptyBody: 'malformed' });
  if (!payload) return;

  const actionParsed = RoutineAuditActionSchema.safeParse(payload.action);
  if (!actionParsed.success) {
    const issue = actionParsed.error.issues[0];
    return sendJson(res, 400, {
      error: `Invalid audit action: ${issue ? `${issue.path.join('.') || 'action'}: ${issue.message}` : 'unexpected shape'}`,
    });
  }

  const coordinator = resolveCoordinator(options);
  const resolvedConfig = options.configStore.resolveConfig();
  const allowedRepositoryIds =
    resolvedConfig.repositories.length > 0
      ? new Set(resolvedConfig.repositories.map((repo) => repo.id))
      : undefined;
  const allowedModelIds = new Set([
    ...CANONICAL_AGY_MODELS.map((entry) => entry.id),
    ...(options.modelCatalog?.getModels() ?? []).map((entry) => entry.id),
  ]);
  try {
    const result = applyRoutineAuditAction(coordinator.queue, actionParsed.data, {
      allowedRepositoryIds,
      allowedModelIds,
    });
    if (typeof payload.findingId === 'string' && payload.findingId.trim() !== '') {
      removeRoutineAuditFinding(coordinator.queue, payload.findingId.trim());
    }
    return sendJson(res, 200, result, NO_STORE);
  } catch (err) {
    if (err instanceof RoutineAuditApplyError) {
      return sendJson(res, err.statusCode, { error: err.message });
    }
    throw err;
  }
};
