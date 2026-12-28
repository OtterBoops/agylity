import os from 'node:os';
import ky from 'ky';
import type { Logger } from '../logs/logger.js';
import type { RunnerSystemInfo, SwarmRunnerRecord, SwarmTask } from '../coordinator/queue.js';
import { MAX_REQUEST_BODY_BYTES, type RunnerExtensionsBundle } from '../shared/contracts.js';
import { headWindow, tailWindow } from '../shared/text.js';

// 8 KB headroom under MAX_REQUEST_BODY_BYTES for the JSON envelope so an output tail never trips 413.
export const STATUS_BODY_MAX_BYTES = MAX_REQUEST_BODY_BYTES - 8 * 1024;

const jsonStringBytes = (value: string): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

const clipReportText = (text: string, budgetBytes: number): string => {
  if (budgetBytes <= 0) return '';
  if (jsonStringBytes(text) <= budgetBytes) return text;

  const marker = '\n\n[... middle of the output truncated by the runner ...]\n\n';
  const markerBytes = jsonStringBytes(marker) - 2;
  let keep = Math.floor((budgetBytes - markerBytes - 2) / 2);
  // Slice lengths are UTF-16 units and JSON escaping can expand control chars up to 6x,
  // so the JSON-encoded length is re-measured and halved until it holds.
  for (let attempt = 0; keep > 0 && attempt < 20; attempt++) {
    const head = headWindow(text, keep).replace(/\s+$/, '');
    const tail = tailWindow(text, keep).replace(/^\s+/, '');
    const candidate = `${head}${marker}${tail}`;
    if (jsonStringBytes(candidate) <= budgetBytes) return candidate;
    keep = Math.floor(keep / 2);
  }
  return '';
};

export const fitStatusPayload = (
  payload: Record<string, unknown>,
  maxBytes: number = STATUS_BODY_MAX_BYTES
): Record<string, unknown> => {
  const bytesOf = (value: Record<string, unknown>): number =>
    Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (bytesOf(payload) <= maxBytes) return payload;

  const fitted: Record<string, unknown> = { ...payload };
  for (const key of ['output', 'error', 'message', 'title', 'branchName', 'outputTail']) {
    if (bytesOf(fitted) <= maxBytes) break;
    if (typeof fitted[key] !== 'string' || fitted[key] === '') continue;
    fitted[key] = '';
    // `fitted[key] = ''` already accounts for the key, colon, and surrounding quotes (2 bytes).
    const budget = maxBytes - bytesOf(fitted) + 2;
    fitted[key] = budget > 2 ? clipReportText(String(payload[key]), budget) : '';
    if (!fitted[key] || bytesOf(fitted) > maxBytes) delete fitted[key];
  }

  // A report that still does not fit loses its oldest deliverables rather than the whole outcome.
  if (bytesOf(fitted) > maxBytes && Array.isArray(fitted.issueUrls)) {
    const urls = [...fitted.issueUrls];
    fitted.issueUrls = urls;
    while (urls.length > 0 && bytesOf(fitted) > maxBytes) {
      urls.pop();
    }
    if (urls.length === 0) delete fitted.issueUrls;
  }
  return fitted;
};

export interface PollResponse {
  task: SwarmTask | null;
  credentialsAvailable?: boolean;
  leaseBlocked?: 'missing_github_token';
  githubToken?: string;
  gitIdentity?: { name?: string; email?: string };
  githubFooterEnabled?: boolean;
  extensionsHash?: string;
}

export interface RunnerRegistrationRequest {
  registrationToken: string;
  runnerId?: string;
  runnerName?: string;
  labels?: string[];
  repositories?: string[];
  systemInfo: RunnerSystemInfo;
}

interface RunnerRegistrationResponse {
  runner: SwarmRunnerRecord;
  runnerToken: string;
}

export interface TaskPollRequest {
  runnerId: string;
  runnerName: string;
  labels: string[];
  repositories?: string[];
  systemInfo: RunnerSystemInfo;
  timeoutMs: number;
}

