import { z } from 'zod';
import {
  POOL_GROUP_DEFAULT_MODELS,
  POOL_GROUP_LABELS,
  upgradePoolGroupId,
  type PoolGroup,
} from '../shared/models.js';

export { POOL_GROUP_DEFAULT_MODELS } from '../shared/models.js';

export const POOL_GROUP_DISPLAY_NAMES: Record<PoolGroup, string> = POOL_GROUP_LABELS;
export type { QuotaAlert } from '../shared/notificationPayloads.js';
import type {
  BurnSample,
  QuotaBucket,
  QuotaBurnProjection,
  QuotaSnapshot,
  ProbeSource,
} from '../shared/contracts.js';

// Quota payloads are declared once in the shared wire contracts; the schemas below validate the
// language-server and state-file shapes that feed them.
export type { BurnSample, QuotaBucket, QuotaBurnProjection, QuotaSnapshot };

export { isValidResetTime, normalizeResetTime, resetTimeMs } from '../shared/resetTime.js';
import { normalizeResetTime, resetTimeMs, sameResetCycle } from '../shared/resetTime.js';

export const QuotaInfoSchema = z.object({
  remainingFraction: z.number().min(0).max(1),
  resetTime: z.string(),
});

// The server lists models it will not serve with `quotaInfo: {}`, so a telemetry-free placeholder
// must resolve to absent rather than fail the whole response parse.
const quotaInfoOrAbsent = (value: unknown): unknown => {
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  return record.remainingFraction === undefined || record.resetTime === undefined
    ? undefined
    : value;
};

const LanguageServerModelConfigSchema = z.object({
  label: z.string(),
  modelId: z.string(),
  modelOrAlias: z
    .object({
      model: z.string(),
    })
    .optional(),
  supportsImages: z.boolean().optional(),
  isRecommended: z.boolean().optional(),
  allowedTiers: z.array(z.string()).optional(),
  quotaInfo: z.preprocess(quotaInfoOrAbsent, QuotaInfoSchema.optional().nullable()),
  tagTitle: z.string().optional(),
  tagDescription: z.string().optional(),
  disabled: z.boolean().optional(),
  supportedMimeTypes: z.record(z.string(), z.boolean()).optional(),
});

export type LanguageServerModelConfig = z.infer<typeof LanguageServerModelConfigSchema>;

const ClientModelSortSchema = z.object({
  name: z.string(),
  groups: z.array(
    z.object({
      modelLabels: z.array(z.string()),
    })
  ),
});

export const LanguageServerResponseSchema = z.object({
  clientModelConfigs: z.array(LanguageServerModelConfigSchema),
  clientModelSorts: z.array(ClientModelSortSchema).optional(),
  defaultOverrideModelConfig: z.record(z.string(), z.unknown()).optional(),
});

export type { PoolGroup };

const QuotaBucketSchema = z.object({
  bucketId: z.string(),
  displayName: z.string(),
  window: z.string().optional(),
  remainingFraction: z.number().min(0).max(1),
  resetTime: z.string().optional(),
  hoursUntilReset: z.number().min(0).nullable().optional(),
  description: z.string().optional(),
  disabled: z.boolean().optional(),
}) satisfies z.ZodType<QuotaBucket>;

export const QuotaSnapshotSchema = z.object({
  poolId: z.string(),
  poolGroup: z.enum(['gemini', 'claude']),
  displayName: z.string(),
  remainingFraction: z.number().min(0).max(1),
  resetTime: z.string(),
  hoursUntilReset: z.number().min(0),
  models: z.array(z.string()),
  overageEnabled: z.boolean().optional(),
  remainingCredits: z.number().nullable().optional(),
  weekly: QuotaBucketSchema.optional(),
  shortTerm: QuotaBucketSchema.optional(),
  buckets: z.array(QuotaBucketSchema).optional(),
  burnProjection: z
    .object({
      burnRatePerHour: z.number(),
      projectedRemainingAtResetPercent: z.number(),
      hoursUntilFloor: z.number().nullable(),
    })
    .optional(),
}) satisfies z.ZodType<QuotaSnapshot>;

