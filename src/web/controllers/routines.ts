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
import { cascadeFromBody, resolveCoordinator } from './dispatch.js';
import { DEFAULT_QUOTA_BURN_MAX_HOURS, PrPolicyEnum } from '../../config/env.js';
import { type PrPolicy, type RoutineRepoStrategy } from '../../shared/contracts.js';
import { PR_POLICY_VALUES, ROUTINE_REPO_STRATEGY_VALUES } from '../../shared/contracts.js';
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
  'enabled',
  'sortOrder',
  'triggerBeforeResetHours',
  'minHeadroomPercent',
] as const;

const REPO_STRATEGIES: ReadonlySet<string> = new Set(ROUTINE_REPO_STRATEGY_VALUES);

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
  if (body.triggerBeforeResetHours !== undefined) {
    const hours = body.triggerBeforeResetHours;
    if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0) {
      return 'triggerBeforeResetHours must be a finite number greater than 0';
    }
  }
  if (body.minHeadroomPercent !== undefined) {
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

    const cascadeParse = cascadeFromBody(payload.cascade, options);
    if (!cascadeParse.ok) {
      return sendJson(res, 400, { error: cascadeParse.error });
    }
    const policyParsed = parseOptionalPrPolicy(payload.prPolicy);
    if (!policyParsed.ok) {
      return sendJson(res, 400, { error: policyParsed.error });
    }

    const created = coordinator.queue.createRoutineTask({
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
      enabled: payload.enabled !== false,
      sortOrder: toFiniteNumberOrUndefined(payload.sortOrder) ?? 0,
      triggerBeforeResetHours:
        toFiniteNumberOrUndefined(payload.triggerBeforeResetHours) ?? DEFAULT_QUOTA_BURN_MAX_HOURS,
      minHeadroomPercent: toFiniteNumberOrUndefined(payload.minHeadroomPercent) ?? 10,
    });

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
  const match = /^\/api\/routines\/([^/]+)(?:\/(trigger))?$/.exec(pathname);
  const id = match?.[1] ? safeDecodeSegment(match[1]) : '';
  const action = match?.[2];
  if (!id) return sendJson(res, 400, { error: 'id is required' });

  const coordinator = resolveCoordinator(options);

  if (action === 'trigger') {
    if (method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
    const rt = coordinator.queue.getRoutineTask(id);
    if (!rt) return sendJson(res, 404, { error: `Routine task ${id} not found` });

    // The same controller reports this routine as "disabled and will not dispatch", so it may not dispatch.
    if (!rt.enabled) {
      return sendJson(res, 409, {
        error: `Routine task ${id} is disabled; enable it before triggering a run`,
      });
    }

    const dispatchRes = await coordinator.triggerRoutineRun(rt);

    return sendJson(res, dispatchRefusalStatus(dispatchRes.code), dispatchRes);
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

    const updated = coordinator.queue.updateRoutineTask(id, { ...patch, ...targets.value });
    if (!updated) return sendJson(res, 404, { error: `Routine task ${id} not found` });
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
