import type {
  BacklogConcurrency,
  CascadeHop,
  DispatchForecast,
  ForecastLiveDetails,
  ForecastNextAction,
  ForecastTierGate,
  ForecastTierStatus,
  ForecastWindow,
  RoutineEligibilityStatus,
} from '../shared/contracts.js';
import { POOL_GROUP_SHORT_LABELS, type PoolGroup } from '../shared/models.js';
import type { PoolGroupPolicies } from '../config/env.js';
import type { QuotaSnapshot } from '../sentry/models.js';
import {
  calculateEffectiveHeadroomPercent,
  evaluateModelPreferenceChain,
  poolHoursUntilReset,
  resolveAvailableModelId,
  resolveConcreteModelId,
  resolvePoolGroupForModelOrNull,
  type AgyModelCatalogEntry,
} from './models.js';

export interface ForecastRoutineState {
  title?: string;
  cascade?: readonly CascadeHop[];
  enabled: boolean;
  eligibility: RoutineEligibilityStatus;
}

export interface ForecastPendingBacklogItem {
  title?: string;
  repositoryId: string;
  cascade: readonly CascadeHop[];
  blockedBy?: readonly number[];
}

export interface DispatchForecastInput {
  nowMs: number;
  coordinatorEnabled: boolean;
  routinesEnabled: boolean;
  authRequired: boolean;
  authErrorMessage?: string;
  quotas: QuotaSnapshot[];
  defaultModel: string;
  minDispatchHeadroomPercent: number;
  quotaBurnMaxHours: number;
  allowOverage: boolean;
  poolGroupPolicies: PoolGroupPolicies;
  autonomy: { quenched: boolean; remainingMs: number };
  runnersOnline: number;
  activeRuns: Array<{
    id?: string;
    title: string;
    poolGroup: PoolGroup;
    startedAt: string;
    runnerName?: string | null;
  }>;
  catalog: readonly AgyModelCatalogEntry[];
  backlog: {
    pendingItems: readonly ForecastPendingBacklogItem[];
    activeRepositoryIds: readonly string[];
    activeCount: number;
    concurrency: BacklogConcurrency;
    autoDispatch?: boolean;
    minHeadroomPercent: number;
  };
  routines: readonly ForecastRoutineState[];
}

const poolLabel = (poolGroup: PoolGroup | null): string =>
  poolGroup ? POOL_GROUP_SHORT_LABELS[poolGroup] : 'pool';

const resolveForecastDefaultModel = (input: DispatchForecastInput): string =>
  resolveAvailableModelId(resolveConcreteModelId(input.defaultModel), input.catalog);

const formatDuration = (ms: number, includeSeconds: boolean): string => {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return includeSeconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
};

const gate = (status: ForecastTierStatus, reason: string, summary?: string): ForecastTierGate =>
  summary ? { status, reason, summary } : { status, reason };

interface PoolCandidate {
  poolGroup: PoolGroup;
  hoursUntilReset: number;
  headroomPercent: number;
}

const evaluatePool = (pool: QuotaSnapshot, input: DispatchForecastInput): PoolCandidate | null => {
  if (input.poolGroupPolicies[pool.poolGroup]?.dispatchEnabled === false) {
    return null;
  }
  const hoursUntilReset = poolHoursUntilReset(pool, input.nowMs);
  if (hoursUntilReset === null || hoursUntilReset <= 0) return null;
  const headroomPercent = calculateEffectiveHeadroomPercent(pool);
  if (headroomPercent === null || headroomPercent < input.minDispatchHeadroomPercent) {
    return null;
  }
  return {
    poolGroup: pool.poolGroup,
    hoursUntilReset,
    headroomPercent,
  };
};

const resolveCascadePoolGroup = (
  cascade: readonly CascadeHop[] | undefined,
  input: DispatchForecastInput
): PoolGroup | null => {
  const firstModel = cascade?.[0]?.model || input.defaultModel;
  return resolvePoolGroupForModelOrNull(
    resolveAvailableModelId(resolveConcreteModelId(firstModel), input.catalog)
  );
};