const RawQuotaBucketSchema = z.object({
  bucketId: z.string(),
  displayName: z.string(),
  description: z.string().optional(),
  window: z.string().optional(),
  remainingFraction: z.number().min(0).max(1),
  resetTime: z.string().optional(),
  disabled: z.boolean().optional(),
});

const RawQuotaGroupSchema = z.object({
  displayName: z.string(),
  description: z.string().optional(),
  buckets: z.array(RawQuotaBucketSchema),
});

const OverageInfoSchema = z.object({
  enabled: z.boolean().optional(),
});

export const RetrieveUserQuotaSummaryResponseSchema = z.object({
  response: z.object({
    groups: z.array(RawQuotaGroupSchema),
    description: z.string().optional(),
    overageInfo: OverageInfoSchema.optional(),
    overage_info: OverageInfoSchema.optional(),
  }),
});

type RetrieveUserQuotaSummaryResponse = z.infer<typeof RetrieveUserQuotaSummaryResponseSchema>;

const UserPlanInfoSchema = z.object({
  teamsTier: z.string().optional(),
  planName: z.string().optional(),
  monthlyPromptCredits: z.number().optional(),
  monthlyFlowCredits: z.number().optional(),
  monthlyFlexCreditPurchaseAmount: z.number().optional(),
  canBuyMoreCredits: z.boolean().optional(),
});

export const GetUserStatusResponseSchema = z.object({
  userStatus: z
    .object({
      planStatus: z
        .object({
          planInfo: UserPlanInfoSchema.optional(),
        })
        .optional(),
    })
    .optional(),
});

type GetUserStatusResponse = z.infer<typeof GetUserStatusResponseSchema>;

export const deriveOverageEnabled = (
  status: GetUserStatusResponse | null | undefined
): boolean | undefined => {
  const planInfo = status?.userStatus?.planStatus?.planInfo;
  if (!planInfo) return undefined;
  const flex = planInfo.monthlyFlexCreditPurchaseAmount;
  const canBuy = planInfo.canBuyMoreCredits;
  if (typeof flex !== 'number' && typeof canBuy !== 'boolean') return undefined;
  return (typeof flex === 'number' && flex > 0) || canBuy === true;
};

export interface QuotaClient {
  fetchQuota(force?: boolean): Promise<QuotaSnapshot[]>;
  updateConfig?(config: Partial<Record<string, unknown>>): void;
  /** How the last probe reached the language server; absent on clients that do not probe. */
  getLastProbeSource?(): ProbeSource;
  /** Full in-memory snapshots from the last completed probe (includes 5h buckets and credits). */
  getCachedSnapshots?(): QuotaSnapshot[];
  /** Tears down any persistent probe subprocess (for shutdown or before `agy update`). */
  close?(): Promise<void> | void;
}

export const calculateHoursUntilReset = (resetTime: string, nowMs: number = Date.now()): number => {
  const resetEpoch = resetTimeMs(resetTime);
  if (resetEpoch === null) return 0;
  const diffMs = resetEpoch - nowMs;
  if (diffMs <= 0) return 0;
  const hours = diffMs / (1000 * 60 * 60);
  return Math.max(0.0001, Math.round(hours * 1000) / 1000);
};

const BURN_FLOOR_PERCENT = 10;

/** Two observations closer than this cannot separate signal from probe jitter. */
const BURN_MIN_SPAN_MS = 5 * 60_000;
/** Minimum upward jump inside the same resetTime that marks an early reset / refill. */
const BURN_REFILL_JUMP = 0.05;
/** Below this drain the pool is flat or refilling, which has no meaningful projection. */
const BURN_MIN_RATE_PER_HOUR = 0.0002;
/** Weekly cycles (>72h left) damp early-cycle burn over 24h so a Day-1 burst does not scream 0%. */
const BURN_DAY1_DAMP_THRESHOLD_HOURS = 72;
const BURN_DAY1_DAMP_HOURS = 24;

