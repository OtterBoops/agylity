import { ensureSentryStateSchema } from '../storage/sentrySchema.js';
import { readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { AppDatabase } from '../storage/db.js';
import { upgradePoolGroupId } from '../shared/models.js';
import { normalizeResetTime, resetTimeMs } from '../shared/resetTime.js';
import type { DeliveryChannelResult } from '../notify/types.js';
import {
  PROBE_SOURCES,
  type BurnSample,
  type EarlyResetNotice,
  type EarlyResetPool,
  type ProbeSource,
  type SentryAlertState,
  type SentryPoolState,
} from '../shared/contracts.js';

// The state file's payload types are declared once in the shared wire contracts; the schemas below
// validate the stored shape and the frontend reads the same declaration.
export type { EarlyResetNotice, EarlyResetPool, ProbeSource, SentryAlertState, SentryPoolState };

/** The stored pool shape is the wire pool shape, under the name the state file has always used. */
type PoolState = SentryPoolState;
import {
  SentryStore,
  SAMPLE_HISTORY_LIMIT,
  normalizeMilestoneKey,
  type AlertEventPage,
  type ListAlertEventsOptions,
} from './store.js';

export { normalizeMilestoneKey };
export type { AlertEventPage, ListAlertEventsOptions };

const SAMPLE_MIN_INTERVAL_MS = 10 * 60_000;
const SAMPLE_MIN_DELTA = 0.01;

const PoolSampleSchema = z.object({
  at: z.string(),
  remainingFraction: z.number().min(0).max(1),
  resetTime: z.string(),
}) satisfies z.ZodType<BurnSample>;

const PoolStateSchema = z.object({
  resetTime: z.string(),
  remainingFraction: z.number().min(0).max(1),
  firedMilestones: z.array(z.string()),
  lastAlertSentAt: z.string().nullable().optional(),
  samples: z.array(PoolSampleSchema).optional(),
}) satisfies z.ZodType<PoolState>;

const EarlyResetPoolSchema = z.object({
  poolId: z.string(),
  displayName: z.string().optional(),
  previousRemainingFraction: z.number().min(0).max(1),
  remainingFraction: z.number().min(0).max(1),
  previousResetTime: z.string(),
  resetTime: z.string(),
}) satisfies z.ZodType<EarlyResetPool>;

const EarlyResetNoticeSchema = z.object({
  detectedAt: z.string(),
  pools: z.array(EarlyResetPoolSchema),
}) satisfies z.ZodType<EarlyResetNotice>;

interface PoolQuotaUpdate {
  cycleRolled: boolean;
  earlyReset: EarlyResetPool | null;
  /** Set while a detected refill is still unconfirmed: the pool kept this state instead. */
  heldState?: { remainingFraction: number; resetTime: string };
}

const EARLY_RESET_UNUSED_FRACTION = 0.99;
const EARLY_RESET_MIN_GAIN = 0.05;
const EARLY_RESET_GUARD_MS = 5 * 60_000;

const detectEarlyReset = (
  poolId: string,
  existing: SentryPoolState,
  remainingFraction: number,
  resetTime: string,
  nowMs: number
): EarlyResetPool | null => {
  if (existing.remainingFraction >= EARLY_RESET_UNUSED_FRACTION) return null;
  const priorResetMs = resetTimeMs(existing.resetTime);
  if (priorResetMs === null) return null;
  if (nowMs >= priorResetMs - EARLY_RESET_GUARD_MS) return null;
  if (remainingFraction - existing.remainingFraction < EARLY_RESET_MIN_GAIN - 1e-9) return null;

  return {
    poolId,
    previousRemainingFraction: existing.remainingFraction,
    remainingFraction,
    previousResetTime: normalizeResetTime(existing.resetTime),
    resetTime: normalizeResetTime(resetTime),
  };
};

const clonePool = (pool: SentryPoolState): SentryPoolState => ({
  ...pool,
  firedMilestones: [...pool.firedMilestones],
  ...(pool.samples ? { samples: pool.samples.map((sample) => ({ ...sample })) } : {}),
});

const appendSample = (
  samples: BurnSample[] | undefined,
  remainingFraction: number,
  resetTime: string,
  nowMs: number
): BurnSample[] => {
  const history = samples ?? [];
  const last = history[history.length - 1];
  const sample: BurnSample = {
    at: new Date(nowMs).toISOString(),
    remainingFraction,
    resetTime,
  };
  const due =
    !last ||
    nowMs - Date.parse(last.at) >= SAMPLE_MIN_INTERVAL_MS ||
    Math.abs(remainingFraction - last.remainingFraction) >= SAMPLE_MIN_DELTA;
  if (!due) return history;
  return [...history, sample].slice(-SAMPLE_HISTORY_LIMIT);
};

// `PROBE_SOURCES` is the contract tuple, so a source the wire type does not allow cannot be stored.
const SentryStateSchema = z.object({
  version: z.literal(1),
  lastProbeAt: z.string(),
  lastProbeSource: z.enum(PROBE_SOURCES),
  authRequired: z.boolean().optional(),
  authErrorMessage: z.string().optional(),
  pools: z.record(z.string(), PoolStateSchema),
  earlyResetNotice: EarlyResetNoticeSchema.nullable().optional(),
}) satisfies z.ZodType<SentryAlertState>;

export const createInitialState = (): SentryAlertState => ({
  version: 1,
  lastProbeAt: new Date().toISOString(),
  lastProbeSource: 'unreachable',
  pools: {},
});

type ResetKeyed = { resetTime?: unknown };

// Pools are keyed by pool id, so an id written before the pool group rename must move onto its group
// id the moment it enters the manager; two ids collapsing onto one keep the newer quota cycle.
const upgradeLegacyPoolMap = <T extends ResetKeyed>(
  pools: Record<string, T>
): Record<string, T> => {
  const upgraded: Record<string, T> = {};
  for (const [poolId, pool] of Object.entries(pools)) {
    const key = upgradePoolGroupId(poolId);
    const existing = upgraded[key];
    if (existing === undefined || String(pool.resetTime ?? '') > String(existing.resetTime ?? '')) {
      upgraded[key] = pool;
    }
  }
  return upgraded;
};

const upgradeLegacyState = (raw: unknown): unknown => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const state = raw as Record<string, unknown>;

  const pools = state.pools;
  if (pools && typeof pools === 'object' && !Array.isArray(pools)) {
    state.pools = upgradeLegacyPoolMap(pools as Record<string, ResetKeyed>);
  }

  const notice = state.earlyResetNotice as { pools?: unknown } | null | undefined;
  if (notice && typeof notice === 'object' && Array.isArray(notice.pools)) {
    notice.pools = notice.pools.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const pool = entry as Record<string, unknown>;
      return typeof pool.poolId === 'string'
        ? { ...pool, poolId: upgradePoolGroupId(pool.poolId) }
        : entry;
    });
  }

  if (
    typeof state.lastProbeSource === 'string' &&
    !(PROBE_SOURCES as readonly string[]).includes(state.lastProbeSource)
  ) {
    state.lastProbeSource = 'unreachable';
  }

  return state;
};

