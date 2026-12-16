import type http from 'node:http';
import { sendJson, methodNotAllowed } from '../http.js';
import type { WebServerOptions } from '../types.js';

export const handleAlertEvents = (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  url: URL,
  method: string
): void => {
  if (method !== 'GET' && method !== 'DELETE') return methodNotAllowed(res);
  if (!options.sentryState) {
    return sendJson(res, 503, { error: 'Sentry state is unavailable' });
  }

  if (method === 'DELETE') {
    try {
      const cleared = options.sentryState.clearAlertEvents();
      return sendJson(res, 200, { cleared }, { 'Cache-Control': 'no-store' });
    } catch (err: any) {
      return sendJson(res, 500, { error: 'Failed to clear alert history', code: err?.code });
    }
  }

  const params = url.searchParams;
  // The store clamps and defaults the page size, so only a usable number is forwarded.
  const rawLimit = params.get('limit');
  const parsedLimit = rawLimit === null ? undefined : Number(rawLimit);
  const limit = Number.isFinite(parsedLimit) ? parsedLimit : undefined;
  const before = params.get('before');
  const pool = params.get('pool');
  const kind = params.get('kind');

  try {
    const page = options.sentryState.listAlertEvents({
      limit,
      before,
      poolId: pool && pool.trim() !== '' ? pool.trim() : null,
      kind: kind && kind.trim() !== '' ? kind.trim() : null,
    });
    return sendJson(res, 200, page, { 'Cache-Control': 'no-store' });
  } catch (err: any) {
    return sendJson(res, 500, { error: 'Failed to read alert history', code: err?.code });
  }
};