const evaluateManualGate = (input: DispatchForecastInput): ForecastTierGate => {
  if (!input.coordinatorEnabled) return gate('off', 'Coordinator disabled', 'Off');
  if (input.authRequired) {
    return gate(
      'blocked',
      input.authErrorMessage || 'Quota probe requires re-authentication',
      'Auth'
    );
  }
  const poolGroup = resolvePoolGroupForModelOrNull(resolveForecastDefaultModel(input));
  if (!poolGroup)
    return gate('blocked', `Unknown default model ${input.defaultModel}`, 'Bad model');
  const label = poolLabel(poolGroup);
  if (input.poolGroupPolicies[poolGroup]?.dispatchEnabled === false) {
    return gate('blocked', `${label} dispatch disabled by pool policy`, 'Policy off');
  }
  const pool = input.quotas.find((entry) => entry.poolGroup === poolGroup);
  if (!pool) return gate('blocked', `${label} telemetry unavailable`, 'No probe');
  const headroom = calculateEffectiveHeadroomPercent(pool);
  if (headroom === null) {
    return gate('blocked', `${label} telemetry unavailable`, 'No probe');
  }
  if (headroom < input.minDispatchHeadroomPercent) {
    return gate(
      'blocked',
      `${label} at ${headroom}% headroom, below the ${input.minDispatchHeadroomPercent}% floor`,
      `<${input.minDispatchHeadroomPercent}% floor`
    );
  }
  if (input.runnersOnline === 0) {
    return gate('holding', '0 runners online (task would queue)', '0 runners');
  }
  return gate(
    'ready',
    `${label} at ${headroom}% headroom, floor ${input.minDispatchHeadroomPercent}%`,
    'Ready'
  );
};

const evaluateBacklogGate = (input: DispatchForecastInput): ForecastTierGate => {
  const pendingCount = input.backlog.pendingItems.length;
  if (!input.coordinatorEnabled) return gate('off', 'Coordinator disabled', 'Off');
  if (input.authRequired) {
    return gate(
      'blocked',
      input.authErrorMessage || 'Quota probe requires re-authentication',
      'Auth'
    );
  }
  if (input.autonomy.quenched) {
    return gate(
      'holding',
      `Autonomy quenched · ${formatDuration(input.autonomy.remainingMs, false)} left`,
      'Quenched'
    );
  }
  if (pendingCount === 0) {
    return gate('off', 'No pending backlog items', 'Empty');
  }
  if (input.backlog.autoDispatch === false) {
    return gate(
      'off',
      'Auto-dispatch backlog is off; click Run Backlog to process pending items',
      `${pendingCount} staged`
    );
  }
  const unblockedItems = input.backlog.pendingItems.filter(
    (item) => (item.blockedBy?.length ?? 0) === 0
  );
  if (unblockedItems.length === 0) {
    return gate(
      'blocked',
      'All pending backlog items are blocked by open upstream issues',
      `${pendingCount} blocked`
    );
  }
  if (input.quotas.length === 0) return gate('blocked', 'No live quota telemetry', 'No probe');
  const limit = input.backlog.concurrency === 'single' ? 1 : Math.max(1, input.runnersOnline);
  if (input.backlog.activeCount >= limit) {
    return gate(
      'holding',
      `Backlog concurrency limit reached (${input.backlog.activeCount}/${limit}, ${input.backlog.concurrency})`,
      `${pendingCount} (${input.backlog.activeCount}/${limit} cap)`
    );
  }
  if (input.runnersOnline === 0) {
    return gate('holding', '0 runners online', `${pendingCount} held`);
  }

  let pendingItems = unblockedItems;
  if (input.backlog.concurrency === 'per_repo') {
    const activeRepos = new Set(input.backlog.activeRepositoryIds.map((id) => id.toLowerCase()));
    pendingItems = pendingItems.filter((item) => !activeRepos.has(item.repositoryId.toLowerCase()));
    if (pendingItems.length === 0) {
      return gate(
        'holding',
        'All pending backlog repositories already have an active run',
        `${pendingCount} repo busy`
      );
    }
  }

  let lastReason = 'No pending backlog item is dispatchable';
  for (const item of pendingItems) {
    const choice = evaluateModelPreferenceChain({
      cascade: [...item.cascade],
      defaultModel: input.defaultModel,
      pools: input.quotas,
      minHeadroomPercent: input.backlog.minHeadroomPercent,
      isPoolDispatchEnabled: (poolGroup) =>
        input.poolGroupPolicies[poolGroup]?.dispatchEnabled !== false,
      nowMs: input.nowMs,
      catalog: input.catalog,
    });
    if (choice.allowed && choice.selectedModel) {
      return gate(
        'ready',
        `Backlog item dispatchable on ${poolLabel(choice.poolGroup!)}`,
        `${pendingCount} queued`
      );
    }
    lastReason = choice.reason ?? lastReason;
  }
  return gate('blocked', lastReason, `${pendingCount} blocked`);
};