interface SentryStateManagerOptions {
  db: AppDatabase | DatabaseSync;
  legacyStatePath?: string;
}

type SentryStateManagerSource = SentryStateManagerOptions | string;

const isAppDatabase = (value: unknown): value is AppDatabase =>
  typeof (value as AppDatabase)?.getRawDb === 'function';

const deriveDatabasePath = (statePath: string): string =>
  statePath.toLowerCase().endsWith('.json') ? `${statePath.slice(0, -5)}.db` : `${statePath}.db`;

const POOL_RETIREMENT_MISSES = 3;
/** Upstream glitches report a full pool on a single poll, so a refill needs a repeat run. */
const EARLY_RESET_CONFIRMATIONS = 3;

export class SentryStateManager {
  private readonly store: SentryStore;
  private readonly ownsDatabase?: AppDatabase;
  private readonly legacyStatePath?: string;
  private state: SentryAlertState;
  private readonly missingProbeCounts = new Map<string, number>();
  private readonly earlyResetCandidates = new Map<
    string,
    { previousResetTime: string; count: number }
  >();

  constructor(source: SentryStateManagerSource = 'data/state.json') {
    if (typeof source === 'string') {
      const databasePath = deriveDatabasePath(path.resolve(source));
      this.ownsDatabase = new AppDatabase(databasePath);
      this.store = new SentryStore(this.ownsDatabase.getRawDb());
      this.legacyStatePath = path.resolve(source);
    } else {
      let raw: DatabaseSync;
      if (isAppDatabase(source.db)) {
        raw = source.db.getRawDb();
      } else {
        // AppDatabase opens at the schema head; a bare handle still needs the sentry DDL.
        ensureSentryStateSchema(source.db);
        raw = source.db;
      }
      this.store = new SentryStore(raw);
      this.legacyStatePath = source.legacyStatePath
        ? path.resolve(source.legacyStatePath)
        : undefined;
    }
    this.state = this.hydrate();
  }

