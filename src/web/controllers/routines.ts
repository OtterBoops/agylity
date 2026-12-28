import type http from 'node:http';
import {
  sendJson,
  methodNotAllowed,
  readJsonBody,
  toFiniteNumberOrUndefined,
  safeDecodeSegment,
  dispatchRefusalStatus,
} from '../http.js';
import type { WebServerOptions } from '../types.js';
import { cascadeFromBody, resolveCoordinator } from './dispatchShared.js';
import { PrPolicyEnum } from '../../config/env.js';
import {
  type PrPolicy,
  type RoutinePrMode,
  type RoutineRepoStrategy,
  type RoutineTriggerMode,
} from '../../shared/contracts.js';
import {
  PR_POLICY_VALUES,
  ROUTINE_PR_MODE_VALUES,
  ROUTINE_REPO_STRATEGY_VALUES,
  ROUTINE_TRIGGER_MODE_VALUES,
} from '../../shared/contracts.js';
import {
  isPlainJsonObject,
  rejectUnknownPatchKeys,
  validateTextFieldPatch,
} from './patchFields.js';

const ROUTINE_PATCH_FIELDS = [
  'title',
  'prompt',
  'repositoryId',
  'repositoryIds',
  'repoStrategy',
  'cascade',
  'autoCreatePr',
  'prPolicy',
  'prMode',
  'enabled',
  'sortOrder',
  'triggerBeforeResetHours',
  'triggerMode',
  'minHeadroomPercent',
] as const;

const REPO_STRATEGIES: ReadonlySet<string> = new Set(ROUTINE_REPO_STRATEGY_VALUES);
const TRIGGER_MODES: ReadonlySet<string> = new Set(ROUTINE_TRIGGER_MODE_VALUES);
const PR_MODES: ReadonlySet<string> = new Set(ROUTINE_PR_MODE_VALUES);

interface RoutineTargetPatch {
  repositoryIds?: string[];
  repoStrategy?: RoutineRepoStrategy;
}

// `repositoryIds` supersedes `repositoryId`, but the legacy key is still accepted so an older client
// keeps working; both collapse to one deduped list whose first entry is the stored repository_id.
const parseRoutineTargets = (
  body: any,
  options: { required: boolean }
): { ok: true; value: RoutineTargetPatch } | { ok: false; error: string } => {
  const rawIds = body?.repositoryIds;
  let repositoryIds: string[] | undefined;
  if (rawIds !== undefined) {
    if (!Array.isArray(rawIds) || rawIds.some((entry) => typeof entry !== 'string')) {
      return { ok: false, error: 'repositoryIds must be an array of repository ids' };
    }
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const entry of rawIds as string[]) {
      const id = entry.trim();
      if (id === '') continue;
      const key = id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      ids.push(id);
    }
    if (ids.length === 0) {
      return { ok: false, error: 'repositoryIds must name at least one repository' };
    }
    repositoryIds = ids;
  }

  const rawRepositoryId = body?.repositoryId;
  if (
    rawRepositoryId !== undefined &&
    (typeof rawRepositoryId !== 'string' || rawRepositoryId.trim() === '')
  ) {
    return { ok: false, error: 'repositoryId must be a non-empty string' };
  }

  if (options.required && repositoryIds === undefined && rawRepositoryId === undefined) {
    return {
      ok: false,
      error: 'title, prompt, and repositoryId are required for routine task',
    };
  }

  const rawStrategy = body?.repoStrategy;
  if (rawStrategy !== undefined && !REPO_STRATEGIES.has(rawStrategy)) {
    return {
      ok: false,
      error: `repoStrategy must be ${ROUTINE_REPO_STRATEGY_VALUES.map((value) => `'${value}'`).join(', ')}`,
    };
  }

  return {
    ok: true,
    value: {
      ...(repositoryIds === undefined ? {} : { repositoryIds }),
      ...(rawStrategy === undefined ? {} : { repoStrategy: rawStrategy as RoutineRepoStrategy }),
    },
  };
};

const parseOptionalPrPolicy = (
  raw: unknown
): { ok: true; value: PrPolicy | null | undefined } | { ok: false; error: string } => {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null || raw === '') return { ok: true, value: null };
  const parsed = PrPolicyEnum.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: `prPolicy must be ${PR_POLICY_VALUES.map((value) => `'${value}'`).join(', ')}, or null`,
    };
  }
  return { ok: true, value: parsed.data };
};

