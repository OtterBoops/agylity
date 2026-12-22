import type { Logger } from '../logs/logger.js';
import { errorMessage, extractCliJsonPayload, LanguageServerError } from './errors.js';
import {
  aggregateUserQuotaSummary,
  RetrieveUserQuotaSummaryResponseSchema,
  type QuotaSnapshot,
} from './models.js';

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: Record<string, unknown>
) => Promise<{ stdout: string; stderr: string }>;

interface CliUsageProbeDeps {
  execFileFn: ExecFileFn;
  agyBinPath: string;
  logger: Logger;
  getRemainingCredits: () => Promise<number | null>;
  logUnusableResetTimes: (entries: Array<{ bucketId: string; raw: unknown }>) => void;
  logQuotaStatus: (snapshots: QuotaSnapshot[]) => void;
}

export const probeCliUsage = async (deps: CliUsageProbeDeps): Promise<QuotaSnapshot[]> => {
  const {
    execFileFn,
    agyBinPath,
    logger,
    getRemainingCredits,
    logUnusableResetTimes,
    logQuotaStatus,
  } = deps;
  const spawnStartedAt = Date.now();
  let usageStdout: string;
  try {
    ({ stdout: usageStdout } = await execFileFn(
      agyBinPath,
      ['--output-format', 'json', '-p', '/usage'],
      { timeout: 15000, windowsHide: true }
    ));
  } catch (err: unknown) {
    logger.debug(
      'CLI /usage spawn failed after %dms: %s',
      Date.now() - spawnStartedAt,
      errorMessage(err)
    );
    throw err;
  }
  logger.debug('CLI /usage spawn succeeded in %dms', Date.now() - spawnStartedAt);

  const usageJson = extractCliJsonPayload(usageStdout) as any;
  if (usageJson?.command?.name === 'usage' && usageJson?.command?.data?.groups) {
    const remainingCredits = await getRemainingCredits();

    const groups = usageJson.command.data.groups.map((g: any) => ({
      displayName: g.name,
      description: g.description,
      buckets: (g.buckets || []).map((b: any) => ({
        bucketId: b.id,
        displayName: b.name,
        description: b.description,
        window: b.window,
        remainingFraction: b.remaining_fraction,
        resetTime: b.reset_time,
        disabled: b.disabled,
      })),
    }));

    const transformed = {
      response: {
        groups,
        description: usageJson.command.data.description,
      },
    };

    logUnusableResetTimes(
      groups.flatMap((group: any) =>
        (group.buckets ?? []).map((bucket: any) => ({
          bucketId: bucket.bucketId,
          raw: bucket.resetTime,
        }))
      )
    );

    const parsed = RetrieveUserQuotaSummaryResponseSchema.safeParse(transformed);
    if (parsed.success) {
      const snapshots = aggregateUserQuotaSummary(parsed.data, Date.now(), {
        remainingCredits,
      });
      if (snapshots.length > 0) {
        logQuotaStatus(snapshots);
        return snapshots;
      }
    }
  }

  throw new LanguageServerError(
    'Antigravity CLI /usage returned no quota pools',
    'CLI_USAGE_ERROR'
  );
};

export const fetchCliCredits = async (deps: {
  execFileFn: ExecFileFn;
  agyBinPath: string;
}): Promise<number | null> => {
  const res = await deps.execFileFn(
    deps.agyBinPath,
    ['--output-format', 'json', '-p', '/credits'],
    { timeout: 15000, windowsHide: true }
  );
  const creditsJson = extractCliJsonPayload(res.stdout) as any;
  if (typeof creditsJson?.command?.data?.remaining_credits === 'number') {
    return creditsJson.command.data.remaining_credits;
  }
  return null;
};