  public close(): void {
    this.ownsDatabase?.close();
  }

  getState(): SentryAlertState {
    return JSON.parse(JSON.stringify(this.state));
  }

  setState(newState: SentryAlertState): void {
    const draft: SentryAlertState = JSON.parse(JSON.stringify(newState));
    this.replaceStore(draft);
    this.state = draft;
  }

  /** The stored shape is the in-memory one: one projection, so a write cannot drop a probe field. */
  private replaceStore(state: SentryAlertState): void {
    this.store.replaceAll(
      {
        lastProbeAt: state.lastProbeAt,
        lastProbeSource: state.lastProbeSource,
        authRequired: state.authRequired,
        authErrorMessage: state.authErrorMessage,
      },
      state.pools,
      state.earlyResetNotice ?? null
    );
  }

  private hydrate(): SentryAlertState {
    if (this.store.isEmpty() && this.legacyStatePath) {
      const imported = this.importLegacyState();
      if (imported) {
        this.replaceStore(imported);
        return imported;
      }
    }

    const initial = createInitialState();
    const probe = this.store.readProbe();
    const state: SentryAlertState = {
      version: 1,
      lastProbeAt: probe.lastProbeAt ?? initial.lastProbeAt,
      lastProbeSource:
        probe.lastProbeSource &&
        (PROBE_SOURCES as readonly string[]).includes(probe.lastProbeSource)
          ? (probe.lastProbeSource as ProbeSource)
          : 'unreachable',
      pools: upgradeLegacyPoolMap(this.store.readPools()),
    };
    if (probe.authRequired !== undefined) state.authRequired = probe.authRequired;
    if (probe.authErrorMessage !== undefined) state.authErrorMessage = probe.authErrorMessage;
    const notice = this.store.readEarlyResetNotice();
    if (notice) state.earlyResetNotice = notice;
    return state;
  }

  private importLegacyState(): SentryAlertState | null {
    const legacyPath = this.legacyStatePath;
    if (!legacyPath) return null;

    let raw: string;
    try {
      raw = readFileSync(legacyPath, 'utf-8');
    } catch {
      return null;
    }

    try {
      return SentryStateSchema.parse(upgradeLegacyState(JSON.parse(raw)));
    } catch (err: unknown) {
      const contentInvalid = err instanceof SyntaxError || err instanceof z.ZodError;
      if (!contentInvalid) return null;
      try {
        renameSync(legacyPath, `${legacyPath}.corrupt.${Date.now()}`);
      } catch {}
      return null;
    }
  }

  load(): Promise<SentryAlertState> {
    return Promise.resolve(this.getState());
  }

  async save(): Promise<void> {
    // A flush step here would only hide a write that failed earlier.
  }

  updateProbe(
    source: ProbeSource,
    at: string = new Date().toISOString(),
    authInfo?: { authRequired?: boolean; authErrorMessage?: string }
  ): void {
    const succeeded = source === 'connect_rpc' || source === 'cli';
    let authRequired = this.state.authRequired;
    let authErrorMessage = this.state.authErrorMessage;
    if (authInfo) {
      authRequired = authInfo.authRequired;
      authErrorMessage = authInfo.authErrorMessage;
    } else if (source === 'auth_required') {
      authRequired = true;
    } else if (succeeded) {
      authRequired = false;
      authErrorMessage = undefined;
    }

    const nextState: SentryAlertState = {
      ...this.state,
      // A failed probe must not move the last successful probe clock forward.
      lastProbeAt: succeeded ? at : this.state.lastProbeAt,
      lastProbeSource: source,
    };
    if (authRequired === undefined) delete nextState.authRequired;
    else nextState.authRequired = authRequired;
    if (authErrorMessage === undefined) delete nextState.authErrorMessage;
    else nextState.authErrorMessage = authErrorMessage;

    this.store.writeProbe({
      lastProbeAt: nextState.lastProbeAt,
      lastProbeSource: nextState.lastProbeSource,
      authRequired: nextState.authRequired,
      authErrorMessage: nextState.authErrorMessage,
    });
    this.state = nextState;
  }