const parseRoutineOpensInMs = (detail: string): number | null => {
  const resetMatch = /Reset in ([\d.]+)h/i.exec(detail);
  if (!resetMatch) return null;
  const resetHours = Number(resetMatch[1]);
  if (!Number.isFinite(resetHours)) return null;
  const openAtMatch = /opens at <=([\d.]+)h/i.exec(detail);
  const openAtHours = openAtMatch ? Number(openAtMatch[1]) : 0;
  const waitHours = Math.max(0, resetHours - (Number.isFinite(openAtHours) ? openAtHours : 0));
  return waitHours * 3_600_000;
};

const parseRoutineWindowThreshold = (detail: string): string | null => {
  const match = /opens at <=([\d.]+h)/i.exec(detail);
  return match ? `${match[1]} before reset` : null;
};

const earliestWaitingRoutine = (
  input: DispatchForecastInput
): { routine: ForecastRoutineState; waitMs: number | null; poolGroup: PoolGroup | null } | null => {
  if (!input.routinesEnabled) return null;
  const waiting = input.routines.filter(
    (routine) => routine.enabled && routine.eligibility.state === 'waiting_window'
  );
  if (waiting.length === 0) return null;
  const ranked = waiting
    .map((routine) => ({
      routine,
      waitMs: parseRoutineOpensInMs(routine.eligibility.detail),
      poolGroup: resolveCascadePoolGroup(routine.cascade, input),
    }))
    .sort(
      (a, b) => (a.waitMs ?? Number.POSITIVE_INFINITY) - (b.waitMs ?? Number.POSITIVE_INFINITY)
    );
  return ranked[0] ?? null;
};

const evaluateRoutinesGate = (input: DispatchForecastInput): ForecastTierGate => {
  if (!input.coordinatorEnabled) return gate('off', 'Coordinator disabled', 'Off');
  if (!input.routinesEnabled) return gate('off', 'Routines disabled', 'Off');
  if (input.authRequired) {
    return gate(
      'blocked',
      input.authErrorMessage || 'Quota probe requires re-authentication',
      'Auth'
    );
  }
  if (input.autonomy.quenched) {
    return gate(
      'holding',
      `Autonomy quenched · ${formatDuration(input.autonomy.remainingMs, false)} left`,
      'Quenched'
    );
  }
  const enabled = input.routines.filter((routine) => routine.enabled);
  if (enabled.length === 0) return gate('off', 'No enabled routines', 'None');
  const readyRoutines = enabled.filter((routine) => routine.eligibility.state === 'ready');
  if (readyRoutines.length > 0) {
    if (input.runnersOnline === 0) return gate('holding', '0 runners online', '0 runners');
    return gate('ready', readyRoutines[0]!.eligibility.detail, `${readyRoutines.length} ready`);
  }
  const holdingStates = new Set(['waiting_window', 'cycle_complete', 'running']);
  const held = enabled.find((routine) => holdingStates.has(routine.eligibility.state));
  if (held) {
    if (input.runnersOnline === 0) return gate('holding', '0 runners online', '0 runners');
    if (held.eligibility.state === 'running') {
      return gate('holding', held.eligibility.detail, 'Running');
    }
    if (held.eligibility.state === 'cycle_complete') {
      return gate('holding', held.eligibility.detail, 'Cycle done');
    }
    const waitingCount = enabled.filter(
      (routine) => routine.eligibility.state === 'waiting_window'
    ).length;
    return gate(
      'holding',
      held.eligibility.detail,
      waitingCount > 0 ? `${waitingCount} armed` : 'Waiting'
    );
  }
  return gate('blocked', enabled[0]!.eligibility.detail, 'Blocked');
};

