import type {
  BacklogConcurrency,
  CascadeHop,
  DispatchForecast,
  ForecastTierGate,
  ForecastTierStatus,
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
  enabled: boolean;
  eligibility: RoutineEligibilityStatus;
}

export interface ForecastPendingBacklogItem {
  repositoryId: string;
  cascade: readonly CascadeHop[];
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
  activeRuns: Array<{ title: string; poolGroup: PoolGroup; startedAt: string }>;
  catalog: readonly AgyModelCatalogEntry[];
  backlog: {
    pendingItems: readonly ForecastPendingBacklogItem[];
    activeRepositoryIds: readonly string[];
    activeCount: number;
    concurrency: BacklogConcurrency;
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

const gate = (status: ForecastTierStatus, reason: string): ForecastTierGate => ({
  status,
  reason,
});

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
    headroomPercent: headroomPercent ?? 100,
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

const evaluateManualGate = (input: DispatchForecastInput): ForecastTierGate => {
  if (!input.coordinatorEnabled) return gate('off', 'Coordinator disabled');
  if (input.authRequired) {
    return gate('blocked', input.authErrorMessage || 'Quota probe requires re-authentication');
  }
  const poolGroup = resolvePoolGroupForModelOrNull(resolveForecastDefaultModel(input));
  if (!poolGroup) return gate('blocked', `Unknown default model ${input.defaultModel}`);
  const label = poolLabel(poolGroup);
  if (input.poolGroupPolicies[poolGroup]?.dispatchEnabled === false) {
    return gate('blocked', `${label} dispatch disabled by pool policy`);
  }
  const pool = input.quotas.find((entry) => entry.poolGroup === poolGroup);
  if (!pool) return gate('blocked', `${label} telemetry unavailable`);
  const headroom = calculateEffectiveHeadroomPercent(pool);
  if (headroom === null) {
    return gate('blocked', `${label} telemetry unavailable`);
  }
  if (headroom < input.minDispatchHeadroomPercent) {
    return gate(
      'blocked',
      `${label} at ${headroom}% headroom, below the ${input.minDispatchHeadroomPercent}% floor`
    );
  }
  if (input.runnersOnline === 0) {
    return gate('holding', '0 runners online (task would queue)');
  }
  return gate(
    'ready',
    `${label} at ${headroom ?? 100}% headroom, floor ${input.minDispatchHeadroomPercent}%`
  );
};

const evaluateBacklogGate = (input: DispatchForecastInput): ForecastTierGate => {
  if (!input.coordinatorEnabled) return gate('off', 'Coordinator disabled');
  if (input.authRequired) {
    return gate('blocked', input.authErrorMessage || 'Quota probe requires re-authentication');
  }
  if (input.autonomy.quenched) {
    return gate(
      'holding',
      `Autonomy quenched · ${formatDuration(input.autonomy.remainingMs, false)} left`
    );
  }
  if (input.backlog.pendingItems.length === 0) {
    return gate('off', 'No pending backlog items');
  }
  if (input.quotas.length === 0) return gate('blocked', 'No live quota telemetry');
  const limit = input.backlog.concurrency === 'single' ? 1 : Math.max(1, input.runnersOnline);
  if (input.backlog.activeCount >= limit) {
    return gate(
      'holding',
      `Backlog concurrency limit reached (${input.backlog.activeCount}/${limit}, ${input.backlog.concurrency})`
    );
  }
  if (input.runnersOnline === 0) return gate('holding', '0 runners online');

  let pendingItems = input.backlog.pendingItems;
  if (input.backlog.concurrency === 'per_repo') {
    const activeRepos = new Set(input.backlog.activeRepositoryIds.map((id) => id.toLowerCase()));
    pendingItems = pendingItems.filter((item) => !activeRepos.has(item.repositoryId.toLowerCase()));
    if (pendingItems.length === 0) {
      return gate('holding', 'All pending backlog repositories already have an active run');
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
      return gate('ready', `Backlog item dispatchable on ${poolLabel(choice.poolGroup ?? null)}`);
    }
    lastReason = choice.reason ?? lastReason;
  }
  return gate('blocked', lastReason);
};

const evaluateRoutinesGate = (input: DispatchForecastInput): ForecastTierGate => {
  if (!input.coordinatorEnabled) return gate('off', 'Coordinator disabled');
  if (!input.routinesEnabled) return gate('off', 'Routines disabled');
  if (input.authRequired) {
    return gate('blocked', input.authErrorMessage || 'Quota probe requires re-authentication');
  }
  if (input.autonomy.quenched) {
    return gate(
      'holding',
      `Autonomy quenched · ${formatDuration(input.autonomy.remainingMs, false)} left`
    );
  }
  const enabled = input.routines.filter((routine) => routine.enabled);
  if (enabled.length === 0) return gate('off', 'No enabled routines');
  const ready = enabled.find((routine) => routine.eligibility.state === 'ready');
  if (ready) {
    if (input.runnersOnline === 0) return gate('holding', '0 runners online');
    return gate('ready', ready.eligibility.detail);
  }
  const holdingStates = new Set(['waiting_window', 'cycle_complete', 'running']);
  const held = enabled.find((routine) => holdingStates.has(routine.eligibility.state));
  if (held) {
    if (input.runnersOnline === 0) return gate('holding', '0 runners online');
    return gate('holding', held.eligibility.detail);
  }
  return gate('blocked', enabled[0]?.eligibility.detail ?? 'No routine is dispatchable');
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
    };
  }
  return null;
};

const buildHeadline = (
  input: DispatchForecastInput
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

  const candidates = input.quotas
    .map((pool) => evaluatePool(pool, input))
    .filter((entry): entry is PoolCandidate => entry !== null);
  const burning = candidates
    .filter((entry) => entry.hoursUntilReset <= input.quotaBurnMaxHours)
    .sort((a, b) => a.hoursUntilReset - b.hoursUntilReset)[0];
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
  const upcoming = candidates
    .filter((entry) => entry.hoursUntilReset > input.quotaBurnMaxHours)
    .sort((a, b) => a.hoursUntilReset - b.hoursUntilReset)[0];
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
  const headline = buildHeadline(input);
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
  };
};