export const computeBurnProjection = (input: {
  samples?: BurnSample[];
  resetTime: string;
  nowMs?: number;
  floorPercent?: number;
}): QuotaBurnProjection | undefined => {
  const nowMs = input.nowMs ?? Date.now();
  const allSamples = input.samples ?? [];
  // Samples from an earlier cycle describe a different pool balance and are excluded.
  const sameCycle: BurnSample[] = [];
  let firstSameCycleIdx = -1;
  for (let i = 0; i < allSamples.length; i += 1) {
    const s = allSamples[i]!;
    if (
      !s.resetTime || !input.resetTime
        ? s.resetTime !== input.resetTime
        : !sameResetCycle(s.resetTime, input.resetTime)
    ) {
      continue;
    }
    const atMs = Date.parse(s.at);
    if (!Number.isFinite(atMs) || atMs > nowMs) continue;
    if (firstSameCycleIdx === -1) firstSameCycleIdx = i;
    sameCycle.push(s);
  }
  if (sameCycle.length < 2) return undefined;

  // If the pool refilled mid-cycle under the same resetTime (early reset), measure from the refill onward.
  let startIdx = 0;
  for (let i = 1; i < sameCycle.length; i += 1) {
    if (sameCycle[i]!.remainingFraction - sameCycle[i - 1]!.remainingFraction > BURN_REFILL_JUMP) {
      startIdx = i;
    }
  }
  const cycle = startIdx > 0 ? sameCycle.slice(startIdx) : sameCycle;
  if (cycle.length < 2) return undefined;

  const first = cycle[0]!;
  const last = cycle[cycle.length - 1]!;
  const firstMs = Date.parse(first.at);
  const lastMs = Date.parse(last.at);

  const elapsedMs = lastMs - firstMs;
  if (elapsedMs < BURN_MIN_SPAN_MS) return undefined;

  // "Starts on first use" pools (e.g. Claude) carry resetTime="" while idle at 100% and stamp their
  // resetTime on the same poll as the first burn, so sameCycle[0] is already < 1.0. Anchor the
  // starting fraction to that immediately preceding idle sample when present.
  let startFraction = first.remainingFraction;
  if (startIdx === 0 && firstSameCycleIdx > 0) {
    const preCycle = allSamples[firstSameCycleIdx - 1];
    if (preCycle && preCycle.resetTime === '' && preCycle.remainingFraction > startFraction) {
      startFraction = preCycle.remainingFraction;
    }
  }

  const hoursUntilReset = calculateHoursUntilReset(input.resetTime, nowMs);
  const rawElapsedHours = elapsedMs / (1000 * 60 * 60);
  const elapsedHours =
    hoursUntilReset >= BURN_DAY1_DAMP_THRESHOLD_HOURS
      ? Math.max(rawElapsedHours, BURN_DAY1_DAMP_HOURS)
      : rawElapsedHours;
  const burnRatePerHour = (startFraction - last.remainingFraction) / elapsedHours;
  if (burnRatePerHour <= BURN_MIN_RATE_PER_HOUR) return undefined;

  const projectedFraction = last.remainingFraction - burnRatePerHour * hoursUntilReset;

  const floorFraction = (input.floorPercent ?? BURN_FLOOR_PERCENT) / 100;
  const hoursUntilFloorRaw = (last.remainingFraction - floorFraction) / burnRatePerHour;

  return {
    burnRatePerHour,
    projectedRemainingAtResetPercent: Math.round(Math.min(1, Math.max(0, projectedFraction)) * 100),
    hoursUntilFloor:
      last.remainingFraction <= floorFraction || !Number.isFinite(hoursUntilFloorRaw)
        ? null
        : hoursUntilFloorRaw,
  };
};

const POOL_GROUP_ORDER: Record<PoolGroup, number> = {
  gemini: 0,
  claude: 1,
};

