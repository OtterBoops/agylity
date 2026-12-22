import type http from 'node:http';
import { sendJson, methodNotAllowed } from '../http.js';
import { logger } from '../../logs/logger.js';
import type { WebServerOptions } from '../types.js';
import { resolveCoordinator } from './dispatchShared.js';
import type { PoolGroup, QuotaSnapshot } from '../../sentry/models.js';
import { computeBurnProjection, snapshotsFromSentryState } from '../../sentry/models.js';
import { toPercentFloor } from '../../shared/percent.js';
import {
  createInitialState,
  type SentryAlertState,
  type SentryStateManager,
} from '../../sentry/state.js';

const withCatalogModels = (
  snapshots: QuotaSnapshot[],
  options: WebServerOptions
): QuotaSnapshot[] => {
  if (!options.modelCatalog) return snapshots;
  const catalog = options.modelCatalog.getModels();
  if (catalog.length === 0) return snapshots;

  const labelsByPoolGroup = new Map<PoolGroup, string[]>();
  for (const entry of catalog) {
    const labels = labelsByPoolGroup.get(entry.poolGroup) ?? [];
    labels.push(entry.label);
    labelsByPoolGroup.set(entry.poolGroup, labels);
  }

  return snapshots.map((snapshot) => {
    const labels = labelsByPoolGroup.get(snapshot.poolGroup);
    return labels && labels.length > 0 ? { ...snapshot, models: labels } : snapshot;
  });
};

const withStoredProjections = (
  snapshots: QuotaSnapshot[],
  sentryState: SentryStateManager
): QuotaSnapshot[] => {
  const pools = sentryState.getState().pools;
  return snapshots.map((snapshot) => {
    const pool = pools[snapshot.poolId];
    if (!pool?.samples || pool.samples.length === 0) return snapshot;
    const burnProjection = computeBurnProjection({
      samples: pool.samples,
      resetTime: snapshot.resetTime,
    });
    return burnProjection ? { ...snapshot, burnProjection } : snapshot;
  });
};

/**
 * A state that has never finished a probe is byte-identical to `createInitialState` (empty pools,
 * `unreachable`), which is the only case the route may probe for. `lastProbeAt` cannot tell them
 * apart because the initial state stamps it.
 */
const hasProbeState = (state: SentryAlertState): boolean =>
  state.authRequired === true ||
  Object.keys(state.pools ?? {}).length > 0 ||
  state.lastProbeSource !== 'unreachable';

export const handleGetQuota = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  if (method !== 'GET') return methodNotAllowed(res);

  try {
    let snapshots: QuotaSnapshot[] = [];
    const force = new URL(req.url ?? '/', 'http://localhost').searchParams.get('refresh') === '1';
    const stored = options.sentryState?.getState();

    if (!force && options.sentryState && stored && hasProbeState(stored)) {
      if (stored.authRequired) {
        return sendJson(res, 401, {
          error: 'Authentication Required',
          code: 'AUTH_REQUIRED',
        });
      }
      // Prefer the last full in-memory probe (preserves 5h shortTerm buckets and credits) without
      // spawning a new CLI probe; fall back to SQLite sentryState only before the first probe runs.
      const cached = options.quotaClient?.getCachedSnapshots?.() ?? [];
      const base = cached.length > 0 ? cached : snapshotsFromSentryState(stored);
      snapshots = withStoredProjections(base, options.sentryState);
    } else if (options.quotaClient) {
      // The scheduled sentry loop owns probing; only ?refresh=1 or a never-probed state probes here.
      const probed = await options.quotaClient.fetchQuota(force);
      snapshots = options.sentryState ? withStoredProjections(probed, options.sentryState) : probed;
    } else if (options.sentryState) {
      snapshots = snapshotsFromSentryState(options.sentryState.getState());
    }
    return sendJson(res, 200, withCatalogModels(snapshots, options), {
      'Cache-Control': 'no-store',
    });
  } catch (err: any) {
    const authRequired = err?.code === 'AUTH_REQUIRED';
    logger.child('web').error('Quota fetch failed: %s', err?.stack ?? err);
    return sendJson(res, authRequired ? 401 : 500, {
      error: authRequired ? 'Authentication Required' : 'Failed to fetch quota',
      code: err?.code,
    });
  }
};