const buildNextUp = (
  input: DispatchForecastInput,
  burning: PoolCandidate | undefined,
  upcoming: PoolCandidate | undefined
): ForecastNextAction | null => {
  if (!input.coordinatorEnabled) return null;

  const enabledRoutines = input.routinesEnabled
    ? input.routines.filter((routine) => routine.enabled)
    : [];
  const readyRoutine = enabledRoutines.find((routine) => routine.eligibility.state === 'ready');
  if (readyRoutine) {
    const detail = input.authRequired
      ? 'blocked by auth'
      : input.autonomy.quenched
        ? 'after quench'
        : input.runnersOnline === 0
          ? '0 runners online'
          : input.activeRuns.length > 0
            ? 'waits for runner slot'
            : 'dispatching next tick';
    return {
      kind: 'routine',
      title: readyRoutine.title || 'Scheduled routine',
      poolGroup: resolveCascadePoolGroup(readyRoutine.cascade, input) ?? burning?.poolGroup ?? null,
      detail,
    };
  }

  const activeRepos = new Set(input.backlog.activeRepositoryIds.map((id) => id.toLowerCase()));
  const firstUnblocked = input.backlog.pendingItems.find(
    (item) => (item.blockedBy?.length ?? 0) === 0
  );
  const firstEligible =
    input.backlog.concurrency === 'per_repo'
      ? input.backlog.pendingItems.find(
          (item) =>
            (item.blockedBy?.length ?? 0) === 0 && !activeRepos.has(item.repositoryId.toLowerCase())
        )
      : firstUnblocked;
  const firstPending = firstEligible ?? firstUnblocked ?? input.backlog.pendingItems[0];
  if (firstPending) {
    const blockedBy = firstPending.blockedBy ?? [];
    const limit = input.backlog.concurrency === 'single' ? 1 : Math.max(1, input.runnersOnline);
    const detail = input.authRequired
      ? 'blocked by auth'
      : input.autonomy.quenched
        ? 'after quench'
        : blockedBy.length > 0
          ? `blocked by ${blockedBy.map((n) => `#${n}`).join(', ')}`
          : input.runnersOnline === 0
            ? '0 runners online'
            : input.backlog.activeCount >= limit
              ? `${input.backlog.activeCount}/${limit} cap`
              : input.backlog.concurrency === 'per_repo' &&
                  activeRepos.has(firstPending.repositoryId.toLowerCase())
                ? 'repo already active'
                : input.activeRuns.length > 0
                  ? 'waits for runner slot'
                  : 'dispatching next tick';
    return {
      kind: 'backlog',
      title: firstPending.title || 'Pending backlog task',
      poolGroup: resolveCascadePoolGroup(firstPending.cascade, input),
      detail,
    };
  }

  const earliest = earliestWaitingRoutine(input);
  if (earliest) {
    const threshold = parseRoutineWindowThreshold(earliest.routine.eligibility.detail);
    return {
      kind: 'routine',
      title: earliest.routine.title || 'Scheduled routine',
      poolGroup: earliest.poolGroup ?? upcoming?.poolGroup ?? null,
      detail: threshold ?? 'at burn window',
    };
  }

  return null;
};

const buildWindow = (
  input: DispatchForecastInput,
  burning: PoolCandidate | undefined,
  upcoming: PoolCandidate | undefined
): ForecastWindow | null => {
  if (!input.coordinatorEnabled) return null;
  if (input.autonomy.quenched && input.autonomy.remainingMs > 0) {
    return {
      kind: 'quench',
      poolGroup: null,
      startedAt: new Date(input.nowMs).toISOString(),
      endsAt: new Date(input.nowMs + input.autonomy.remainingMs).toISOString(),
      headroomPercent: null,
    };
  }
  if (burning) {
    const endsAtMs = input.nowMs + burning.hoursUntilReset * 3_600_000;
    const startedAtMs = endsAtMs - input.quotaBurnMaxHours * 3_600_000;
    return {
      kind: 'burn_active',
      poolGroup: burning.poolGroup,
      startedAt: new Date(startedAtMs).toISOString(),
      endsAt: new Date(endsAtMs).toISOString(),
      headroomPercent: burning.headroomPercent,
    };
  }
  const earliestRoutine =
    input.backlog.pendingItems.length === 0 ? earliestWaitingRoutine(input) : null;
  if (earliestRoutine && earliestRoutine.waitMs !== null) {
    return {
      kind: 'burn_upcoming',
      poolGroup: earliestRoutine.poolGroup ?? upcoming?.poolGroup ?? null,
      startedAt: new Date(input.nowMs).toISOString(),
      endsAt: new Date(input.nowMs + earliestRoutine.waitMs).toISOString(),
      headroomPercent: upcoming?.headroomPercent ?? null,
    };
  }
  if (upcoming) {
    const burnOpensAtMs =
      input.nowMs + (upcoming.hoursUntilReset - input.quotaBurnMaxHours) * 3_600_000;
    return {
      kind: 'burn_upcoming',
      poolGroup: upcoming.poolGroup,
      startedAt: new Date(input.nowMs).toISOString(),
      endsAt: new Date(burnOpensAtMs).toISOString(),
      headroomPercent: upcoming.headroomPercent,
    };
  }
  return null;
};