export const collectRunnerSystemInfo = (agyVersion?: string | null): RunnerSystemInfo => ({
  hostname: os.hostname(),
  platform: process.platform,
  arch: process.arch,
  agyVersion: agyVersion ?? null,
});

export const buildAuthHeaders = (
  runnerToken: string | undefined,
  sharedSecret: string | undefined
): Record<string, string> => {
  const headers: Record<string, string> = {};
  const token = runnerToken || sharedSecret?.trim();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
    headers['x-agylity-runner-token'] = token;
  }
  return headers;
};

export const registerRunner = (
  baseUrl: string,
  request: RunnerRegistrationRequest
): Promise<RunnerRegistrationResponse> =>
  ky
    .post(`${baseUrl}/api/runners/register`, {
      json: request,
      retry: 0,
      timeout: 15000,
    })
    .json<RunnerRegistrationResponse>();

export const pollTasks = (
  baseUrl: string,
  headers: Record<string, string>,
  request: TaskPollRequest,
  signal?: AbortSignal
): Promise<PollResponse> =>
  ky
    .post(`${baseUrl}/api/tasks/poll`, {
      headers,
      json: request,
      retry: 0,
      timeout: request.timeoutMs + 10000,
      signal,
    })
    .json<PollResponse>();

export const fetchRunnerExtensions = (
  baseUrl: string,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<RunnerExtensionsBundle> =>
  ky
    .get(`${baseUrl}/api/runners/extensions`, {
      headers,
      retry: 0,
      timeout: 15000,
      signal,
    })
    .json<RunnerExtensionsBundle>();

export const reportTaskStatus = async (
  baseUrl: string,
  headers: Record<string, string>,
  taskId: string,
  payload: Record<string, unknown>,
  log: Logger,
  options: { attempts?: number; isAborted?: () => boolean } = {}
): Promise<boolean> => {
  const body = fitStatusPayload(payload);
  const attempts = Math.max(1, options.attempts ?? 1);

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await ky.post(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}/status`, {
        headers,
        json: body,
        retry: 0,
      });
      try {
        const parsed = await res.json<{ leaseOk?: boolean }>();
        return parsed?.leaseOk !== false;
      } catch (err: any) {
        log.debug(
          'Status response for task %s had no parseable JSON body: %s',
          taskId,
          err?.message ?? String(err)
        );
        return true;
      }
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 409) {
        log.debug('Coordinator refused the status patch for task %s (already terminal)', taskId);
        return false;
      }

      // A transport failure or a 5xx may still settle; a 4xx never will.
      const transient = status === undefined || status >= 500;
      if (transient && attempt < attempts && !options.isAborted?.()) {
        log.warn(
          'Status report for task %s failed (attempt %d/%d), retrying: %s',
          taskId,
          attempt,
          attempts,
          err?.message ?? err
        );
        continue;
      }

      log.warn('Failed to report status for task %s: %s', taskId, err?.message ?? err);
      // A lost report is the coordinator's lease problem, never a reason to abort real work.
      return true;
    }
  }
  return true;
};

export const reportTaskHeartbeat = async (
  baseUrl: string,
  headers: Record<string, string>,
  runnerId: string,
  taskId: string,
  outputTail: string,
  log: Logger
): Promise<boolean> => {
  try {
    const body = fitStatusPayload({
      taskId,
      runnerId,
      outputTail: outputTail || undefined,
    });
    const res = await ky.post(`${baseUrl}/api/runners/heartbeat`, {
      headers,
      json: body,
      retry: 0,
      timeout: 15000,
      throwHttpErrors: false,
    });
    if (res.status === 409) {
      log.debug('Heartbeat refused for task %s; it is no longer ours', taskId);
      return false;
    }
    if (!res.ok) {
      // A coordinator hiccup is not a cancelled task: never abort real work over it.
      log.warn('Heartbeat for task %s returned HTTP %d', taskId, res.status);
    }
    return true;
  } catch (err: any) {
    log.warn('Heartbeat failed for task %s: %s', taskId, err?.message ?? err);
    return true;
  }
};
