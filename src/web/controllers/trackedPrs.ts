import type http from 'node:http';
import { methodNotAllowed, sendJson } from '../http.js';
import type { WebServerOptions } from '../types.js';
import { resolveCoordinator } from './dispatchShared.js';
import { TrackedPrStateSchema } from '../schemas/common.js';
import { pollTrackedPrs } from '../../coordinator/prPoller.js';

export const handleGetTrackedPrs = (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  url: URL,
  method: string
): void => {
  if (method !== 'GET') {
    methodNotAllowed(res);
    return;
  }

  const stateParam = url.searchParams.get('state');
  const parsedState = stateParam ? TrackedPrStateSchema.safeParse(stateParam) : undefined;
  if (stateParam && !parsedState?.success) {
    sendJson(res, 400, { error: `Unknown tracked PR state: ${stateParam}` });
    return;
  }

  const limitParam = url.searchParams.get('limit');
  let limit: number | undefined;
  if (limitParam !== null) {
    const parsedLimit = Number(limitParam);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 500) {
      sendJson(res, 400, { error: 'limit must be an integer between 1 and 500' });
      return;
    }
    limit = parsedLimit;
  }

  const coordinator = resolveCoordinator(options);
  const prs = coordinator.queue.listTrackedPrs({
    state: parsedState?.success ? parsedState.data : undefined,
    repositoryId: url.searchParams.get('repositoryId')?.trim() || undefined,
    originId: url.searchParams.get('originId')?.trim() || undefined,
    limit,
  });

  sendJson(res, 200, { prs }, { 'Cache-Control': 'no-store' });
};

export const handleRefreshTrackedPrs = async (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  if (method !== 'POST') {
    methodNotAllowed(res);
    return;
  }

  const coordinator = resolveCoordinator(options);
  const result = options.refreshTrackedPrs
    ? await options.refreshTrackedPrs()
    : await pollTrackedPrs({
        configStore: options.configStore,
        coordinator,
        logger: options.logger?.child('pr-poller'),
      });
  const prs = coordinator.queue.listTrackedPrs({ state: 'open' });

  sendJson(
    res,
    200,
    {
      skipped: result.skipped,
      ...(result.reason ? { reason: result.reason } : {}),
      pruned: result.pruned,
      polled: result.polled,
      healed: result.healed,
      failedRepos: result.failedRepos,
      prs,
    },
    { 'Cache-Control': 'no-store' }
  );
};