  updatePoolQuota(
    poolId: string,
    remainingFraction: number,
    resetTime: string,
    nowMs: number = Date.now()
  ): PoolQuotaUpdate {
    // Upstream reports an idle pool at the epoch, which carries no deadline.
    const nextResetTime = normalizeResetTime(resetTime);
    const existing = this.state.pools[poolId];
    if (!existing) {
      const pool: SentryPoolState = {
        resetTime: nextResetTime,
        remainingFraction,
        firedMilestones: [],
        lastAlertSentAt: null,
        samples: appendSample(undefined, remainingFraction, nextResetTime, nowMs),
      };
      this.store.writePool(poolId, pool, nowMs);
      this.state.pools[poolId] = pool;
      return { cycleRolled: true, earlyReset: null };
    }

    const priorResetTime = normalizeResetTime(existing.resetTime);
    const pool = clonePool(existing);
    pool.resetTime = priorResetTime;
    // The cycle identity is the instant, not its spelling: two renderings of one deadline are one cycle.
    const nextResetMs = resetTimeMs(nextResetTime);
    const priorResetMs = resetTimeMs(priorResetTime);
    const effectiveResetTime = nextResetTime || priorResetTime;
    const detected = detectEarlyReset(poolId, pool, remainingFraction, nextResetTime, nowMs);
    // Upstream can refill, drain and refill again inside one cycle; the ledger key
    // (pool, cycle, kind) is the invariant, so a repeat refill is not a second early reset.
    const earlyReset =
      detected && this.hasEarlyResetAlert(poolId, detected.previousResetTime) ? null : detected;

    // A single glitch probe must not rewrite the cycle, wipe the milestone ledger or steer a
    // dispatch, so the refill only lands after it has been seen on consecutive probes.
    if (detected && this.holdEarlyResetCandidate(poolId, detected.previousResetTime)) {
      return {
        cycleRolled: false,
        earlyReset: null,
        heldState: { remainingFraction: pool.remainingFraction, resetTime: pool.resetTime },
      };
    }

    const commitPool = (): void => {
      this.store.writePool(poolId, pool, nowMs);
      this.state.pools[poolId] = pool;
      this.earlyResetCandidates.delete(poolId);
    };

    // Normal reset (or idle recovery) into an unused pool with no active window: upstream reports
    // epoch-zero (normalized to '') once the old cycle finishes and the pool sits at 100%.
    // Shares EARLY_RESET_GUARD_MS with detectEarlyReset so a reset inside the 5-minute clock-skew
    // window rolls cleanly instead of leaving a 100% pool on an about-to-expire deadline for 1 poll.
    if (
      nextResetMs === null &&
      priorResetMs !== null &&
      remainingFraction >= EARLY_RESET_UNUSED_FRACTION &&
      (nowMs >= priorResetMs - EARLY_RESET_GUARD_MS ||
        pool.remainingFraction >= EARLY_RESET_UNUSED_FRACTION)
    ) {
      pool.resetTime = '';
      pool.remainingFraction = remainingFraction;
      pool.firedMilestones = [];
      pool.lastAlertSentAt = null;
      pool.samples = appendSample(undefined, remainingFraction, '', nowMs);
      commitPool();
      return { cycleRolled: true, earlyReset: null };
    }

    // A pool that had no active window is starting its first cycle; stale milestones belong to no window.
    if (priorResetMs === null && nextResetMs !== null) {
      pool.resetTime = nextResetTime;
      pool.remainingFraction = remainingFraction;
      pool.firedMilestones = [];
      pool.lastAlertSentAt = null;
      pool.samples = appendSample(undefined, remainingFraction, nextResetTime, nowMs);
      commitPool();
      return { cycleRolled: true, earlyReset: null };
    }

    if (
      nextResetMs !== null &&
      priorResetMs !== null &&
      nextResetMs !== priorResetMs &&
      (nextResetMs < priorResetMs || nowMs >= priorResetMs)
    ) {
      pool.resetTime = nextResetTime;
      pool.remainingFraction = remainingFraction;
      pool.firedMilestones = [];
      pool.lastAlertSentAt = null;
      pool.samples = appendSample(undefined, remainingFraction, nextResetTime, nowMs);
      commitPool();
      return { cycleRolled: true, earlyReset };
    }

    if (nextResetMs !== null) {
      if (pool.samples && nextResetTime !== priorResetTime) {
        pool.samples = pool.samples.map((sample) => ({
          ...sample,
          resetTime: nextResetTime,
        }));
      }
      pool.resetTime = nextResetTime;
    }

    const advancedDeadline =
      nextResetMs !== null && priorResetMs !== null && nextResetMs > priorResetMs;

    // A refill with no new clock or a later deadline starts a cycle whose milestones are all unfired.
    // The cleanup follows the confirmed refill, not the notice: a deduped reset has already been told,
    // and keeping the dead cycle would stamp its samples with the next cycle's deadline.
    if (detected) {
      if (!nextResetTime) {
        pool.resetTime = '';
      }
      if (!nextResetTime || advancedDeadline) {
        pool.firedMilestones = [];
        pool.lastAlertSentAt = null;
      }
      pool.remainingFraction = remainingFraction;
      pool.samples = appendSample(undefined, remainingFraction, pool.resetTime, nowMs);
      commitPool();
      return { cycleRolled: false, earlyReset };
    }

    pool.remainingFraction = remainingFraction;
    pool.samples = appendSample(pool.samples, remainingFraction, effectiveResetTime, nowMs);
    commitPool();
    return { cycleRolled: false, earlyReset };
  }