/** Gemini pools always render before Claude ones, wherever a snapshot list is assembled. */
const sortByPoolGroup = (snapshots: QuotaSnapshot[]): QuotaSnapshot[] => {
  snapshots.sort((a, b) => POOL_GROUP_ORDER[a.poolGroup] - POOL_GROUP_ORDER[b.poolGroup]);
  return snapshots;
};

/** The weekly bucket and its live countdown come from one place: every pool reports that window. */
const weeklyBucketFor = (
  poolGroup: PoolGroup,
  pool: { remainingFraction: number; resetTime: string },
  nowMs: number
): { weeklyBucket: QuotaBucket; hoursUntilReset: number | null } => {
  const resetTime = normalizeResetTime(pool.resetTime);
  const hoursUntilReset = resetTime ? calculateHoursUntilReset(resetTime, nowMs) : null;
  return {
    weeklyBucket: {
      bucketId: `${poolGroup}-weekly`,
      displayName: 'Weekly Limit',
      window: 'weekly',
      remainingFraction: pool.remainingFraction,
      resetTime,
      hoursUntilReset,
    },
    hoursUntilReset,
  };
};

// Prototype-free table: an arbitrary state-file key such as `constructor` must not resolve to an inherited member.
export const POOL_GROUP_ALIASES: Record<string, PoolGroup> = Object.assign(Object.create(null), {
  gemini: 'gemini',
  // Every Gemini pool key ever shipped, from state files and pool ids written before they were merged.
  'gemini-hydrogen': 'gemini',
  hydrogen: 'gemini',
  'gemini-flash': 'gemini',
  flash: 'gemini',
  'gemini-argon': 'gemini',
  argon: 'gemini',
  claude: 'claude',
  sonnet: 'claude',
  '3p': 'claude',
} as Record<string, PoolGroup>);

const resolveCredits = (
  extraCredits: { remainingCredits?: number | null; overageEnabled?: boolean } | undefined,
  overageFallback: boolean | undefined
): { remainingCredits: number | null; overageEnabled: boolean | undefined } => ({
  remainingCredits: extraCredits?.remainingCredits ?? null,
  overageEnabled: extraCredits?.overageEnabled ?? overageFallback,
});

// A fraction outside 0..1 is meaningless (a corrupt row or an upstream unit slip): bound it here so a
// negative or >100% headroom can never reach the cards, the dispatch floor or the alert ladder.
const clampFraction = (value: number): number =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

const clampBucket = (bucket: QuotaBucket | undefined): QuotaBucket | undefined =>
  bucket === undefined
    ? undefined
    : { ...bucket, remainingFraction: clampFraction(bucket.remainingFraction) };

const toSnapshot = (input: {
  poolGroup: PoolGroup;
  remainingFraction: number;
  resetTime: string;
  hoursUntilReset: number;
  models: string[];
  buckets?: QuotaBucket[];
  weekly?: QuotaBucket;
  shortTerm?: QuotaBucket;
  overageEnabled?: boolean;
  remainingCredits?: number | null;
  poolId?: string;
  displayName?: string;
}): QuotaSnapshot => ({
  poolId: input.poolId ?? input.poolGroup,
  poolGroup: input.poolGroup,
  displayName: input.displayName ?? POOL_GROUP_DISPLAY_NAMES[input.poolGroup],
  remainingFraction: clampFraction(input.remainingFraction),
  resetTime: input.resetTime,
  hoursUntilReset: input.hoursUntilReset,
  models: input.models,
  overageEnabled: input.overageEnabled,
  remainingCredits: input.remainingCredits,
  weekly: clampBucket(input.weekly),
  shortTerm: clampBucket(input.shortTerm),
  buckets: input.buckets?.map((bucket) => clampBucket(bucket)!),
});