export const handleGetSummary = (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): void => {
  if (method !== 'GET') return methodNotAllowed(res);

  const resolved = options.configStore.resolveConfig();
  const coordinator = resolveCoordinator(options);
  const snapshots = options.sentryState
    ? snapshotsFromSentryState(options.sentryState.getState())
    : [];
  const percentFor = (poolGroup: PoolGroup): number | null => {
    const match = snapshots.find((s) => s.poolGroup === poolGroup || s.poolId === poolGroup);
    return match ? toPercentFloor(Math.max(0, Math.min(1, match.remainingFraction))) : null;
  };
  const resetFor = (poolGroup: PoolGroup): string | null => {
    const match = snapshots.find((s) => s.poolGroup === poolGroup || s.poolId === poolGroup);
    const resetTime = match?.resetTime?.trim();
    return resetTime ? resetTime : null;
  };
  const nowMs = Date.now();
  const upcomingResets = snapshots
    .map((snapshot) => snapshot.resetTime?.trim() ?? '')
    .filter((value) => value !== '')
    .map((value) => ({ value, ms: Date.parse(value) }))
    .filter((entry) => Number.isFinite(entry.ms) && entry.ms > nowMs)
    .sort((a, b) => a.ms - b.ms);
  const nextReset = upcomingResets[0];
  const cachedSnapshots = options.quotaClient?.getCachedSnapshots?.() ?? [];
  const creditSource = cachedSnapshots.length > 0 ? cachedSnapshots : snapshots;
  const remainingCredits =
    creditSource.find((snapshot) => typeof snapshot.remainingCredits === 'number')
      ?.remainingCredits ?? null;

  const runners = coordinator.listRunners();
  const onlineRunners = runners.filter((runner) => runner.enabled && runner.status !== 'offline');
  const autonomy = coordinator.getAutonomyQuench(nowMs);

  return sendJson(
    res,
    200,
    {
      geminiPercent: percentFor('gemini'),
      claudePercent: percentFor('claude'),
      agyVersion: options.agyUpdater?.getCachedVersion() ?? null,
      runnersOnline: onlineRunners.length,
      runnersBusy: onlineRunners.filter((runner) => runner.status === 'busy').length,
      runnersTotal: runners.length,
      tasksActive:
        coordinator.queue.countTasks({ status: 'claimed' }) +
        coordinator.queue.countTasks({ status: 'executing' }),
      tasksQueued: coordinator.queue.countTasks({ status: 'queued' }),
      backlogPending: coordinator.queue.countBacklogTasks({ status: 'pending' }),
      backlogPaused: coordinator.queue.countBacklogTasks({ status: 'paused' }),
      remainingCredits,
      coordinatorEnabled: resolved.coordinatorEnabled !== false,
      routinesEnabled: resolved.routinesEnabled !== false,
      autonomyQuenched: autonomy.quenched,
      autonomyRemainingMs: autonomy.remainingMs,
      geminiResetTime: resetFor('gemini'),
      claudeResetTime: resetFor('claude'),
      nextResetTime: nextReset?.value ?? null,
      nextResetHours: nextReset ? Math.round(((nextReset.ms - nowMs) / 3_600_000) * 10) / 10 : null,
    },
    { 'Cache-Control': 'no-store' }
  );
};

export const handleGetAlerts = (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): void => {
  if (method !== 'GET') return methodNotAllowed(res);
  const alertData = options.sentryState?.getState() ?? createInitialState();
  return sendJson(res, 200, alertData, { 'Cache-Control': 'no-store' });
};

export const handleDismissAlerts = async (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  options: WebServerOptions,
  method: string
): Promise<void> => {
  if (method !== 'POST') return methodNotAllowed(res);
  if (!options.sentryState) {
    return sendJson(res, 503, { error: 'Sentry state is unavailable' });
  }

  const dismissed = options.sentryState.dismissEarlyResetNotice();
  try {
    await options.sentryState.save();
  } catch (err: any) {
    logger.child('web').error('Failed to persist alert dismissal: %s', err?.message ?? err);
    return sendJson(res, 500, { error: 'Failed to persist dismissal' });
  }

  return sendJson(res, 200, { success: true, dismissed, earlyResetNotice: null });
};