  /** Counts a detected refill; reports whether the pool must keep its confirmed cycle. */
  private holdEarlyResetCandidate(poolId: string, previousResetTime: string): boolean {
    const pending = this.earlyResetCandidates.get(poolId);
    const count = pending?.previousResetTime === previousResetTime ? pending.count + 1 : 1;
    if (count >= EARLY_RESET_CONFIRMATIONS) {
      return false;
    }
    this.earlyResetCandidates.set(poolId, { previousResetTime, count });
    return true;
  }

  /** A pool the probe stopped reporting must not keep steering dispatch or the summary; an
   *  empty probe proves nothing, so losing every pool is never read as losing all of them. */
  reconcilePools(activePoolIds: Iterable<string>): string[] {
    const active = new Set<string>();
    for (const poolId of activePoolIds) active.add(upgradePoolGroupId(poolId));
    if (active.size === 0) return [];

    const counts = new Map(this.missingProbeCounts);
    const removed: string[] = [];
    for (const poolId of Object.keys(this.state.pools)) {
      if (active.has(poolId)) {
        counts.delete(poolId);
        continue;
      }
      // One short probe must not retire a pool: deleting it also wipes the milestone ledger,
      // and the next full probe would fire an already-delivered milestone all over again.
      const misses = (counts.get(poolId) ?? 0) + 1;
      if (misses < POOL_RETIREMENT_MISSES) {
        counts.set(poolId, misses);
        continue;
      }
      counts.delete(poolId);
      removed.push(poolId);
    }

    let nextPools: Record<string, PoolState> | null = null;
    if (removed.length > 0) {
      nextPools = { ...this.state.pools };
      for (const poolId of removed) delete nextPools[poolId];
    }

    let nextNotice: EarlyResetNotice | null | undefined;
    const notice = this.state.earlyResetNotice;
    if (removed.length > 0 && notice) {
      const retired = new Set(removed);
      const pools = notice.pools.filter((pool) => !retired.has(upgradePoolGroupId(pool.poolId)));
      if (pools.length !== notice.pools.length) {
        // A notice naming only retired pools has nothing left to show; clear it instead of
        // persisting an empty shell.
        nextNotice = pools.length > 0 ? { ...notice, pools } : null;
      }
    }

    for (const poolId of removed) this.store.deletePool(poolId);
    if (nextNotice !== undefined) this.store.writeEarlyResetNotice(nextNotice);

    this.missingProbeCounts.clear();
    for (const [poolId, misses] of counts) this.missingProbeCounts.set(poolId, misses);
    for (const poolId of removed) this.earlyResetCandidates.delete(poolId);
    if (nextPools) this.state.pools = nextPools;
    if (nextNotice !== undefined) this.state.earlyResetNotice = nextNotice;

    return removed;
  }

  recordEarlyResetNotice(
    pools: EarlyResetPool[],
    detectedAt: string = new Date().toISOString()
  ): EarlyResetNotice {
    const notice: EarlyResetNotice = { detectedAt, pools };
    this.store.writeEarlyResetNotice(notice);
    this.state.earlyResetNotice = notice;
    return JSON.parse(JSON.stringify(notice));
  }

  getEarlyResetNotice(): EarlyResetNotice | null {
    return this.state.earlyResetNotice ?? null;
  }

  dismissEarlyResetNotice(): boolean {
    if (!this.state.earlyResetNotice) return false;
    this.store.writeEarlyResetNotice(null);
    this.state.earlyResetNotice = null;
    return true;
  }

