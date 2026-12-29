import { createStore } from './store';
import { getQuota, getAlerts } from '../api';
import type {
  DispatchForecast,
  ForecastActiveRun,
  ForecastLiveDetails,
  ForecastNextAction,
  ForecastTierGate,
  ForecastTierStatus,
  ForecastWindow,
  PoolGroup,
  QuotaSnapshot,
  SentryAlertState,
} from '../types';
import { POOL_GROUPS } from '../../../src/shared/models.ts';

const QUOTA_CACHE_KEY = 'agylity.quotaCache.v1';
const FORECAST_CACHE_KEY = 'agylity.forecastCache.v1';
const RUNNERS_CACHE_KEY = 'agylity.runnersCache.v1';
const HISTORY_CACHE_KEY = 'agylity.historyCache.v1';
const HEADROOM_CACHE_KEY = 'agylity.headroomCache.v1';

export const readUiCache = <T>(key: string): T | null => {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
};

export const writeUiCache = <T>(key: string, value: T): void => {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
};

export const clearOverviewUiCache = (): void => {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(QUOTA_CACHE_KEY);
    localStorage.removeItem(FORECAST_CACHE_KEY);
    localStorage.removeItem(RUNNERS_CACHE_KEY);
    localStorage.removeItem(HISTORY_CACHE_KEY);
    localStorage.removeItem(HEADROOM_CACHE_KEY);
  } catch {
    // Ignore storage errors.
  }
};

export { FORECAST_CACHE_KEY, HEADROOM_CACHE_KEY, HISTORY_CACHE_KEY, RUNNERS_CACHE_KEY };

const FORECAST_STATES: readonly DispatchForecast['state'][] = [
  'running',
  'burning',
  'armed',
  'quenched',
  'holding',
];

const FORECAST_TONES: readonly ForecastTierStatus[] = ['ready', 'holding', 'blocked', 'off'];

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const normalizeForecastTone = (value: unknown): ForecastTierStatus =>
  typeof value === 'string' && (FORECAST_TONES as readonly string[]).includes(value)
    ? (value as ForecastTierStatus)
    : 'off';

const normalizePoolGroup = (value: unknown): PoolGroup | null =>
  typeof value === 'string' && (POOL_GROUPS as readonly string[]).includes(value)
    ? (value as PoolGroup)
    : null;

const normalizeForecastGate = (value: unknown): ForecastTierGate => {
  if (!isPlainRecord(value)) {
    return { status: 'off', reason: 'Forecast gate data unavailable.' };
  }
  const summary =
    typeof value.summary === 'string' && value.summary.trim().length > 0
      ? value.summary.trim()
      : undefined;
  return {
    status: normalizeForecastTone(value.status),
    reason:
      typeof value.reason === 'string' && value.reason.trim().length > 0
        ? value.reason
        : 'Forecast gate detail unavailable.',
    ...(summary ? { summary } : {}),
  };
};

const EMPTY_FORECAST_LIVE: ForecastLiveDetails = {
  runnersOnline: 0,
  activeCount: 0,
  pendingBacklogCount: 0,
  readyRoutineCount: 0,
  activeRun: null,
  nextUp: null,
  window: null,
};

const normalizeForecastLive = (value: unknown): ForecastLiveDetails => {
  if (!isPlainRecord(value)) return { ...EMPTY_FORECAST_LIVE };
  const activeRunRaw = isPlainRecord(value.activeRun) ? value.activeRun : null;
  const activeRun: ForecastActiveRun | null =
    activeRunRaw &&
    typeof activeRunRaw.title === 'string' &&
    typeof activeRunRaw.startedAt === 'string' &&
    normalizePoolGroup(activeRunRaw.poolGroup) !== null
      ? {
          id: typeof activeRunRaw.id === 'string' ? activeRunRaw.id : '',
          title: activeRunRaw.title,
          poolGroup: normalizePoolGroup(activeRunRaw.poolGroup)!,
          startedAt: activeRunRaw.startedAt,
          runnerName: typeof activeRunRaw.runnerName === 'string' ? activeRunRaw.runnerName : null,
        }
      : null;

  const nextUpRaw = isPlainRecord(value.nextUp) ? value.nextUp : null;
  const nextUp: ForecastNextAction | null =
    nextUpRaw &&
    (nextUpRaw.kind === 'backlog' || nextUpRaw.kind === 'routine') &&
    typeof nextUpRaw.title === 'string' &&
    typeof nextUpRaw.detail === 'string'
      ? {
          kind: nextUpRaw.kind,
          title: nextUpRaw.title,
          poolGroup: normalizePoolGroup(nextUpRaw.poolGroup),
          detail: nextUpRaw.detail,
        }
      : null;

  const windowRaw = isPlainRecord(value.window) ? value.window : null;
  const window: ForecastWindow | null =
    windowRaw &&
    (windowRaw.kind === 'burn_active' ||
      windowRaw.kind === 'burn_upcoming' ||
      windowRaw.kind === 'quench') &&
    typeof windowRaw.startedAt === 'string' &&
    typeof windowRaw.endsAt === 'string'
      ? {
          kind: windowRaw.kind,
          poolGroup: normalizePoolGroup(windowRaw.poolGroup),
          startedAt: windowRaw.startedAt,
          endsAt: windowRaw.endsAt,
          headroomPercent:
            typeof windowRaw.headroomPercent === 'number' &&
            Number.isFinite(windowRaw.headroomPercent)
              ? windowRaw.headroomPercent
              : null,
        }
      : null;

  return {
    runnersOnline: typeof value.runnersOnline === 'number' ? value.runnersOnline : 0,
    activeCount: typeof value.activeCount === 'number' ? value.activeCount : 0,
    pendingBacklogCount:
      typeof value.pendingBacklogCount === 'number' ? value.pendingBacklogCount : 0,
    readyRoutineCount: typeof value.readyRoutineCount === 'number' ? value.readyRoutineCount : 0,
    activeRun,
    nextUp,
    window,
  };
};