export const poolGroupForModelConfig = (config: {
  modelId?: string;
  label?: string;
}): {
  poolGroup: PoolGroup;
  displayName: string;
} | null => {
  const mid = (config.modelId || '').toLowerCase();
  const lbl = (config.label || '').toLowerCase();

  // A `-disabled` id is a listing placeholder with no quota; it belongs to no pool.
  if (mid.endsWith('-disabled')) return null;

  // Every Gemini pool is one group now, so the brand alone attributes a model (including one the
  // live listing reports that this build never bundled). agy still rejects an id it does not serve.
  if (
    mid.includes('gemini') ||
    lbl.includes('gemini') ||
    mid.includes('argon') ||
    lbl.includes('argon') ||
    mid.includes('carbon') ||
    lbl.includes('carbon') ||
    mid.includes('neon') ||
    lbl.includes('neon') ||
    mid.includes('hydro') ||
    lbl.includes('hydro') ||
    mid.includes('flash') ||
    lbl.includes('flash') ||
    mid.includes('orchestrator') ||
    lbl.includes('orchestrator')
  ) {
    return { poolGroup: 'gemini', displayName: POOL_GROUP_DISPLAY_NAMES.gemini };
  }

  if (
    mid.includes('claude') ||
    mid.includes('opus') ||
    mid.includes('sonnet') ||
    mid.includes('gpt-oss') ||
    lbl.includes('claude') ||
    lbl.includes('opus') ||
    lbl.includes('sonnet') ||
    lbl.includes('gpt-oss')
  ) {
    return { poolGroup: 'claude', displayName: POOL_GROUP_DISPLAY_NAMES.claude };
  }

  return null;
};

const poolIdSlug = (name: string): string => {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'pool';
};

const resolvePoolGroupForQuotaGroup = (
  groupName: string
): {
  poolGroup: PoolGroup;
  displayName: string;
  defaultModels: string[];
} | null => {
  const name = groupName.toLowerCase();
  if (name.includes('claude') || name.includes('gpt')) {
    return {
      poolGroup: 'claude',
      displayName: POOL_GROUP_DISPLAY_NAMES.claude,
      defaultModels: POOL_GROUP_DEFAULT_MODELS.claude,
    };
  }
  // The probe reports the Gemini pools as separate groups (weekly, Argon WTU); they all bill one
  // pool group and are told apart by pool id.
  if (name.includes('gemini') || name.includes('argon')) {
    return {
      poolGroup: 'gemini',
      displayName: POOL_GROUP_DISPLAY_NAMES.gemini,
      defaultModels: POOL_GROUP_DEFAULT_MODELS.gemini,
    };
  }
  return null;
};

// The probe spells the weekly window differently across versions, so the bucket is matched by id,
// name or window rather than by position.
const isWeeklyBucket = (bucket: {
  window?: string;
  bucketId: string;
  displayName: string;
}): boolean =>
  bucket.window?.toLowerCase() === 'weekly' ||
  bucket.bucketId.toLowerCase().includes('weekly') ||
  bucket.displayName.toLowerCase().includes('weekly');