  isMilestoneFired(poolId: string, milestone: number | string): boolean {
    const pool = this.state.pools[poolId];
    if (!pool) return false;
    const key = normalizeMilestoneKey(milestone);
    const rawKey = String(milestone);
    return pool.firedMilestones.includes(key) || pool.firedMilestones.includes(rawKey);
  }

  recordMilestoneFired(
    poolId: string,
    milestone: number | string,
    alertTime: string = new Date().toISOString()
  ): void {
    const pool = this.ensurePool(poolId);
    const key = normalizeMilestoneKey(milestone);
    if (!pool.firedMilestones.includes(key)) {
      pool.firedMilestones.push(key);
    }
    pool.lastAlertSentAt = alertTime;
    this.store.insertMilestone(poolId, pool.resetTime, key, alertTime);
    this.store.setLastAlertSentAt(poolId, alertTime);
    this.state.pools[poolId] = pool;
  }

  recordSupersededMilestones(poolId: string, milestones: (number | string)[]): void {
    const existing = this.state.pools[poolId];
    if (!existing) return;
    const pool = clonePool(existing);
    let changed = false;
    for (const m of milestones) {
      const key = normalizeMilestoneKey(m);
      if (!pool.firedMilestones.includes(key)) {
        pool.firedMilestones.push(key);
        this.store.insertMilestone(poolId, pool.resetTime, key);
        changed = true;
      }
    }
    if (changed) this.state.pools[poolId] = pool;
  }

  recordDeliveredAlert(input: {
    poolId: string;
    resetTime: string;
    milestoneHours: number;
    headroomPercent?: number | null;
    channels?: Record<string, DeliveryChannelResult>;
    firedAt?: string;
  }): void {
    const pool = this.ensurePool(input.poolId, input.resetTime);
    const firedAt = input.firedAt ?? new Date().toISOString();
    const key = normalizeMilestoneKey(input.milestoneHours);

    this.store.recordDeliveredAlert({
      poolId: input.poolId,
      resetTime: input.resetTime,
      kind: 'milestone',
      milestoneHours: input.milestoneHours,
      headroomPercent: input.headroomPercent ?? null,
      channels: input.channels ?? {},
      firedAt,
    });

    if (!pool.firedMilestones.includes(key)) pool.firedMilestones.push(key);
    pool.lastAlertSentAt = firedAt;
    this.state.pools[input.poolId] = pool;
  }

  recordCycleAlert(input: {
    poolId: string;
    resetTime: string;
    kind: 'early_reset';
    headroomPercent?: number | null;
    channels?: Record<string, DeliveryChannelResult>;
    firedAt?: string;
    suppressed?: boolean;
  }): boolean {
    if (input.suppressed) {
      return this.store.recordSuppressedCycleAlert(input.poolId, input.resetTime, input.kind);
    }
    return this.store.recordAlertEvent({
      poolId: input.poolId,
      resetTime: input.resetTime,
      kind: input.kind,
      milestoneHours: null,
      headroomPercent: input.headroomPercent ?? null,
      channels: input.channels ?? {},
      firedAt: input.firedAt,
    });
  }

  hasEarlyResetAlert(poolId: string, resetTime: string): boolean {
    return this.store.hasCycleAlert(poolId, resetTime, 'early_reset');
  }

  listAlertEvents(options: ListAlertEventsOptions = {}): AlertEventPage {
    return this.store.listAlertEvents(options);
  }

  listPoolSamples(sinceIso: string): Record<string, BurnSample[]> {
    return this.store.listPoolSamples(sinceIso);
  }

  listEarlyResetEvents(sinceIso: string): Array<{
    id: number;
    poolId: string;
    firedAt: string;
    resetTime: string;
    headroomPercent: number | null;
  }> {
    return this.store.listEarlyResetEvents(sinceIso);
  }

  clearAlertEvents(): number {
    return this.store.clearAlertEvents();
  }

  getPoolState(poolId: string): SentryPoolState | undefined {
    return this.state.pools[poolId];
  }

  /** Returns a detached draft; callers commit it to state only after their store writes succeed. */
  private ensurePool(poolId: string, resetTime?: string): SentryPoolState {
    const existing = this.state.pools[poolId];
    if (existing) return clonePool(existing);
    const pool: SentryPoolState = {
      resetTime: resetTime ?? new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
      remainingFraction: 1,
      firedMilestones: [],
      lastAlertSentAt: null,
    };
    this.store.ensurePoolRow(poolId, pool.resetTime, pool.remainingFraction);
    return pool;
  }
}
