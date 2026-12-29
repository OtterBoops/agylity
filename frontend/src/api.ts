import ky, { isHTTPError } from 'ky';
import { DEFAULT_DISPATCH_EFFORT, DEFAULT_DISPATCH_MODEL } from '../../src/shared/models.ts';
import type {
  QuotaSnapshot,
  QuotaHistoryResponse,
  SentryAlertState,
  ConfigData,
  LogEntry,
  ModelCatalogEntry,
  SwarmRunnerRecord,
  RunnersResponse,
  RunnerRegistrationTokenResult,
  SwarmTask,
  BacklogTaskRecord,
  BacklogStatus,
  RoutineTaskRecord,
  RunnerExtensionKind,
  RunnerExtensionRecord,
  PrPolicy,
  AlertEventPage,
  DispatchForecast,
  CascadeHop,
  NotificationDestination,
  ReasoningEffort,
  RoutineAuditAction,
  RoutineAuditApplyResult,
  RoutineAuditResponse,
  TrackedPrRecord,
  TrackedPrState,
} from './types';

export const getAuthToken = (): string | null => {
  try {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const tokenParam = params.get('token');
      if (tokenParam) {
        localStorage.setItem('agylity_auth_token', tokenParam);
        params.delete('token');
        const query = params.toString();
        window.history.replaceState(
          null,
          '',
          `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
        );
        return tokenParam;
      }
    }
    return localStorage.getItem('agylity_auth_token');
  } catch {
    return null;
  }
};

export const setAuthToken = (token: string | null): void => {
  try {
    if (token) {
      localStorage.setItem('agylity_auth_token', token);
    } else {
      localStorage.removeItem('agylity_auth_token');
    }
  } catch {}
};

interface HealthStatus {
  status: string;
  uptime?: number;
  timestamp?: string;
  authRequired?: boolean;
  agyVersion?: string | null;
  buildChannel?: string;
  buildCommit?: string | null;
}

export const checkHealth = async (): Promise<HealthStatus> => {
  try {
    return await ky.get('/api/health', { retry: 0, timeout: 5000 }).json<HealthStatus>();
  } catch {
    return { status: 'error' };
  }
};

export const verifyAuthToken = async (
  testToken: string
): Promise<{ success: boolean; error?: string }> => {
  const clean = testToken.trim();
  if (!clean) {
    return { success: false, error: 'Bearer token cannot be empty' };
  }
  try {
    const res = await ky.get('/api/config', {
      headers: {
        Authorization: `Bearer ${clean}`,
      },
      retry: 0,
      timeout: 5000,
    });
    if (res.ok) {
      setAuthToken(clean);
      return { success: true };
    }
    return { success: false, error: 'Authentication failed' };
  } catch (err: any) {
    if (isHTTPError(err) && err.response) {
      if (err.response.status === 401) {
        return { success: false, error: 'Invalid or missing Bearer token' };
      }
      if (err.response.status === 429) {
        return {
          success: false,
          error: 'Rate limit engaged: Too many failed attempts. Please wait 60s.',
        };
      }
      if (err.response.status === 403) {
        return { success: false, error: 'Forbidden: IP address not in allowlist' };
      }
    }
    return { success: false, error: err?.message || 'Failed to connect to control plane' };
  }
};

const apiOrigin =
  typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
    ? window.location.origin
    : undefined;

export const api = ky.create({
  prefix: '/api',
  ...(apiOrigin ? { baseUrl: apiOrigin } : {}),
  retry: {
    limit: 1,
  },
  hooks: {
    beforeRequest: [
      ({ request }) => {
        const token = getAuthToken();
        if (token) {
          request.headers.set('Authorization', `Bearer ${token}`);
        }
      },
    ],
    beforeError: [
      ({ error }) => {
        if (isHTTPError(error) && error.response) {
          let isCliAuth = false;
          const body = errorBody(error);
          const bodyMessage = body
            ? typeof body.error === 'string'
              ? body.error
              : typeof body.message === 'string'
                ? body.message
                : undefined
            : undefined;
          if (bodyMessage) {
            error.message = bodyMessage;
          } else {
            const status = error.response.status;
            error.message =
              status === 502 || status === 503 || status === 504
                ? `Backend unreachable (${status})`
                : `Request failed (HTTP ${status})`;
          }
          // AUTH_REQUIRED means the upstream agy credential is missing, so this 401 is not a bad UI token.
          if (body?.code === 'AUTH_REQUIRED') {
            isCliAuth = true;
          }
          if (typeof window !== 'undefined' && error.response.status === 401 && !isCliAuth) {
            window.dispatchEvent(new CustomEvent('agylity:unauthorized'));
          }
        } else if (error instanceof Error && /failed to fetch|network/i.test(error.message)) {
          error.message = 'Backend unreachable (network error)';
        }
        return error;
      },
    ],
  },
});

export const getQuota = (force = false): Promise<QuotaSnapshot[]> =>
  api.get(force ? 'quota?refresh=1' : 'quota').json<QuotaSnapshot[]>();

export const getQuotaHistory = (days = 7): Promise<QuotaHistoryResponse> =>
  api.get(`quota/history?days=${encodeURIComponent(String(days))}`).json<QuotaHistoryResponse>();

export const getAlerts = (): Promise<SentryAlertState | null> =>
  api
    .get('alerts')
    .json<SentryAlertState | null>()
    .catch(() => null);

export const dismissEarlyReset = (): Promise<{ success: boolean; dismissed: boolean }> =>
  api.post('alerts/early-reset/dismiss').json<{ success: boolean; dismissed: boolean }>();

export const getConfig = (): Promise<ConfigData> => api.get('config').json<ConfigData>();

// ky parses the error body into HTTPError.data and consumes the response stream before hooks run.
const errorBody = (error: unknown): Record<string, unknown> | null => {
  if (!isHTTPError(error)) return null;
  const data = (error as { data?: unknown }).data;
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : null;
};

interface ConfigWriteEnvelope {
  set?: Record<string, unknown>;
  clear?: string[];
}

export const writeConfigEnvelope = async (
  payload: ConfigWriteEnvelope
): Promise<ConfigData & { success: boolean; cleared?: string[]; warnings?: string[] }> => {
  try {
    return await api
      .post('config', { json: payload })
      .json<ConfigData & { success: boolean; cleared?: string[]; warnings?: string[] }>();
  } catch (err) {
    const body = errorBody(err);
    if (body && typeof body.error === 'string' && body.error) {
      throw new Error(body.error);
    }
    throw err;
  }
};

export const deleteConfigOverride = (
  key: string
): Promise<{ success: boolean; warnings?: string[] }> =>
  api.delete(`config/${encodeURIComponent(key)}`).json<{ success: boolean; warnings?: string[] }>();

export const cancelTask = (id: string): Promise<{ success: boolean }> =>
  api.post(`tasks/${encodeURIComponent(id)}/cancel`).json<{ success: boolean }>();

export const retryTask = (id: string): Promise<{ success: boolean }> =>
  api.post(`tasks/${encodeURIComponent(id)}/retry`).json<{ success: boolean }>();

interface TaskQuery {
  q?: string;
  taskNumber?: number;
  status?: string;
  limit?: number;
  offset?: number;
}

interface TaskPage {
  tasks: SwarmTask[];
  total: number;
  offset: number;
  limit: number;
}

export const getTasks = (
  query: TaskQuery | number = {},
  signal?: AbortSignal
): Promise<TaskPage> => {
  const params: TaskQuery = typeof query === 'number' ? { limit: query } : query;
  const search = new URLSearchParams();
  if (params.q) search.set('q', params.q);
  if (params.taskNumber !== undefined) search.set('taskNumber', String(params.taskNumber));
  if (params.status) search.set('status', params.status);
  if (params.limit !== undefined) search.set('limit', String(params.limit));
  if (params.offset !== undefined) search.set('offset', String(params.offset));
  const suffix = search.toString();
  return api.get(`tasks${suffix ? `?${suffix}` : ''}`, signal ? { signal } : {}).json<TaskPage>();
};

export const deleteTask = (id: string): Promise<{ deleted: boolean; id: string }> =>
  api.delete(`tasks/${encodeURIComponent(id)}`).json<{ deleted: boolean; id: string }>();

export const getTask = async (id: string): Promise<{ task: SwarmTask; fingerprint?: string }> => {
  const body = await api
    .get(`tasks/${encodeURIComponent(id)}`)
    .json<SwarmTask & { fingerprint?: string }>();
  const { fingerprint, ...task } = body;
  return { task: task, fingerprint };
};

export const triggerDispatch = (payload: {
  repositoryId: string;
  repositoryName?: string;
  repositoryPath?: string;
  cloneUrl?: string;
  prompt: string;
  title?: string;
  cascade: CascadeHop[];
  requestedBy?: string;
  scheduleMode?: 'immediate' | 'pre_reset';
  prPolicy?: PrPolicy;
  autoCreatePr?: boolean;
  continueBranch?: string;
  existingPrUrl?: string;
  allowOverage?: boolean;
}): Promise<{
  success: boolean;
  status?: string;
  taskId?: string;
  branchName?: string;
  model?: string;
  error?: string;
  code?: string;
}> => api.post('dispatch', { json: payload }).json();

interface ModelsResponse {
  defaultModel: string;
  defaultEffort: string;
  models: ModelCatalogEntry[];
  unattributedModels?: string[];
}

export const getModels = (): Promise<ModelsResponse> =>
  api
    .get('models')
    .json<ModelsResponse>()
    .catch(() => ({
      defaultModel: DEFAULT_DISPATCH_MODEL,
      defaultEffort: DEFAULT_DISPATCH_EFFORT,
      models: [],
    }));

export interface SummaryMetrics {
  geminiPercent: number | null;
  claudePercent: number | null;
  agyVersion: string | null;
  runnersOnline: number;
  runnersBusy: number;
  runnersTotal: number;
  tasksActive: number;
  tasksQueued: number;
  backlogPending: number;
  backlogPaused: number;
  remainingCredits: number | null;
  coordinatorEnabled: boolean;
  routinesEnabled: boolean;
  autonomyQuenched: boolean;
  autonomyRemainingMs: number;
  geminiResetTime: string | null;
  claudeResetTime: string | null;
  nextResetTime: string | null;
  nextResetHours: number | null;
}

export const getSummary = (): Promise<SummaryMetrics> => api.get('summary').json<SummaryMetrics>();

// A failed poll must reach the caller: an empty list is a real answer, not an error stand-in.
export const getRunners = (): Promise<RunnersResponse> =>
  api.get('runners').json<RunnersResponse>();

export const createRegistrationToken = (payload: {
  nameHint?: string;
  labels?: string[];
  repositories?: string[];
}): Promise<RunnerRegistrationTokenResult> =>
  api.post('runners/registration-token', { json: payload }).json<RunnerRegistrationTokenResult>();

export const setRunnerEnabled = (
  runnerId: string,
  enabled: boolean
): Promise<{ success: boolean; runner: SwarmRunnerRecord }> =>
  api
    .patch(`runners/${encodeURIComponent(runnerId)}`, { json: { enabled } })
    .json<{ success: boolean; runner: SwarmRunnerRecord }>();

export const revokeRunner = (runnerId: string): Promise<{ success: boolean; revoked: boolean }> =>
  api
    .delete(`runners/${encodeURIComponent(runnerId)}`)
    .json<{ success: boolean; revoked: boolean }>();

export interface RunnerExtensionListResponse {
  extensions: RunnerExtensionRecord[];
  hash: string;
}

export const getExtensions = (): Promise<RunnerExtensionListResponse> =>
  api.get('extensions').json<RunnerExtensionListResponse>();

export const createExtension = (input: {
  kind: RunnerExtensionKind;
  name: string;
  description?: string;
  content: string;
  enabled?: boolean;
}): Promise<RunnerExtensionRecord> =>
  api.post('extensions', { json: input }).json<RunnerExtensionRecord>();

export const updateExtension = (
  id: string,
  patch: {
    kind?: RunnerExtensionKind;
    name?: string;
    description?: string;
    content?: string;
    enabled?: boolean;
  }
): Promise<RunnerExtensionRecord> =>
  api.patch(`extensions/${encodeURIComponent(id)}`, { json: patch }).json<RunnerExtensionRecord>();

export const deleteExtension = (id: string): Promise<{ success: boolean; deleted: boolean }> =>
  api.delete(`extensions/${encodeURIComponent(id)}`).json<{ success: boolean; deleted: boolean }>();

export const testDestination = async (payload: {
  destinationId?: string;
  destination?: NotificationDestination;
  preview?:
    'alert' | 'queued' | 'completed' | 'failed' | 'early_reset' | 'runner_health' | 'notice';
}): Promise<{ success: boolean; channel: string; message: string }> => {
  try {
    return await api
      .post('notify/test', { json: payload })
      .json<{ success: boolean; channel: string; message: string }>();
  } catch (err) {
    const body = errorBody(err);
    if (body && typeof body.message === 'string' && body.message) {
      throw new Error(body.message);
    }
    throw err;
  }
};

export const getLogs = (
  since = 0,
  level = 'debug'
): Promise<{ enabled: boolean; latestId?: number; entries: LogEntry[] }> =>
  api
    .get(`logs?since=${since}&level=${level}`)
    .json<{ enabled: boolean; latestId?: number; entries: LogEntry[] }>();

export const getRoutines = (): Promise<RoutineTaskRecord[]> =>
  api.get('routines').json<RoutineTaskRecord[]>();

export const getTrackedPrs = (
  params: { state?: TrackedPrState; repositoryId?: string; originId?: string; limit?: number } = {}
): Promise<TrackedPrRecord[]> => {
  const query = new URLSearchParams();
  if (params.state) query.set('state', params.state);
  if (params.repositoryId) query.set('repositoryId', params.repositoryId);
  if (params.originId) query.set('originId', params.originId);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  const suffix = query.toString();
  return api
    .get(`tracked-prs${suffix ? `?${suffix}` : ''}`)
    .json<{ prs: TrackedPrRecord[] }>()
    .then((res) => res.prs);
};

export interface TrackedPrRefreshResult {
  skipped: boolean;
  reason?: 'coordinator_disabled' | 'no_github_token' | 'no_open_prs';
  pruned: number;
  polled: number;
  healed: number;
  failedRepos: string[];
  prs: TrackedPrRecord[];
}

export const refreshTrackedPrs = (): Promise<TrackedPrRefreshResult> =>
  api.post('tracked-prs/refresh').json<TrackedPrRefreshResult>();

export const createRoutine = (
  input: Partial<Omit<RoutineTaskRecord, 'prPolicy'>> & {
    title: string;
    prompt: string;
    repositoryId: string;
    prPolicy?: RoutineTaskRecord['prPolicy'] | null;
    cascade?: CascadeHop[];
  }
): Promise<RoutineTaskRecord> => api.post('routines', { json: input }).json<RoutineTaskRecord>();

export const updateRoutine = (
  id: string,
  patch: Partial<Omit<RoutineTaskRecord, 'prPolicy'>> & {
    prPolicy?: RoutineTaskRecord['prPolicy'] | null;
  }
): Promise<RoutineTaskRecord> =>
  api.patch(`routines/${encodeURIComponent(id)}`, { json: patch }).json<RoutineTaskRecord>();

export const deleteRoutine = (id: string): Promise<boolean> =>
  api
    .delete(`routines/${encodeURIComponent(id)}`)
    .json<{ success: boolean; deleted: boolean }>()
    .then((r) => r.success);

export const triggerRoutine = async (
  id: string
): Promise<{ success: boolean; taskId?: string; error?: string; code?: string }> => {
  try {
    return await api
      .post(`routines/${encodeURIComponent(id)}/dispatch`)
      .json<{ success: boolean; taskId?: string; error?: string; code?: string }>();
  } catch (err) {
    const body = errorBody(err);
    if (body && typeof body.error === 'string' && body.error) {
      throw new Error(body.error);
    }
    throw err;
  }
};

export const getRoutineAudit = (): Promise<RoutineAuditResponse> =>
  api.get('routines/audit').json<RoutineAuditResponse>();

export const runRoutineAudit = async (payload?: {
  model?: string;
  effort?: ReasoningEffort;
}): Promise<RoutineAuditResponse> => {
  try {
    return await api
      .post('routines/audit', payload ? { json: payload, timeout: false } : { timeout: false })
      .json<RoutineAuditResponse>();
  } catch (err) {
    const body = errorBody(err);
    if (body && typeof body.error === 'string' && body.error) {
      throw new Error(body.error);
    }
    throw err;
  }
};

export const applyRoutineAuditAction = (
  action: RoutineAuditAction
): Promise<RoutineAuditApplyResult> =>
  api.post('routines/audit/apply', { json: { action } }).json<RoutineAuditApplyResult>();

export interface BacklogPage {
  tasks: BacklogTaskRecord[];
  finishedCount: number | null;
  runArmed: boolean;
}

const parseFinishedCount = (header: string | null): number | null => {
  if (header === null) return null;
  const parsed = Number(header);
  return Number.isFinite(parsed) ? parsed : null;
};

export const getBacklogPage = async (
  params: {
    scope?: 'active' | 'finished';
    status?: string;
    limit?: number;
    offset?: number;
    q?: string;
  } = {}
): Promise<BacklogPage> => {
  const query = new URLSearchParams();
  if (params.scope) query.set('scope', params.scope);
  if (params.status) query.set('status', params.status);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  const term = params.q?.trim();
  if (term) query.set('q', term);
  const suffix = query.toString();
  const response = await api.get(`backlog${suffix ? `?${suffix}` : ''}`);
  return {
    tasks: await response.json<BacklogTaskRecord[]>(),
    finishedCount: parseFinishedCount(response.headers.get('X-Finished-Count')),
    runArmed: response.headers.get('X-Backlog-Run-Armed') === '1',
  };
};

export interface BacklogRunResult {
  armed: boolean;
  spawnedCount: number;
}

export const setBacklogRunArmed = (active: boolean): Promise<BacklogRunResult> =>
  api.post('backlog/run', { json: { active } }).json<BacklogRunResult>();

export const getBacklogTasks = (): Promise<BacklogTaskRecord[]> =>
  getBacklogPage().then((page) => page.tasks);

export const getBacklogTask = (id: string): Promise<BacklogTaskRecord> =>
  api.get(`backlog/${encodeURIComponent(id)}`).json<BacklogTaskRecord>();

export const createBacklogTask = (
  input: Partial<BacklogTaskRecord> & {
    title: string;
    prompt: string;
    repositoryId: string;
    cascade: CascadeHop[];
  }
): Promise<BacklogTaskRecord> => api.post('backlog', { json: input }).json<BacklogTaskRecord>();

interface BacklogTaskPatch {
  title?: string;
  prompt?: string;
  repositoryId?: string;
  cascade?: CascadeHop[];
  autoCreatePr?: boolean;
  priorityOrder?: number;
  status?: BacklogStatus;
}

export const updateBacklogTask = (
  id: string,
  patch: BacklogTaskPatch
): Promise<BacklogTaskRecord> =>
  api.patch(`backlog/${encodeURIComponent(id)}`, { json: patch }).json<BacklogTaskRecord>();

export const deleteBacklogTask = (id: string): Promise<boolean> =>
  api
    .delete(`backlog/${encodeURIComponent(id)}`)
    .json<{ success: boolean; deleted: boolean }>()
    .then((r) => r.success);

export const dispatchBacklogTask = (
  id: string
): Promise<{ success: boolean; taskId?: string; error?: string; code?: string }> =>
  api
    .post(`backlog/${encodeURIComponent(id)}/dispatch`)
    .json<{ success: boolean; taskId?: string; error?: string; code?: string }>();

interface GithubSyncFailure {
  repositoryId: string;
  reason: string;
}

interface GithubSyncResult {
  success: boolean;
  importedCount: number;
  canceledCount?: number;
  label: string;
  failedRepos?: string[];
  failures?: GithubSyncFailure[];
}

export interface GithubSyncOptions {
  repositoryId?: string;
  repositoryIds?: string[];
  cascade?: CascadeHop[];
}

export const syncGithubBacklog = (options?: GithubSyncOptions): Promise<GithubSyncResult> => {
  const payload: Record<string, unknown> = {};
  if (options?.repositoryId) payload.repositoryId = options.repositoryId;
  if (options?.repositoryIds && options.repositoryIds.length > 0) {
    payload.repositoryIds = options.repositoryIds;
  }
  if (options?.cascade && options.cascade.length > 0) payload.cascade = options.cascade;
  return api
    .post('backlog/sync-github', Object.keys(payload).length > 0 ? { json: payload } : undefined)
    .json<GithubSyncResult>();
};

export type BacklogIssueImportResult =
  | { imported: true; alreadyExists: false; item: BacklogTaskRecord }
  | { imported: false; alreadyExists: true; error: string; item: BacklogTaskRecord };

export const importBacklogIssue = async (
  repositoryId: string,
  issueNumber: number
): Promise<BacklogIssueImportResult> => {
  try {
    return await api
      .post('backlog/import-issue', { json: { repositoryId, issueNumber }, retry: 0 })
      .json<BacklogIssueImportResult>();
  } catch (err) {
    const body = errorBody(err);
    if (
      isHTTPError(err) &&
      err.response?.status === 409 &&
      body?.alreadyExists === true &&
      body.item &&
      typeof body.item === 'object'
    ) {
      return {
        imported: false,
        alreadyExists: true,
        error:
          typeof body.error === 'string' && body.error
            ? body.error
            : `Issue #${issueNumber} is already in the backlog`,
        item: body.item as BacklogTaskRecord,
      };
    }
    throw err;
  }
};