const validateRoutineLimits = (body: any): string | undefined => {
  if (!body || typeof body !== 'object') return undefined;
  if (body.triggerBeforeResetHours !== undefined && body.triggerBeforeResetHours !== null) {
    const hours = body.triggerBeforeResetHours;
    if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0) {
      return 'triggerBeforeResetHours must be a finite number greater than 0';
    }
  }
  if (body.minHeadroomPercent !== undefined && body.minHeadroomPercent !== null) {
    const headroom = body.minHeadroomPercent;
    if (
      typeof headroom !== 'number' ||
      !Number.isFinite(headroom) ||
      headroom < 0 ||
      headroom > 100
    ) {
      return 'minHeadroomPercent must be a finite number between 0 and 100';
    }
  }
  return undefined;
};

const validateTriggerMode = (body: any): string | undefined => {
  if (body?.triggerMode === undefined) return undefined;
  if (typeof body.triggerMode !== 'string' || !TRIGGER_MODES.has(body.triggerMode)) {
    return "triggerMode must be 'pre_reset' or 'on_reset'";
  }
  return undefined;
};

const validatePrMode = (body: any): string | undefined => {
  if (body?.prMode === undefined) return undefined;
  if (typeof body.prMode !== 'string' || !PR_MODES.has(body.prMode)) {
    return "prMode must be 'per_run' or 'rolling'";
  }
  return undefined;
};

export const handleRoutineTasks = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  _url: URL,
  method: string
): Promise<void> => {
  const coordinator = resolveCoordinator(options);

  if (method === 'GET') {
    const list = coordinator.queue.listRoutineTasks();
    return sendJson(
      res,
      200,
      list.map((rt) => ({ ...rt, eligibility: coordinator.computeRoutineEligibility(rt) })),
      { 'Cache-Control': 'no-store' }
    );
  }

  if (method === 'POST') {
    const parsed = await readJsonBody(req, res, { emptyBody: 'malformed' });
    if (!parsed.ok) return;
    const payload: any = parsed.body;

    const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
    const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim() : '';
    const repositoryId =
      typeof payload?.repositoryId === 'string' ? payload.repositoryId.trim() : '';
    if (!title || !prompt) {
      return sendJson(res, 400, {
        error: 'title, prompt, and repositoryId are required for routine task',
      });
    }

    const targets = parseRoutineTargets(payload, { required: true });
    if (!targets.ok) {
      return sendJson(res, 400, { error: targets.error });
    }

    const limitError = validateRoutineLimits(payload);
    if (limitError) {
      return sendJson(res, 400, { error: limitError });
    }
    const triggerModeError = validateTriggerMode(payload);
    if (triggerModeError) {
      return sendJson(res, 400, { error: triggerModeError });
    }
    const prModeError = validatePrMode(payload);
    if (prModeError) {
      return sendJson(res, 400, { error: prModeError });
    }

    const cascadeParse = cascadeFromBody(payload.cascade, options);
    if (!cascadeParse.ok) {
      return sendJson(res, 400, { error: cascadeParse.error });
    }
    const policyParsed = parseOptionalPrPolicy(payload.prPolicy);
    if (!policyParsed.ok) {
      return sendJson(res, 400, { error: policyParsed.error });
    }

    let created = coordinator.queue.createRoutineTask({
      title,
      prompt,
      ...(targets.value.repositoryIds
        ? { repositoryIds: targets.value.repositoryIds }
        : { repositoryId }),
      ...(targets.value.repoStrategy === undefined
        ? {}
        : { repoStrategy: targets.value.repoStrategy }),
      cascade: cascadeParse.cascade,
      autoCreatePr: payload.autoCreatePr !== false,
      prPolicy: policyParsed.value,
      prMode: (payload.prMode as RoutinePrMode | undefined) ?? 'per_run',
      enabled: payload.enabled !== false,
      sortOrder: toFiniteNumberOrUndefined(payload.sortOrder) ?? 0,
      triggerBeforeResetHours:
        payload.triggerBeforeResetHours === null
          ? null
          : (toFiniteNumberOrUndefined(payload.triggerBeforeResetHours) ?? null),
      triggerMode: (payload.triggerMode as RoutineTriggerMode | undefined) ?? 'pre_reset',
      minHeadroomPercent:
        payload.minHeadroomPercent === null
          ? null
          : (toFiniteNumberOrUndefined(payload.minHeadroomPercent) ?? null),
    });
    if (created.triggerMode === 'on_reset') {
      created = coordinator.seedOnResetRoutineCycles(created);
    }

    return sendJson(res, 201, {
      ...created,
      eligibility: coordinator.computeRoutineEligibility(created),
    });
  }

  return methodNotAllowed(res);
};

