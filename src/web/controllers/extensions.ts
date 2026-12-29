import type http from 'node:http';
import { extractPathParam, methodNotAllowed, readJsonObject, sendJson } from '../http.js';
import type { WebServerOptions } from '../types.js';
import { RUNNER_EXTENSION_KIND_VALUES, type RunnerExtensionKind } from '../../shared/contracts.js';
import { RunnerExtensionError } from '../../coordinator/queue.js';
import { NO_STORE, requireRunnerAuth, resolveCoordinator } from './dispatchShared.js';

const EXTENSION_PATCH_FIELDS = ['kind', 'name', 'description', 'content', 'enabled'] as const;
const KIND_SET: ReadonlySet<string> = new Set(RUNNER_EXTENSION_KIND_VALUES);

const parseExtensionBody = async (
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<Record<string, unknown> | null> => {
  const payload = await readJsonObject(req, res, {
    emptyBody: 'malformed',
    allowedKeys: EXTENSION_PATCH_FIELDS,
  });
  if (!payload) return null;
  if (payload.enabled !== undefined && typeof payload.enabled !== 'boolean') {
    sendJson(res, 400, { error: 'enabled must be a boolean' });
    return null;
  }
  return payload;
};

const runExtensionMutation = (res: http.ServerResponse, fn: () => void): void => {
  try {
    fn();
  } catch (err) {
    if (err instanceof RunnerExtensionError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    throw err;
  }
};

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
    const payload = await parseExtensionBody(req, res);
    if (!payload) return;

    return runExtensionMutation(res, () => {
      const created = coordinator.queue.createRunnerExtension({
        kind: payload.kind as RunnerExtensionKind,
        name: payload.name as string,
        description: payload.description as string | undefined,
        content: payload.content as string,
        enabled: payload.enabled as boolean | undefined,
      });
      sendJson(res, 201, created, NO_STORE);
    });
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
  const id = extractPathParam(pathname, /^\/api\/extensions\/([^/]+)$/, res, 'id');
  if (!id) return;

  const coordinator = resolveCoordinator(options);

  if (method === 'PATCH') {
    const patch = await parseExtensionBody(req, res);
    if (!patch) return;

    return runExtensionMutation(res, () => {
      const updated = coordinator.queue.updateRunnerExtension(id, {
        kind: patch.kind as RunnerExtensionKind | undefined,
        name: patch.name as string | undefined,
        description: patch.description as string | undefined,
        content: patch.content as string | undefined,
        enabled: patch.enabled as boolean | undefined,
      });
      if (!updated) {
        sendJson(res, 404, { error: `Extension ${id} not found` });
        return;
      }
      sendJson(res, 200, updated, NO_STORE);
    });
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