export const normalizeDispatchForecast = (raw: unknown): DispatchForecast | null => {
  if (!isPlainRecord(raw)) return null;
  const gates = isPlainRecord(raw.gates) ? raw.gates : {};
  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings.filter((warning): warning is string => typeof warning === 'string')
    : [];
  const headline =
    typeof raw.headline === 'string' && raw.headline.trim().length > 0
      ? raw.headline
      : 'Swarm forecast unavailable';
  const state =
    typeof raw.state === 'string' && (FORECAST_STATES as readonly string[]).includes(raw.state)
      ? (raw.state as DispatchForecast['state'])
      : 'holding';
  const pool = normalizePoolGroup(raw.pool);
  const live = normalizeForecastLive(raw.live);
  return {
    evaluatedAt: typeof raw.evaluatedAt === 'string' ? raw.evaluatedAt : '',
    headline,
    state,
    tone: normalizeForecastTone(raw.tone),
    pool,
    gates: {
      manual: normalizeForecastGate(gates.manual),
      backlog: normalizeForecastGate(gates.backlog),
      routines: normalizeForecastGate(gates.routines),
    },
    overageAllowed: raw.overageAllowed === true,
    warnings,
    live,
  };
};

export const readForecastCache = (): DispatchForecast | null =>
  normalizeDispatchForecast(readUiCache<unknown>(FORECAST_CACHE_KEY));

interface CachedQuotaPayload {
  quota: QuotaSnapshot[];
  alerts: SentryAlertState | null;
  lastUpdated: number | null;
}

// Quota poll defaults to 60s; a snapshot older than a few intervals is no longer evidence of live state.
const QUOTA_CACHE_MAX_AGE_MS = 5 * 60_000;

const loadInitialQuotaState = (): QuotaState => {
  const cached = readUiCache<CachedQuotaPayload>(QUOTA_CACHE_KEY);
  const cachedAt = typeof cached?.lastUpdated === 'number' ? cached.lastUpdated : null;
  const cacheIsFresh = cachedAt !== null && Date.now() - cachedAt <= QUOTA_CACHE_MAX_AGE_MS;
  if (cached && cacheIsFresh && Array.isArray(cached.quota) && cached.quota.length > 0) {
    return {
      quota: cached.quota,
      alerts: cached.alerts ?? null,
      loading: false,
      lastUpdated: cachedAt,
      error: null,
    };
  }
  return {
    quota: [],
    alerts: null,
    loading: false,
    lastUpdated: null,
    error: null,
  };
};

export interface QuotaState {
  quota: QuotaSnapshot[];
  alerts: SentryAlertState | null;
  loading: boolean;
  lastUpdated: number | null;
  error: string | null;
}

const initialState: QuotaState = loadInitialQuotaState();

export const quotaStore = createStore<QuotaState>(initialState);

export const refreshQuota = async (options?: { force?: boolean }): Promise<void> => {
  quotaStore.setState((prev) => ({ ...prev, loading: true, error: null }));
  try {
    const [quotaRes, alertsRes] = await Promise.all([
      getQuota(options?.force ?? false),
      getAlerts(),
    ]);
    const lastUpdated = Date.now();
    quotaStore.setState({
      quota: quotaRes,
      alerts: alertsRes,
      loading: false,
      lastUpdated,
      error: null,
    });
    writeUiCache<CachedQuotaPayload>(QUOTA_CACHE_KEY, {
      quota: quotaRes,
      alerts: alertsRes,
      lastUpdated,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    quotaStore.setState((prev) => ({
      ...prev,
      loading: false,
      error: message,
    }));
  }
};

export const refreshAlerts = async (): Promise<void> => {
  const alerts = await getAlerts();
  quotaStore.setState((prev) => {
    const next = { ...prev, alerts };
    if (next.quota.length > 0) {
      writeUiCache<CachedQuotaPayload>(QUOTA_CACHE_KEY, {
        quota: next.quota,
        alerts: next.alerts,
        lastUpdated: next.lastUpdated,
      });
    }
    return next;
  });
};

let activePollingId: ReturnType<typeof setInterval> | null = null;

export const startQuotaPolling = (intervalMs = 60000, refreshOnStart = true): (() => void) => {
  if (activePollingId) {
    clearInterval(activePollingId);
    activePollingId = null;
  }
  if (refreshOnStart) void refreshQuota();
  const id = setInterval(refreshQuota, intervalMs);
  activePollingId = id;

  return () => {
    clearInterval(id);
    if (activePollingId === id) {
      activePollingId = null;
    }
  };
};