export const getDispatchForecast = (): Promise<DispatchForecast> =>
  api.get('dispatch/forecast').json<DispatchForecast>();

export interface AutonomyQuenchStatus {
  quenched: boolean;
  remainingMs: number;
  until: string | null;
}

export const setAutonomyQuench = (durationMinutes?: number): Promise<AutonomyQuenchStatus> =>
  api
    .post(
      'coordinator/quench',
      durationMinutes !== undefined ? { json: { durationMinutes } } : undefined
    )
    .json<AutonomyQuenchStatus>();

export const clearAutonomyQuench = (): Promise<AutonomyQuenchStatus> =>
  api.delete('coordinator/quench').json<AutonomyQuenchStatus>();

export const getAlertEvents = (
  params: { limit?: number; before?: string; pool?: string; kind?: string } = {}
) => {
  const query = new URLSearchParams();
  query.set('limit', String(params.limit ?? 50));
  if (params.before) query.set('before', params.before);
  if (params.pool) query.set('pool', params.pool);
  if (params.kind) query.set('kind', params.kind);
  return api.get(`alerts/events?${query.toString()}`).json<AlertEventPage>();
};

export const clearAlertEvents = (): Promise<{ cleared: number }> =>
  api.delete('alerts/events').json<{ cleared: number }>();

export const bulkUpdateBacklog = (
  ids: string[],
  action: 'pause' | 'resume'
): Promise<{ updated: number; items: BacklogTaskRecord[]; skipped: string[] }> =>
  api.patch('backlog/bulk', { json: { ids, action } }).json();
