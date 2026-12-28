import type http from 'node:http';
import { methodNotAllowed, readJsonBody, safeDecodeSegment, sendJson } from '../http.js';
import type { WebServerOptions } from '../types.js';
import { RUNNER_EXTENSION_KIND_VALUES, type RunnerExtensionKind } from '../../shared/contracts.js';
import { RunnerExtensionError } from '../../coordinator/queue.js';
import { NO_STORE, requireRunnerAuth, resolveCoordinator } from './dispatchShared.js';
import { isPlainJsonObject, rejectUnknownPatchKeys } from './patchFields.js';

const EXTENSION_PATCH_FIELDS = ['kind', 'name', 'description', 'content', 'enabled'] as const;
const KIND_SET: ReadonlySet<string> = new Set(RUNNER_EXTENSION_KIND_VALUES);

export const handleRunnerExtensions = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  url: URL,
  method: string
): Promise<void> => {
  const coordinator = resolveCoordinator(options);

  if (method === 'GET') {
    const rawKind = url.searchParams.get('kind')?.trim();
    if (rawKind && !KIND_SET.has(rawKind)) {
      return sendJson(res, 400, { error: "kind must be 'skill' or 'rule'" });
    }
    const extensions = coordinator.queue.listRunnerExtensions(
      rawKind ? { kind: rawKind as RunnerExtensionKind } : {}
    );
    const hash = coordinator.queue.getRunnerExtensionsHash();
    return sendJson(res, 200, { extensions, hash }, NO_STORE);
  }

  if (method === 'POST') {
    const parsed = await readJsonBody(req, res, { emptyBody: 'malformed' });
    if (!parsed.ok) return;
    if (!isPlainJsonObject(parsed.body)) {
      return sendJson(res, 400, { error: 'Request body must be a JSON object' });
    }
    const payload = parsed.body as Record<string, unknown>;
    const unknownError = rejectUnknownPatchKeys(payload, EXTENSION_PATCH_FIELDS);
    if (unknownError) return sendJson(res, 400, { error: unknownError });

    if (payload.enabled !== undefined && typeof payload.enabled !== 'boolean') {
      return sendJson(res, 400, { error: 'enabled must be a boolean' });
    }

    try {
      const created = coordinator.queue.createRunnerExtension({
        kind: payload.kind as RunnerExtensionKind,
        name: payload.name as string,
        description: payload.description as string | undefined,
        content: payload.content as string,
        enabled: payload.enabled,
      });
      return sendJson(res, 201, created, NO_STORE);
    } catch (err) {
      if (err instanceof RunnerExtensionError) {
        return sendJson(res, err.statusCode, { error: err.message });
      }
      throw err;
    }
  }

  return methodNotAllowed(res);
};

export const handleRunnerExtensionById = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  pathname: string,
  method: string
): Promise<void> => {
  const match = /^\/api\/extensions\/([^/]+)$/.exec(pathname);
  const id = match?.[1] ? (safeDecodeSegment(match[1]) ?? '').trim() : '';
  if (!id) return sendJson(res, 400, { error: 'id is required' });

  const coordinator = resolveCoordinator(options);

  if (method === 'PATCH') {
    const parsed = await readJsonBody(req, res, { emptyBody: 'malformed' });
    if (!parsed.ok) return;
    if (!isPlainJsonObject(parsed.body)) {
      return sendJson(res, 400, { error: 'Request body must be a JSON object' });
    }
    const patch = parsed.body as Record<string, unknown>;
    const unknownError = rejectUnknownPatchKeys(patch, EXTENSION_PATCH_FIELDS);
    if (unknownError) return sendJson(res, 400, { error: unknownError });

    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
      return sendJson(res, 400, { error: 'enabled must be a boolean' });
    }

    try {
      const updated = coordinator.queue.updateRunnerExtension(id, {
        kind: patch.kind as RunnerExtensionKind | undefined,
        name: patch.name as string | undefined,
        description: patch.description as string | undefined,
        content: patch.content as string | undefined,
        enabled: patch.enabled,
      });
      if (!updated) return sendJson(res, 404, { error: `Extension ${id} not found` });
      return sendJson(res, 200, updated, NO_STORE);
    } catch (err) {
      if (err instanceof RunnerExtensionError) {
        return sendJson(res, err.statusCode, { error: err.message });
      }
      throw err;
    }
  }

  if (method === 'DELETE') {
    const deleted = coordinator.queue.deleteRunnerExtension(id);
    if (!deleted) return sendJson(res, 404, { error: `Extension ${id} not found` });
    return sendJson(res, 200, { success: true, deleted: true }, NO_STORE);
  }

  return methodNotAllowed(res);
};

export const handleGetRunnerExtensionsBundle = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): void => {
  if (method !== 'GET') return methodNotAllowed(res);

  const coordinator = resolveCoordinator(options);
  const auth = requireRunnerAuth(req, res, options, coordinator);
  if (!auth) return;

  const bundle = coordinator.queue.getRunnerExtensionsBundle();
  return sendJson(res, 200, bundle, NO_STORE);
};