export const aggregateUserQuotaSummary = (
  summary: RetrieveUserQuotaSummaryResponse,
  nowMs: number = Date.now(),
  extraCredits?: { remainingCredits?: number | null; overageEnabled?: boolean }
): QuotaSnapshot[] => {
  const result: QuotaSnapshot[] = [];
  // A pool group arriving as several quota groups needs one pool id per group, or the stored reset
  // deadline flip-flops between them.
  const usedPoolIds = new Set<string>();
  // Overage stays undefined when no signal is available, so "unknown" is not reported as "disabled".
  const { remainingCredits, overageEnabled } = resolveCredits(
    extraCredits,
    summary.response.overageInfo?.enabled ?? summary.response.overage_info?.enabled
  );

  for (const group of summary.response.groups) {
    const resolved = resolvePoolGroupForQuotaGroup(group.displayName);
    if (!resolved) continue;

    const rawBuckets = group.buckets;

    const bucketsWithHours: QuotaBucket[] = rawBuckets.map((b) => {
      const bReset = normalizeResetTime(b.resetTime);
      const bHours = bReset ? calculateHoursUntilReset(bReset, nowMs) : null;
      return {
        bucketId: b.bucketId,
        displayName: b.displayName,
        window: b.window || (b.bucketId.includes('5h') ? '5h' : 'weekly'),
        remainingFraction: b.remainingFraction,
        resetTime: bReset,
        hoursUntilReset: bHours,
        description: b.description,
        disabled: b.disabled,
      };
    });

    const activeBuckets = bucketsWithHours.filter((b) => b.disabled !== true);
    const weeklyBucket = activeBuckets.find(isWeeklyBucket);

    const shortTermBucket = activeBuckets.find(
      (b) =>
        b.window === '5h' ||
        b.bucketId.includes('5h') ||
        b.displayName.toLowerCase().includes('5-hour') ||
        b.displayName.toLowerCase().includes('five hour')
    );

    const widestBucket = activeBuckets.reduce<QuotaBucket | undefined>((widest, bucket) => {
      const bucketMs = resetTimeMs(bucket.resetTime);
      if (bucketMs === null) return widest;
      const widestMs = widest ? resetTimeMs(widest.resetTime) : null;
      return widestMs === null || bucketMs > widestMs ? bucket : widest;
    }, undefined);
    const primaryBucket = weeklyBucket ?? widestBucket ?? activeBuckets[0] ?? bucketsWithHours[0];

    const groupModels = resolved.defaultModels;

    if (primaryBucket) {
      const basePoolId: string = resolved.poolGroup;
      let poolId: string = basePoolId;
      if (usedPoolIds.has(poolId)) {
        const slug = poolIdSlug(group.displayName);
        poolId = `${basePoolId}:${slug}`;
        let suffix = 2;
        while (usedPoolIds.has(poolId)) {
          poolId = `${basePoolId}:${slug}-${suffix++}`;
        }
      }
      usedPoolIds.add(poolId);

      result.push(
        toSnapshot({
          poolGroup: resolved.poolGroup,
          poolId,
          displayName: poolId === basePoolId ? undefined : group.displayName,
          remainingFraction: primaryBucket.remainingFraction,
          resetTime: primaryBucket.resetTime ?? '',
          hoursUntilReset: primaryBucket.hoursUntilReset ?? 0,
          models: groupModels,
          overageEnabled,
          remainingCredits,
          weekly: weeklyBucket,
          shortTerm: shortTermBucket,
          buckets: bucketsWithHours,
        })
      );
    }
  }

  return sortByPoolGroup(result);
};

const inferPoolGroupFromQuotaInfo = (
  quotaInfo: { remainingFraction: number; resetTime: string },
  pools: Iterable<{ poolGroup: PoolGroup; remainingFraction: number; resetTime: string }>
): PoolGroup | null => {
  const matches: PoolGroup[] = [];
  for (const pool of pools) {
    if (
      pool.remainingFraction === quotaInfo.remainingFraction &&
      pool.resetTime === normalizeResetTime(quotaInfo.resetTime)
    ) {
      matches.push(pool.poolGroup);
    }
  }
  return matches.length === 1 ? matches[0]! : null;
};

