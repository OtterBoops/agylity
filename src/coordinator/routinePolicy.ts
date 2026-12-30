import type {
  RoutineTaskRecord,
  RoutineEligibilityStatus,
  RoutineTriggerMode,
  SwarmTask,
} from '../shared/contracts.js';
import type { PoolGroup, QuotaSnapshot } from '../sentry/models.js';
import type { ResolvedConfig } from '../config/types.js';
import { DEFAULT_QUOTA_BURN_MAX_HOURS } from '../shared/defaults.js';
import { normalizeResetTime } from '../shared/resetTime.js';
import {
  ROUTINE_CYCLE_REARM_STATUSES,
  calculateEffectiveHeadroomPercent,
  findPoolForGroup,
  poolDispatchEnabled,
  poolGroupOfPoolId,
  poolHoursUntilReset,
  resolvePoolGroupForModelOrNull,
} from './models.js';

export interface RoutinePolicyDeps {
  config: { resolveConfig(): ResolvedConfig };
  queue: {
    hasActiveTaskForOrigin(originId: string): boolean;
    getLatestTaskForOrigin(
      originId: string,
      poolGroup?: string,
      repositoryId?: string
    ): SwarmTask | undefined;
    getTask(id: string): SwarmTask | undefined;
  };
  getActivePools(): QuotaSnapshot[];
  resolveDispatchModel(model: string | undefined, configuredDefault: string): string;
}

export const routineLimits = (
  rt: RoutineTaskRecord,
  resolved: ResolvedConfig
): { triggerHours: number; minHeadroom: number } => {
  const safetyFloor = resolved.minDispatchHeadroomPercent ?? 10;
  const defaultMinHeadroom =
    resolved.quotaBurnMinHeadroomPercent > 0 ? resolved.quotaBurnMinHeadroomPercent : safetyFloor;
  return {
    triggerHours:
      rt.triggerBeforeResetHours !== null && rt.triggerBeforeResetHours > 0
        ? rt.triggerBeforeResetHours
        : (resolved.quotaBurnMaxHours ?? DEFAULT_QUOTA_BURN_MAX_HOURS),
    minHeadroom: Math.max(
      rt.minHeadroomPercent ?? defaultMinHeadroom,
      resolved.minDispatchHeadroomPercent ?? 0
    ),
  };
};

/** The run a cycle stamp refers to: the latest task for that pool, else the recorded last task. */
export const cycleRun = (
  rt: RoutineTaskRecord,
  poolKey: string,
  deps: RoutinePolicyDeps
): SwarmTask | undefined => {
  const latest = deps.queue.getLatestTaskForOrigin(rt.id, poolKey);
  if (latest) return latest;
  const previous = rt.lastTaskId ? deps.queue.getTask(rt.lastTaskId) : undefined;
  if (!previous) return undefined;
  // last_task_id is one column, so it only stands in for a run on the same pool group.
  return poolGroupOfPoolId(previous.poolGroup) === poolGroupOfPoolId(poolKey)
    ? previous
    : undefined;
};

export const ROUTINE_UNOPENED_CYCLE = 'unopened';

/** Keys routine cycles on the 5h window when present so multi-window pre-reset burns re-arm. */
export const routineCycleStamp = (
  pool: Pick<QuotaSnapshot, 'resetTime' | 'shortTerm'>,
  triggerMode: RoutineTriggerMode = 'pre_reset'
): string | undefined => {
  if (triggerMode === 'on_reset') return pool.resetTime || ROUTINE_UNOPENED_CYCLE;
  return pool.shortTerm?.resetTime || pool.resetTime;
};

const CYCLE_STAMP_TOLERANCE_MS = 2 * 60_000;

const normalizeCycleStamp = (stamp: string | undefined): string => {
  if (!stamp) return '';
  if (stamp === ROUTINE_UNOPENED_CYCLE) return ROUTINE_UNOPENED_CYCLE;
  return normalizeResetTime(stamp) || stamp.trim();
};