const buildLiveDetails = (
  input: DispatchForecastInput,
  burning: PoolCandidate | undefined,
  upcoming: PoolCandidate | undefined
): ForecastLiveDetails => {
  const firstRun = input.activeRuns[0];
  const readyRoutineCount = input.routinesEnabled
    ? input.routines.filter((routine) => routine.enabled && routine.eligibility.state === 'ready')
        .length
    : 0;
  return {
    runnersOnline: input.runnersOnline,
    activeCount: input.activeRuns.length,
    pendingBacklogCount: input.backlog.pendingItems.length,
    readyRoutineCount,
    activeRun: firstRun
      ? {
          id: firstRun.id ?? '',
          title: firstRun.title,
          poolGroup: firstRun.poolGroup,
          startedAt: firstRun.startedAt,
          runnerName: firstRun.runnerName ?? null,
        }
      : null,
    nextUp: buildNextUp(input, burning, upcoming),
    window: buildWindow(input, burning, upcoming),
  };
};

const poolWarnings = (input: DispatchForecastInput): string[] => {
  const warnings: string[] = [];
  if (input.authRequired) {
    warnings.push(input.authErrorMessage || 'Quota probe requires re-authentication');
  }
  if (input.quotas.length === 0) {
    warnings.push('No live quota telemetry');
  }
  for (const group of ['gemini', 'claude'] as const) {
    const pools = input.quotas.filter((pool) => pool.poolGroup === group);
    if (pools.length === 0) continue;
    const label = poolLabel(group);
    if (input.poolGroupPolicies[group]?.dispatchEnabled === false) {
      warnings.push(`${label} dispatch disabled by pool policy`);
      continue;
    }
    const best = pools
      .map((pool) => calculateEffectiveHeadroomPercent(pool))
      .filter((value): value is number => value !== null)
      .sort((a, b) => b - a)[0];
    if (best === undefined) {
      warnings.push(`${label} telemetry unavailable`);
    } else if (best < input.minDispatchHeadroomPercent) {
      warnings.push(`${label} headroom ${best}% below ${input.minDispatchHeadroomPercent}% floor`);
    }
  }
  if (input.runnersOnline === 0) warnings.push('0 runners online');
  if (input.autonomy.quenched) {
    warnings.push(`Autonomy quenched for ${formatDuration(input.autonomy.remainingMs, false)}`);
  }
  return warnings;
};

const autonomyHeadline = (input: DispatchForecastInput): DispatchForecast | null => {
  if (!input.coordinatorEnabled) {
    return {
      evaluatedAt: new Date(input.nowMs).toISOString(),
      headline: 'Holding · Coordinator disabled',
      state: 'holding',
      tone: 'off',
      pool: null,
      gates: {
        manual: evaluateManualGate(input),
        backlog: evaluateBacklogGate(input),
        routines: evaluateRoutinesGate(input),
      },
      overageAllowed: input.allowOverage,
      warnings: poolWarnings(input),
      live: buildLiveDetails(input, undefined, undefined),
    };
  }
  return null;
};

const findPoolWindows = (
  input: DispatchForecastInput
): { burning: PoolCandidate | undefined; upcoming: PoolCandidate | undefined } => {
  const candidates = input.quotas
    .map((pool) => evaluatePool(pool, input))
    .filter((entry): entry is PoolCandidate => entry !== null);
  const burning = candidates
    .filter((entry) => entry.hoursUntilReset <= input.quotaBurnMaxHours)
    .sort((a, b) => a.hoursUntilReset - b.hoursUntilReset)[0];
  const upcoming = candidates
    .filter((entry) => entry.hoursUntilReset > input.quotaBurnMaxHours)
    .sort((a, b) => a.hoursUntilReset - b.hoursUntilReset)[0];
  return { burning, upcoming };
};