export const aggregateQuotaPools = (
  configs: LanguageServerModelConfig[],
  nowMs: number = Date.now(),
  extraCredits?: { remainingCredits?: number | null; overageEnabled?: boolean }
): QuotaSnapshot[] => {
  const poolMap = new Map<
    PoolGroup,
    {
      poolGroup: PoolGroup;
      displayName: string;
      remainingFraction: number;
      resetTime: string;
      models: Set<string>;
    }
  >();

  const orphans: LanguageServerModelConfig[] = [];

  for (const config of configs) {
    // A disabled entry keeps the pool's numbers but is not a usable model for that pool.
    if (config.disabled) continue;
    if (!config.quotaInfo) continue;
    const resolved = poolGroupForModelConfig(config);
    if (!resolved) {
      orphans.push(config);
      continue;
    }

    const { poolGroup, displayName } = resolved;
    const modelLabel = config.label || config.modelId;

    if (!poolMap.has(poolGroup)) {
      poolMap.set(poolGroup, {
        poolGroup,
        displayName,
        remainingFraction: config.quotaInfo.remainingFraction,
        resetTime: normalizeResetTime(config.quotaInfo.resetTime),
        models: new Set([modelLabel]),
      });
    } else {
      const existing = poolMap.get(poolGroup)!;
      existing.models.add(modelLabel);
      const nextResetTime = normalizeResetTime(config.quotaInfo.resetTime);
      const nextResetMs = resetTimeMs(nextResetTime);
      const existingResetMs = resetTimeMs(existing.resetTime);
      // The pool reports the soonest deadline; that is an instant comparison, not a text one.
      if (nextResetMs !== null && (existingResetMs === null || nextResetMs < existingResetMs)) {
        existing.resetTime = nextResetTime;
      }
      existing.remainingFraction = Math.min(
        existing.remainingFraction,
        config.quotaInfo.remainingFraction
      );
    }
  }

  const { remainingCredits, overageEnabled } = resolveCredits(extraCredits, false);

  for (const orphan of orphans) {
    const inferred = inferPoolGroupFromQuotaInfo(orphan.quotaInfo!, poolMap.values());
    if (!inferred) continue;
    poolMap.get(inferred)!.models.add(orphan.label || orphan.modelId);
  }

  const result: QuotaSnapshot[] = [];
  for (const entry of poolMap.values()) {
    const { weeklyBucket, hoursUntilReset } = weeklyBucketFor(entry.poolGroup, entry, nowMs);
    result.push(
      toSnapshot({
        poolGroup: entry.poolGroup,
        remainingFraction: entry.remainingFraction,
        resetTime: normalizeResetTime(entry.resetTime),
        hoursUntilReset: hoursUntilReset ?? 0,
        models: Array.from(entry.models).sort(),
        overageEnabled,
        remainingCredits,
        weekly: weeklyBucket,
        buckets: [weeklyBucket],
      })
    );
  }

  return sortByPoolGroup(result);
};

interface QuotaStatePoolLike {
  resetTime: string;
  remainingFraction: number;
  firedMilestones?: string[];
  lastAlertSentAt?: string | null;
  samples?: BurnSample[];
}

interface QuotaStateLike {
  pools: Record<string, QuotaStatePoolLike>;
}

export const snapshotsFromSentryState = (
  state: QuotaStateLike,
  nowMs: number = Date.now()
): QuotaSnapshot[] => {
  const merged = new Map<string, { poolGroup: PoolGroup; pool: QuotaStatePoolLike }>();
  for (const [poolId, pool] of Object.entries(state.pools ?? {})) {
    const rawId = poolId.toLowerCase().trim();
    const poolGroup = POOL_GROUP_ALIASES[rawId] ?? POOL_GROUP_ALIASES[rawId.split(':')[0]!];
    if (!poolGroup) continue;
    const upgradedId = upgradePoolGroupId(poolId);
    const existing = merged.get(upgradedId);
    if (!existing || String(pool.resetTime ?? '') > String(existing.pool.resetTime ?? '')) {
      merged.set(upgradedId, { poolGroup, pool });
    }
  }

  const snapshots: QuotaSnapshot[] = [];
  for (const [upgradedId, { poolGroup, pool }] of merged) {
    const resetTime = normalizeResetTime(pool.resetTime);
    const { weeklyBucket, hoursUntilReset } = weeklyBucketFor(poolGroup, pool, nowMs);

    const snapshot = toSnapshot({
      poolId: upgradedId,
      poolGroup,
      remainingFraction: pool.remainingFraction,
      resetTime,
      hoursUntilReset: hoursUntilReset ?? 0,
      models: [...POOL_GROUP_DEFAULT_MODELS[poolGroup]],
      weekly: weeklyBucket,
      buckets: [weeklyBucket],
    });

    const burnProjection = computeBurnProjection({
      samples: pool.samples,
      resetTime,
      nowMs,
    });
    if (burnProjection) snapshot.burnProjection = burnProjection;

    snapshots.push(snapshot);
  }

  return sortByPoolGroup(snapshots);
};