// ACP /usage reports reset times at minute granularity while CLI/RPC report seconds, and upstream
// deadlines can wobble across a :59 -> :00 boundary; any two ISO stamps within 2m are one cycle.
const sameCycleStamp = (a: string | undefined, b: string | undefined): boolean => {
  const normA = normalizeCycleStamp(a);
  const normB = normalizeCycleStamp(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (normA === ROUTINE_UNOPENED_CYCLE || normB === ROUTINE_UNOPENED_CYCLE) return false;
  const aMs = Date.parse(normA);
  const bMs = Date.parse(normB);
  return (
    Number.isFinite(aMs) && Number.isFinite(bMs) && Math.abs(aMs - bMs) <= CYCLE_STAMP_TOLERANCE_MS
  );
};

export const routineRepoMayTriggerInCycle = (
  rt: RoutineTaskRecord,
  repositoryId: string,
  poolKey: string,
  resetTime: string,
  deps: RoutinePolicyDeps
): boolean => {
  const cycles = rt.lastTriggeredCycles ?? {};
  const stamped = Object.keys(cycles).length > 0 ? cycles[poolKey] : rt.lastTriggeredResetTime;
  if (!stamped || !sameCycleStamp(stamped, resetTime)) {
    return true;
  }
  if (rt.triggerMode === 'on_reset') return false;

  const previous = deps.queue.getLatestTaskForOrigin(
    rt.id,
    poolGroupOfPoolId(poolKey),
    repositoryId
  );
  if (!previous) return false;
  return (ROUTINE_CYCLE_REARM_STATUSES as readonly string[]).includes(previous.status);
};

export const routineMayTriggerAgain = (
  rt: RoutineTaskRecord,
  poolKey: string,
  resetTime: string,
  deps: RoutinePolicyDeps
): boolean => {
  const cycles = rt.lastTriggeredCycles ?? {};
  if (rt.triggerMode === 'on_reset') {
    const stamped = Object.hasOwn(cycles, poolKey)
      ? cycles[poolKey]
      : Object.keys(cycles).length === 0
        ? rt.lastTriggeredResetTime
        : undefined;
    return !sameCycleStamp(stamped, resetTime);
  }
  const stamped = Object.keys(cycles).length > 0 ? cycles[poolKey] : rt.lastTriggeredResetTime;
  if (!stamped || !sameCycleStamp(stamped, resetTime)) {
    return true;
  }

  if (rt.repoStrategy === 'parallel') {
    const repos = routineRepositoryIds(rt);
    if (repos.length > 0) {
      return repos.some((repoId) =>
        routineRepoMayTriggerInCycle(rt, repoId, poolKey, resetTime, deps)
      );
    }
  }

  const previous = cycleRun(rt, poolGroupOfPoolId(poolKey), deps);

  // A stamped cycle whose run can no longer be found stays burned: looping blind burns quota.
  if (!previous) return false;

  return (ROUTINE_CYCLE_REARM_STATUSES as readonly string[]).includes(previous.status);
};

export interface RoutineSpawnSelection {
  /** Repositories this spawn round targets; empty when the routine declares no usable target. */
  repositoryIds: string[];
  /** Value to persist after the spawn: `round_robin` advances it, the other strategies keep it. */
  nextCursor: number;
}

/** The repositories a routine targets, falling back to the legacy single-id column. */
export const routineRepositoryIds = (rt: RoutineTaskRecord): string[] => {
  const ids = (rt.repositoryIds ?? []).map((id) => id.trim()).filter((id) => id !== '');
  if (ids.length > 0) return ids;
  const legacy = (rt.repositoryId ?? '').trim();
  return legacy === '' ? [] : [legacy];
};

export const routineSpawnTargets = (rt: RoutineTaskRecord): RoutineSpawnSelection => {
  const ids = routineRepositoryIds(rt);
  const cursor = Math.max(0, Math.trunc(rt.repoCursor ?? 0));
  if (ids.length === 0) return { repositoryIds: [], nextCursor: cursor };

  switch (rt.repoStrategy) {
    case 'round_robin': {
      const selected = ids[cursor % ids.length]!;
      return { repositoryIds: [selected], nextCursor: cursor + 1 };
    }
    case 'parallel':
      return { repositoryIds: ids, nextCursor: cursor };
    case 'first_only':
    default: {
      return { repositoryIds: [ids[0]!], nextCursor: cursor };
    }
  }
};

export const orderRoutineCandidates = (
  routines: RoutineTaskRecord[],
  deps: RoutinePolicyDeps
): RoutineTaskRecord[] => {
  const lastRunMs = (rt: RoutineTaskRecord): number => {
    if (!rt.lastTaskId) return 0;
    const previous = deps.queue.getTask(rt.lastTaskId);
    const parsed = previous ? Date.parse(previous.createdAt) : 0;
    return Number.isFinite(parsed) ? parsed : 0;
  };

  return [...routines].sort((a, b) => lastRunMs(a) - lastRunMs(b) || a.taskNumber - b.taskNumber);
};

export const computeRoutineEligibility = (
  rt: RoutineTaskRecord,
  snapshots: QuotaSnapshot[] | undefined,
  deps: RoutinePolicyDeps
): RoutineEligibilityStatus => {
  const resolved = deps.config.resolveConfig();

  if (!rt.enabled) {
    return {
      state: 'disabled',
      label: 'Disabled',
      detail: 'This routine is disabled and will not dispatch.',
    };
  }

  if (deps.queue.hasActiveTaskForOrigin(rt.id)) {
    const active = deps.queue.getLatestTaskForOrigin(rt.id);
    return {
      state: 'running',
      label: 'Looping',
      detail: `Task ${active?.id ?? 'run'} is ${active?.status ?? 'in flight'} on this routine.`,
    };
  }

  const pools = snapshots && snapshots.length > 0 ? snapshots : deps.getActivePools();
  if (pools.length === 0) {
    return {
      state: 'no_telemetry',
      label: 'No Telemetry',
      detail: 'No live quota telemetry is available, so dispatch cannot be validated.',
    };
  }

  const { triggerHours, minHeadroom } = routineLimits(rt, resolved);

  const targets: Array<{ model: string; poolGroup: PoolGroup }> = [];
  for (const hop of rt.cascade) {
    const model = deps.resolveDispatchModel(hop.model, resolved.defaultDispatchModel);
    const poolGroup = resolvePoolGroupForModelOrNull(model);
    // An unmapped model must never authorise a dispatch through the fail-open 'gemini' default.
    if (!poolGroup) continue;
    targets.push({ model, poolGroup });
  }
  const poolGroups = Array.from(new Set(targets.map((t) => t.poolGroup)));

  const enabledPoolGroups = new Set(
    poolGroups.filter((poolGroup) => poolDispatchEnabled(resolved, poolGroup))
  );
  if (enabledPoolGroups.size === 0) {
    return {
      state: 'pool_disabled',
      label: 'Pool Disabled',
      detail: `Dispatching is disabled for every pool this routine targets (${poolGroups.join(', ')}).`,
    };
  }

  let sawPool = false;
  let cycleComplete: string | undefined;
  let cycleFailed: string | undefined;
  let waitingWindow: string | undefined;
  let waitingHours: number | undefined;
  let noDeadline: string | undefined;
  let lowHeadroom: string | undefined;

  for (const { model, poolGroup } of targets) {
    if (!enabledPoolGroups.has(poolGroup)) continue;

    const pool = findPoolForGroup(pools, poolGroup);
    if (!pool) continue;
    sawPool = true;

    const poolLabel = pool.displayName || pool.poolId;

    if (rt.triggerMode === 'on_reset') {
      const cycleStamp = routineCycleStamp(pool, 'on_reset')!;
      if (!routineMayTriggerAgain(rt, pool.poolId || pool.poolGroup, cycleStamp, deps)) {
        const previous = cycleRun(rt, poolGroup, deps);
        if (cycleStamp === ROUTINE_UNOPENED_CYCLE) {
          const detail = `Waiting for ${poolLabel} reset window to appear after opening run.`;
          if (previous && (previous.status === 'failed' || previous.status === 'aborted')) {
            cycleFailed ??= detail;
          } else {
            cycleComplete ??= detail;
          }
        } else if (!previous) {
          cycleComplete ??= `Waiting for the next weekly reset on ${poolLabel} (current cycle ends ${cycleStamp}).`;
        } else {
          const detail =
            `Cycle for ${poolLabel} is already burned for the reset at ${cycleStamp} ` +
            `(last run ${previous.status}).`;
          if (previous.status === 'failed' || previous.status === 'aborted') {
            cycleFailed ??= detail;
          } else {
            cycleComplete ??= detail;
          }
        }
        continue;
      }

      const headroom = calculateEffectiveHeadroomPercent(pool);
      if (headroom === null) {
        lowHeadroom ??= `No usable headroom telemetry for ${poolLabel}.`;
        continue;
      }
      if (headroom <= 0 || headroom < minHeadroom) {
        lowHeadroom ??= `${poolLabel} at ${headroom}% headroom, below the ${minHeadroom}% floor.`;
        continue;
      }

      return {
        state: 'ready',
        label: 'Ready',
        detail: pool.resetTime
          ? `Dispatches on ${model} at the next probe (${headroom}% headroom).`
          : `Dispatches on ${model} at the next probe (${headroom}% headroom; cycle unopened).`,
      };
    }

    const hoursUntilReset = poolHoursUntilReset(pool, Date.now());

    if (!pool.resetTime || hoursUntilReset === null || hoursUntilReset <= 0) {
      noDeadline ??= `${poolLabel} has no pending reset deadline; waiting for the next probe cycle.`;
      continue;
    }

    const cycleStamp = routineCycleStamp(pool)!;
    if (!routineMayTriggerAgain(rt, pool.poolId || pool.poolGroup, cycleStamp, deps)) {
      const previous = cycleRun(rt, poolGroup, deps);

      const detail =
        `Cycle for ${poolLabel} is already burned for the reset at ${cycleStamp}` +
        (previous ? ` (last run ${previous.status}).` : '.');
      // A cycle whose run failed or aborted ended in a terminal error, which reads differently.
      if (previous && (previous.status === 'failed' || previous.status === 'aborted')) {
        cycleFailed ??= detail;
      } else {
        cycleComplete ??= detail;
      }
      continue;
    }

    if (hoursUntilReset > triggerHours) {
      if (waitingHours === undefined || hoursUntilReset < waitingHours) {
        waitingHours = hoursUntilReset;
        waitingWindow = `Reset in ${hoursUntilReset.toFixed(1)}h on ${poolLabel}; this routine opens at <=${triggerHours}h.`;
      }
      continue;
    }

    const headroom = calculateEffectiveHeadroomPercent(pool);
    if (headroom === null) {
      lowHeadroom ??= `No usable headroom telemetry for ${poolLabel}.`;
      continue;
    }
    if (headroom < minHeadroom) {
      lowHeadroom ??= `${poolLabel} at ${headroom}% headroom, below the ${minHeadroom}% floor.`;
      continue;
    }

    return {
      state: 'ready',
      label: 'Ready',
      detail: `Dispatches on ${model} at the next probe (reset in ${hoursUntilReset.toFixed(1)}h, ${headroom}% headroom).`,
    };
  }

  if (cycleFailed) return { state: 'cycle_failed', label: 'Cycle Failed', detail: cycleFailed };
  if (cycleComplete) {
    return { state: 'cycle_complete', label: 'Cycle Complete', detail: cycleComplete };
  }
  const waiting = waitingWindow ?? noDeadline;
  if (waiting) {
    return { state: 'waiting_window', label: 'Waiting Window', detail: waiting };
  }
  if (lowHeadroom) return { state: 'low_headroom', label: 'Low Headroom', detail: lowHeadroom };

  return {
    state: 'no_telemetry',
    label: 'No Telemetry',
    detail: sawPool
      ? 'No pending dispatch condition is satisfied yet.'
      : `No quota pool matches ${poolGroups.join(', ')}.`,
  };
};