export const handleRoutineTaskById = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  pathname: string,
  method: string
): Promise<void> => {
  const match = /^\/api\/routines\/([^/]+)(?:\/(dispatch))?$/.exec(pathname);
  const id = match?.[1] ? safeDecodeSegment(match[1]) : '';
  const action = match?.[2];
  if (!id) return sendJson(res, 400, { error: 'id is required' });

  const coordinator = resolveCoordinator(options);

  if (action === 'dispatch') {
    if (method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
    const rt = coordinator.queue.getRoutineTask(id);
    if (!rt) return sendJson(res, 404, { error: `Routine task ${id} not found` });

    const dispatchRes = await coordinator.triggerRoutineRun(rt);

    return sendJson(
      res,
      dispatchRes.success ? 200 : dispatchRefusalStatus(dispatchRes.code),
      dispatchRes
    );
  }

  if (method === 'GET') {
    const rt = coordinator.queue.getRoutineTask(id);
    if (!rt) return sendJson(res, 404, { error: `Routine task ${id} not found` });
    return sendJson(
      res,
      200,
      { ...rt, eligibility: coordinator.computeRoutineEligibility(rt) },
      { 'Cache-Control': 'no-store' }
    );
  }

  if (method === 'PATCH') {
    const parsed = await readJsonBody(req, res, { emptyBody: 'malformed' });
    if (!parsed.ok) return;
    const patch: any = parsed.body;
    if (!isPlainJsonObject(patch)) {
      return sendJson(res, 400, { error: 'Request body must be a JSON object' });
    }

    const unknownError = rejectUnknownPatchKeys(patch, ROUTINE_PATCH_FIELDS);
    if (unknownError) return sendJson(res, 400, { error: unknownError });

    const textError = validateTextFieldPatch(patch);
    if (textError) return sendJson(res, 400, { error: textError });
    const limitError = validateRoutineLimits(patch);
    if (limitError) return sendJson(res, 400, { error: limitError });
    const triggerModeError = validateTriggerMode(patch);
    if (triggerModeError) return sendJson(res, 400, { error: triggerModeError });
    const prModeError = validatePrMode(patch);
    if (prModeError) return sendJson(res, 400, { error: prModeError });

    const policyParsed = parseOptionalPrPolicy(patch?.prPolicy);
    if (!policyParsed.ok) {
      return sendJson(res, 400, { error: policyParsed.error });
    }
    if ('prPolicy' in patch) {
      patch.prPolicy = policyParsed.value;
    }

    const targets = parseRoutineTargets(patch, { required: false });
    if (!targets.ok) {
      return sendJson(res, 400, { error: targets.error });
    }

    if ('cascade' in patch) {
      const cascadeParse = cascadeFromBody(patch.cascade, options);
      if (!cascadeParse.ok) return sendJson(res, 400, { error: cascadeParse.error });
      patch.cascade = cascadeParse.cascade;
    }

    const existing = coordinator.queue.getRoutineTask(id);
    if (!existing) return sendJson(res, 404, { error: `Routine task ${id} not found` });

    const switchedToOnReset =
      patch.triggerMode === 'on_reset' && existing.triggerMode !== 'on_reset';
    const clearedStamps =
      patch.triggerMode !== undefined &&
      patch.triggerMode !== existing.triggerMode &&
      patch.triggerMode === 'pre_reset';
    let updated = coordinator.queue.updateRoutineTask(id, {
      ...patch,
      ...targets.value,
      ...(clearedStamps ? { lastTriggeredCycles: {}, lastTriggeredResetTime: null } : {}),
    });
    if (!updated) return sendJson(res, 404, { error: `Routine task ${id} not found` });
    if (switchedToOnReset) {
      updated = coordinator.seedOnResetRoutineCycles(updated);
    } else if (patch.cascade !== undefined && updated.triggerMode === 'on_reset') {
      updated = coordinator.seedOnResetRoutineCycles(updated, { preserveExisting: true });
    }
    return sendJson(res, 200, {
      ...updated,
      eligibility: coordinator.computeRoutineEligibility(updated),
    });
  }

  if (method === 'DELETE') {
    const deleted = coordinator.queue.deleteRoutineTask(id);
    if (!deleted) return sendJson(res, 404, { error: `Routine task ${id} not found` });
    return sendJson(res, 200, { success: true, deleted: true });
  }

  return methodNotAllowed(res);
};
