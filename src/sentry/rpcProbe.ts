import ky from 'ky';
import type { Logger } from '../logs/logger.js';
import { errorMessage, isConnectionRefused, LanguageServerError } from './errors.js';
import {
  aggregateQuotaPools,
  aggregateUserQuotaSummary,
  deriveOverageEnabled,
  GetUserStatusResponseSchema,
  LanguageServerResponseSchema,
  RetrieveUserQuotaSummaryResponseSchema,
  type QuotaSnapshot,
} from './models.js';

const RPC_PATH = '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData';
export const QUOTA_SUMMARY_RPC_PATH =
  '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
export const USER_STATUS_RPC_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';

interface RpcProbeDeps {
  endpointUrl?: string;
  host: string;
  port: number;
  fallbackPorts: number[];
  csrfToken: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
  logger: Logger;
  overageEnabledProvider?: () => boolean;
  getRemainingCredits: () => Promise<number | null>;
  logQuotaStatus: (snapshots: QuotaSnapshot[]) => void;
  logUnusableResetTimes: (entries: Array<{ bucketId: string; raw: unknown }>) => void;
}

// Returns undefined (not false) when no signal is available, so "unknown" stays distinct from "disabled".
const probeOverageEnabled = async (
  kyInstance: typeof ky,
  base: string,
  csrfToken: string,
  timeoutMs: number,
  logger: Logger
): Promise<boolean | undefined> => {
  try {
    const response = await kyInstance.post(`${base}${USER_STATUS_RPC_PATH}`, {
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrfToken,
      },
      json: {},
      timeout: timeoutMs,
      retry: {
        limit: 0,
      },
    });
    const rawJson = await response.json();
    const parsed = GetUserStatusResponseSchema.safeParse(rawJson);
    if (parsed.success) {
      return deriveOverageEnabled(parsed.data);
    }
  } catch (err: unknown) {
    logger.debug('GetUserStatus probe failed: %s', errorMessage(err));
  }
  return undefined;
};

export const tryConnectRpc = async (deps: RpcProbeDeps): Promise<QuotaSnapshot[]> => {
  const {
    endpointUrl,
    host,
    port,
    fallbackPorts,
    csrfToken,
    timeoutMs,
    fetchFn,
    logger,
    overageEnabledProvider,
    getRemainingCredits,
    logQuotaStatus,
    logUnusableResetTimes,
  } = deps;
  const targetBases: string[] = [];

  if (endpointUrl && endpointUrl.trim() !== '') {
    const base = endpointUrl.endsWith('/') ? endpointUrl.slice(0, -1) : endpointUrl;
    const stripped = base.replace(RPC_PATH, '').replace(QUOTA_SUMMARY_RPC_PATH, '');
    targetBases.push(stripped);
  } else {
    const distinctPorts = Array.from(new Set([port, ...fallbackPorts]));
    for (const p of distinctPorts) {
      targetBases.push(`http://${host}:${p}`);
    }
  }

  const kyInstance = fetchFn ? ky.create({ fetch: fetchFn }) : ky;
  const unreachableBases = new Set<string>();

  for (const base of targetBases) {
    try {
      const summaryUrl = `${base}${QUOTA_SUMMARY_RPC_PATH}`;
      const response = await kyInstance.post(summaryUrl, {
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrfToken,
        },
        json: {},
        timeout: timeoutMs,
        retry: {
          limit: 0,
        },
      });

      const rawJson = await response.json();
      const parsed = RetrieveUserQuotaSummaryResponseSchema.safeParse(rawJson);
      if (parsed.success && parsed.data.response?.groups?.length > 0) {
        logUnusableResetTimes(
          parsed.data.response.groups.flatMap((group) =>
            group.buckets.map((bucket) => ({
              bucketId: bucket.bucketId,
              raw: bucket.resetTime,
            }))
          )
        );
        const remainingCredits = await getRemainingCredits();
        const overageEnabled = await probeOverageEnabled(
          kyInstance,
          base,
          csrfToken,
          timeoutMs,
          logger
        );
        const snapshots = aggregateUserQuotaSummary(parsed.data, Date.now(), {
          remainingCredits,
          overageEnabled,
        });
        logQuotaStatus(snapshots);
        return snapshots;
      }
    } catch (err: unknown) {
      if (isConnectionRefused(err)) {
        unreachableBases.add(base);
      }
      logger.debug('RetrieveUserQuotaSummary probe failed on %s: %s', base, errorMessage(err));
    }
  }

  const reachableBases = targetBases.filter((b) => !unreachableBases.has(b));
  let lastError: Error | null = null;
  for (const base of reachableBases) {
    try {
      const cascadeUrl = `${base}${RPC_PATH}`;
      const response = await kyInstance.post(cascadeUrl, {
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrfToken,
        },
        json: {},
        timeout: timeoutMs,
        retry: {
          limit: 0,
        },
      });

      const rawJson = await response.json();
      const parsed = LanguageServerResponseSchema.parse(rawJson);
      const remainingCredits = await getRemainingCredits();
      const snapshots = aggregateQuotaPools(parsed.clientModelConfigs, Date.now(), {
        remainingCredits,
        overageEnabled: overageEnabledProvider?.(),
      });
      logQuotaStatus(snapshots);
      return snapshots;
    } catch (err: unknown) {
      lastError = err instanceof Error ? err : new Error(String(err));
      logger.debug('CascadeModelConfig probe failed on %s: %s', base, lastError.message);
    }
  }

  logger.debug(
    'Connect-RPC failed across all target ports: %s',
    lastError?.message ?? 'Endpoint unreachable'
  );
  throw lastError || new LanguageServerError('Failed to connect to Language Server RPC');
};