const buildHeadline = (
  input: DispatchForecastInput,
  burning: PoolCandidate | undefined,
  upcoming: PoolCandidate | undefined
): {
  headline: string;
  state: DispatchForecast['state'];
  tone: DispatchForecast['tone'];
  pool: PoolGroup | null;
} => {
  const activeRun = input.activeRuns[0];
  if (activeRun) {
    const startedMs = Date.parse(activeRun.startedAt);
    const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, input.nowMs - startedMs) : 0;
    return {
      headline: `Running: "${activeRun.title}" on ${poolLabel(activeRun.poolGroup)} (${formatDuration(elapsedMs, true)})`,
      state: 'running',
      tone: 'ready',
      pool: activeRun.poolGroup,
    };
  }
  if (input.authRequired) {
    return {
      headline: `Holding · ${input.authErrorMessage || 'Auth required'}`,
      state: 'holding',
      tone: 'blocked',
      pool: null,
    };
  }
  if (input.autonomy.quenched) {
    return {
      headline: `Autonomy quenched · ${formatDuration(input.autonomy.remainingMs, false)} left`,
      state: 'quenched',
      tone: 'holding',
      pool: null,
    };
  }
  if (input.runnersOnline === 0) {
    return {
      headline: 'Holding · 0 runners online',
      state: 'holding',
      tone: 'holding',
      pool: null,
    };
  }
  const enabledRoutineCount = input.routines.filter((routine) => routine.enabled).length;
  if (
    (!input.routinesEnabled || enabledRoutineCount === 0) &&
    input.backlog.pendingItems.length === 0
  ) {
    return {
      headline: 'Holding · No armed autonomous work',
      state: 'holding',
      tone: 'holding',
      pool: null,
    };
  }

  if (burning) {
    return {
      headline: `Burn window active · ${poolLabel(burning.poolGroup)} (${formatDuration(
        burning.hoursUntilReset * 3_600_000,
        false
      )} left)`,
      state: 'burning',
      tone: 'ready',
      pool: burning.poolGroup,
    };
  }
  const readyRoutine = input.routinesEnabled
    ? input.routines.find((routine) => routine.enabled && routine.eligibility.state === 'ready')
    : undefined;
  if (readyRoutine) {
    return {
      headline: `Routine ready · ${readyRoutine.eligibility.detail}`,
      state: 'armed',
      tone: 'ready',
      pool: null,
    };
  }
  if (upcoming) {
    const waitMs = (upcoming.hoursUntilReset - input.quotaBurnMaxHours) * 3_600_000;
    return {
      headline: `Swarm ready · ${poolLabel(upcoming.poolGroup)} burn in ${formatDuration(waitMs, false)}`,
      state: 'armed',
      tone: 'ready',
      pool: upcoming.poolGroup,
    };
  }
  if (input.quotas.length === 0) {
    return {
      headline: 'Holding · No live quota telemetry',
      state: 'holding',
      tone: 'blocked',
      pool: null,
    };
  }
  const defaultGroup = resolvePoolGroupForModelOrNull(resolveForecastDefaultModel(input));
  const defaultPool = input.quotas.find((pool) => pool.poolGroup === defaultGroup);
  if (defaultPool && input.poolGroupPolicies[defaultPool.poolGroup]?.dispatchEnabled === false) {
    return {
      headline: `Holding · ${poolLabel(defaultPool.poolGroup)} dispatch disabled by pool policy`,
      state: 'holding',
      tone: 'blocked',
      pool: defaultPool.poolGroup,
    };
  }
  const underFloor = input.quotas
    .map((pool) => ({ pool, headroom: calculateEffectiveHeadroomPercent(pool) }))
    .find((entry) => entry.headroom === null || entry.headroom < input.minDispatchHeadroomPercent);
  if (underFloor) {
    const label = poolLabel(underFloor.pool.poolGroup);
    return {
      headline: `Holding · ${label} below ${input.minDispatchHeadroomPercent}% dispatch floor`,
      state: 'holding',
      tone: 'blocked',
      pool: underFloor.pool.poolGroup,
    };
  }
  return {
    headline: 'Holding · No dispatchable pool',
    state: 'holding',
    tone: 'holding',
    pool: null,
  };
};

export const computeDispatchForecast = (input: DispatchForecastInput): DispatchForecast => {
  const stopped = autonomyHeadline(input);
  if (stopped) return stopped;
  const { burning, upcoming } = findPoolWindows(input);
  const headline = buildHeadline(input, burning, upcoming);
  return {
    evaluatedAt: new Date(input.nowMs).toISOString(),
    headline: headline.headline,
    state: headline.state,
    tone: headline.tone,
    pool: headline.pool,
    gates: {
      manual: evaluateManualGate(input),
      backlog: evaluateBacklogGate(input),
      routines: evaluateRoutinesGate(input),
    },
    overageAllowed: input.allowOverage,
    warnings: poolWarnings(input),
    live: buildLiveDetails(input, burning, upcoming),
  };
};
