import type { DatabaseSync } from 'node:sqlite';
import type {
  AlertEvent,
  AlertEventPage,
  BurnSample,
  DeliveryChannelResult,
  EarlyResetNotice,
  SentryPoolState,
} from '../shared/contracts.js';
import { logger } from '../logs/logger.js';

// Alert history and pool state are wire payloads, so their shapes come from the shared contracts.
export type { AlertEvent, AlertEventPage };

// Every write is durable when the mutation returns, so the in-memory state in `state.ts` is a read
// model, not the source of truth; the DDL is rendered from column specs so a migration cannot drift.

export const SAMPLE_HISTORY_LIMIT = 24;
export const SAMPLE_HISTORY_RETENTION_DAYS = 14;
const ALERT_EVENT_RETENTION_ROWS = 2000;
const ALERT_EVENT_RETENTION_DAYS = 90;

type AlertEventKind = 'milestone' | 'early_reset';

export interface RecordAlertEventInput {
  poolId: string;
  resetTime: string;
  kind: AlertEventKind;
  milestoneHours?: number | null;
  headroomPercent?: number | null;
  firedAt?: string;
  channels?: Record<string, DeliveryChannelResult>;
}

export interface ListAlertEventsOptions {
  limit?: number;
  before?: string | null;
  poolId?: string | null;
  kind?: string | null;
}

const ALERTS_CLEARED_MAX_ID_KEY = 'alerts_cleared_max_id';
const LAST_REMAINING_CREDITS_KEY = 'last_remaining_credits';
const SUPPRESSED_CYCLE_ALERT_PREFIX = 'suppressed-cycle-alert:';

interface StoredProbe {
  lastProbeAt?: string;
  lastProbeSource?: string;
  authRequired?: boolean;
  authErrorMessage?: string;
}

const MAX_ALERT_EVENT_LIMIT = 200;
const DEFAULT_ALERT_EVENT_LIMIT = 50;

const parseJsonObject = <T>(raw: unknown, fallback: T): T => {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
};

const log = logger.child('sentry:store');

const retentionCutoff = (days: number): string =>
  new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class SentryStore {
  private readonly db: DatabaseSync;
  private depth = 0;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private inTransaction<T>(fn: () => T): T {
    // A savepoint, not BEGIN: the daemon shares this connection with the task queue, so a sentry
    // write may land inside a queue transaction. Release of the outermost savepoint commits it.
    const savepoint = `sentry_sp_${this.depth}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    this.depth++;
    try {
      const result = fn();
      this.db.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO ${savepoint}`);
        this.db.exec(`RELEASE ${savepoint}`);
      } catch {}
      throw err;
    } finally {
      this.depth--;
    }
  }

  public readProbe(): StoredProbe {
    const rows = this.db.prepare('SELECT k, v FROM probe_state').all() as Array<{
      k?: string;
      v?: string | null;
    }>;
    const map = new Map<string, string>();
    for (const row of rows) {
      if (row.k !== undefined && row.v !== null && row.v !== undefined) map.set(row.k, row.v);
    }
    const probe: StoredProbe = {};
    if (map.has('lastProbeAt')) probe.lastProbeAt = map.get('lastProbeAt');
    if (map.has('lastProbeSource')) probe.lastProbeSource = map.get('lastProbeSource');
    if (map.has('authRequired')) probe.authRequired = map.get('authRequired') === '1';
    if (map.has('authErrorMessage')) probe.authErrorMessage = map.get('authErrorMessage');
    return probe;
  }

  public readLastRemainingCredits(): number | null {
    const row = this.db
      .prepare('SELECT v FROM probe_state WHERE k = ?')
      .get(LAST_REMAINING_CREDITS_KEY) as { v?: string | null } | undefined;
    if (row?.v === undefined || row?.v === null || row.v.trim() === '') return null;
    const parsed = Number(row.v);
    return Number.isFinite(parsed) ? parsed : null;
  }

  public writeLastRemainingCredits(credits: number | null): void {
    if (credits === null || !Number.isFinite(credits)) {
      this.db.prepare('DELETE FROM probe_state WHERE k = ?').run(LAST_REMAINING_CREDITS_KEY);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO probe_state (k, v) VALUES (?, ?)
         ON CONFLICT(k) DO UPDATE SET v = excluded.v`
      )
      .run(LAST_REMAINING_CREDITS_KEY, String(credits));
  }

  public readPools(): Record<string, SentryPoolState> {
    const poolRows = this.db.prepare('SELECT * FROM pool_state').all() as Array<
      Record<string, any>
    >;
    if (poolRows.length === 0) return {};

    const milestoneRows = this.db
      .prepare('SELECT * FROM pool_milestones ORDER BY fired_at ASC')
      .all() as Array<Record<string, any>>;
    const sampleRows = this.db.prepare('SELECT * FROM pool_samples ORDER BY at ASC').all() as Array<
      Record<string, any>
    >;

    const milestonesByPool = new Map<string, string[]>();
    for (const row of milestoneRows) {
      const poolId = String(row.pool_id);
      const pool = poolRows.find((p) => String(p.pool_id) === poolId);
      if (!pool || String(pool.reset_time) !== String(row.reset_time)) continue;
      const key = normalizeMilestoneKey(row.milestone_hours);
      const list = milestonesByPool.get(poolId) ?? [];
      if (!list.includes(key)) list.push(key);
      milestonesByPool.set(poolId, list);
    }

    const samplesByPool = new Map<string, SentryPoolState['samples']>();
    for (const row of sampleRows) {
      const poolId = String(row.pool_id);
      const list = samplesByPool.get(poolId) ?? [];
      list.push({
        at: String(row.at),
        remainingFraction: Number(row.remaining_fraction),
        resetTime: String(row.reset_time),
      });
      samplesByPool.set(poolId, list);
    }

    const pools: Record<string, SentryPoolState> = {};
    for (const row of poolRows) {
      const poolId = String(row.pool_id);
      const samples = samplesByPool.get(poolId) ?? [];
      pools[poolId] = {
        resetTime: String(row.reset_time),
        remainingFraction: Number(row.remaining_fraction),
        firedMilestones: milestonesByPool.get(poolId) ?? [],
        lastAlertSentAt: row.last_alert_sent_at ? String(row.last_alert_sent_at) : null,
        ...(samples.length > 0 ? { samples } : {}),
      };
    }
    return pools;
  }

  public readEarlyResetNotice(): EarlyResetNotice | null {
    const row = this.db.prepare('SELECT * FROM early_reset_notice WHERE id = 1').get() as
      Record<string, any> | undefined;
    if (!row) return null;
    let pools: EarlyResetNotice['pools'] = [];
    try {
      const parsed = JSON.parse(String(row.pools_json));
      if (Array.isArray(parsed)) pools = parsed as EarlyResetNotice['pools'];
    } catch (err: unknown) {
      log.warn('Failed to parse early reset notice pools_json: %s', errorMessage(err));
    }
    return { detectedAt: String(row.detected_at), pools };
  }

  public isEmpty(): boolean {
    const pool = this.db.prepare('SELECT COUNT(*) AS c FROM pool_state').get() as
      { c?: number } | undefined;
    if (Number(pool?.c ?? 0) > 0) return false;
    const probe = this.db.prepare('SELECT COUNT(*) AS c FROM probe_state').get() as
      { c?: number } | undefined;
    return Number(probe?.c ?? 0) === 0;
  }

  public writeProbe(probe: StoredProbe): void {
    const upsert = this.db.prepare(
      `INSERT INTO probe_state (k, v) VALUES (?, ?)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v`
    );
    this.inTransaction(() => {
      if (probe.lastProbeAt !== undefined) upsert.run('lastProbeAt', probe.lastProbeAt);
      if (probe.lastProbeSource !== undefined) {
        upsert.run('lastProbeSource', probe.lastProbeSource);
      }
      if (probe.authRequired !== undefined) {
        upsert.run('authRequired', probe.authRequired ? '1' : '0');
      }
      upsert.run('authErrorMessage', probe.authErrorMessage ?? null);
    });
  }

  public writePool(poolId: string, pool: SentryPoolState, nowMs: number = Date.now()): void {
    const now = new Date(nowMs).toISOString();
    this.inTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO pool_state (pool_id, reset_time, remaining_fraction, last_alert_sent_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(pool_id) DO UPDATE SET
             reset_time = excluded.reset_time,
             remaining_fraction = excluded.remaining_fraction,
             last_alert_sent_at = excluded.last_alert_sent_at,
             updated_at = excluded.updated_at`
        )
        .run(poolId, pool.resetTime, pool.remainingFraction, pool.lastAlertSentAt ?? null, now);

      const insertSample = this.db.prepare(
        'INSERT OR REPLACE INTO pool_samples (pool_id, at, remaining_fraction, reset_time) VALUES (?, ?, ?, ?)'
      );
      for (const sample of pool.samples ?? []) {
        insertSample.run(poolId, sample.at, sample.remainingFraction, sample.resetTime);
      }
      this.trimSamples(poolId, nowMs);

      // The in-memory ledger is the truth for the live cycle: a roll retires milestones, so their rows go.
      this.db
        .prepare('DELETE FROM pool_milestones WHERE pool_id = ? AND reset_time = ?')
        .run(poolId, pool.resetTime);

      const insertMilestone = this.db.prepare(
        `INSERT OR IGNORE INTO pool_milestones (pool_id, reset_time, milestone_hours, fired_at)
         VALUES (?, ?, ?, ?)`
      );
      for (const milestone of pool.firedMilestones) {
        insertMilestone.run(poolId, pool.resetTime, milestoneToColumn(milestone), now);
      }
      this.pruneRetiredMilestones(poolId, pool.resetTime);
    });
  }

  public insertMilestone(
    poolId: string,
    resetTime: string,
    milestone: number | string,
    firedAt: string = new Date().toISOString()
  ): void {
    this.inTransaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO pool_milestones (pool_id, reset_time, milestone_hours, fired_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(poolId, resetTime, milestoneToColumn(milestone), firedAt);
    });
  }

  public setLastAlertSentAt(poolId: string, at: string | null): void {
    this.db
      .prepare('UPDATE pool_state SET last_alert_sent_at = ?, updated_at = ? WHERE pool_id = ?')
      .run(at, new Date().toISOString(), poolId);
  }

  public ensurePoolRow(poolId: string, resetTime: string, remainingFraction: number): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO pool_state (pool_id, reset_time, remaining_fraction, last_alert_sent_at, updated_at)
         VALUES (?, ?, ?, NULL, ?)`
      )
      .run(poolId, resetTime, remainingFraction, new Date().toISOString());
  }

  public deletePool(poolId: string): void {
    this.inTransaction(() => {
      for (const table of ['pool_state', 'pool_milestones', 'pool_samples']) {
        this.db.prepare(`DELETE FROM ${table} WHERE pool_id = ?`).run(poolId);
      }
    });
  }

  public writeEarlyResetNotice(notice: EarlyResetNotice | null): void {
    if (!notice) {
      this.db.prepare('DELETE FROM early_reset_notice WHERE id = 1').run();
      return;
    }
    this.db
      .prepare(
        `INSERT INTO early_reset_notice (id, detected_at, pools_json) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           detected_at = excluded.detected_at,
           pools_json = excluded.pools_json`
      )
      .run(notice.detectedAt, JSON.stringify(notice.pools));
  }

  public recordDeliveredAlert(input: RecordAlertEventInput): void {
    const firedAt = input.firedAt ?? new Date().toISOString();
    this.inTransaction(() => {
      this.insertAlertEventRow({ ...input, firedAt });
      this.ensurePoolRow(input.poolId, input.resetTime, 1);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO pool_milestones (pool_id, reset_time, milestone_hours, fired_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(input.poolId, input.resetTime, milestoneToColumn(input.milestoneHours ?? 0), firedAt);
      this.setLastAlertSentAt(input.poolId, firedAt);
      this.pruneAlertEvents();
    });
  }

  public recordAlertEvent(input: RecordAlertEventInput): boolean {
    const firedAt = input.firedAt ?? new Date().toISOString();
    return this.inTransaction(() => {
      const inserted = this.insertAlertEventRow({ ...input, firedAt });
      this.pruneAlertEvents();
      return inserted;
    });
  }

  private suppressedCycleAlertKey(poolId: string, resetTime: string, kind: AlertEventKind): string {
    return `${SUPPRESSED_CYCLE_ALERT_PREFIX}${poolId}:${resetTime}:${kind}`;
  }

  /** A policy-suppressed cycle keeps its dedupe marker outside alert history. */
  public recordSuppressedCycleAlert(
    poolId: string,
    resetTime: string,
    kind: AlertEventKind,
    firedAt: string = new Date().toISOString(),
    cooldownMs?: number
  ): boolean {
    return this.inTransaction(() => {
      const firedAtMs = Date.parse(firedAt);
      if (
        cooldownMs !== undefined &&
        Number.isFinite(firedAtMs) &&
        this.hasCycleAlert(poolId, resetTime, kind, { nowMs: firedAtMs, cooldownMs })
      ) {
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO probe_state (k, v) VALUES (?, ?)
           ON CONFLICT(k) DO UPDATE SET v = excluded.v`
        )
        .run(this.suppressedCycleAlertKey(poolId, resetTime, kind), firedAt);
      return true;
    });
  }

  public getLatestCycleAlertTimestamp(
    poolId: string,
    resetTime: string,
    kind: AlertEventKind
  ): string | null {
    const eventRow = this.db
      .prepare(
        `SELECT fired_at FROM alert_events
         WHERE pool_id = ? AND reset_time = ? AND kind = ? AND milestone_hours IS NULL
         ORDER BY fired_at DESC, id DESC
         LIMIT 1`
      )
      .get(poolId, resetTime, kind) as { fired_at?: string } | undefined;
    const suppressedRow = this.db
      .prepare('SELECT v FROM probe_state WHERE k = ?')
      .get(this.suppressedCycleAlertKey(poolId, resetTime, kind)) as { v?: string } | undefined;

    const eventAt = eventRow?.fired_at ?? null;
    const suppressedAt = suppressedRow?.v ?? null;
    if (!eventAt) return suppressedAt;
    if (!suppressedAt) return eventAt;
    const eventMs = Date.parse(eventAt);
    const suppressedMs = Date.parse(suppressedAt);
    if (Number.isFinite(eventMs) && Number.isFinite(suppressedMs)) {
      return eventMs >= suppressedMs ? eventAt : suppressedAt;
    }
    return eventAt >= suppressedAt ? eventAt : suppressedAt;
  }

  public hasCycleAlert(
    poolId: string,
    resetTime: string,
    kind: AlertEventKind,
    options?: { nowMs?: number; cooldownMs?: number }
  ): boolean {
    // A cycle event is the alert_events row whose milestone is NULL; policy-suppressed cycles hold
    // only the probe_state marker so alert history stays clean.
    const latest = this.getLatestCycleAlertTimestamp(poolId, resetTime, kind);
    if (!latest) return false;
    if (options?.cooldownMs === undefined) return true;
    const latestMs = Date.parse(latest);
    if (!Number.isFinite(latestMs)) return true;
    const nowMs = options.nowMs ?? Date.now();
    return nowMs - latestMs < options.cooldownMs;
  }

  private insertAlertEventRow(input: RecordAlertEventInput): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO alert_events
           (pool_id, reset_time, kind, milestone_hours, headroom_percent, fired_at, channels_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.poolId,
        input.resetTime,
        input.kind,
        input.milestoneHours === null || input.milestoneHours === undefined
          ? null
          : milestoneToColumn(input.milestoneHours),
        input.headroomPercent === null || input.headroomPercent === undefined
          ? null
          : input.headroomPercent,
        input.firedAt ?? new Date().toISOString(),
        JSON.stringify(input.channels ?? {})
      );
    return Number(result.changes) > 0;
  }

  public replaceAll(
    probe: StoredProbe,
    pools: Record<string, SentryPoolState>,
    notice: EarlyResetNotice | null
  ): void {
    this.inTransaction(() => {
      this.db.exec('DELETE FROM pool_state');
      this.db.exec('DELETE FROM pool_milestones');
      this.db.exec('DELETE FROM pool_samples');
      // Preserve the cleared-history watermark, last credit balance and suppressed cycle markers across full replacements.
      this.db
        .prepare('DELETE FROM probe_state WHERE k NOT IN (?, ?) AND substr(k, 1, ?) != ?')
        .run(
          ALERTS_CLEARED_MAX_ID_KEY,
          LAST_REMAINING_CREDITS_KEY,
          SUPPRESSED_CYCLE_ALERT_PREFIX.length,
          SUPPRESSED_CYCLE_ALERT_PREFIX
        );
      this.db.exec('DELETE FROM early_reset_notice');
      this.writeProbe(probe);
      for (const [poolId, pool] of Object.entries(pools)) {
        this.writePool(poolId, pool);
      }
      this.writeEarlyResetNotice(notice);
    });
  }

  private trimSamples(poolId: string, nowMs: number = Date.now()): void {
    const cutoff = new Date(nowMs - SAMPLE_HISTORY_RETENTION_DAYS * 24 * 3600 * 1000).toISOString();
    this.db.prepare('DELETE FROM pool_samples WHERE pool_id = ? AND at < ?').run(poolId, cutoff);
  }

  public listPoolSamples(sinceIso: string): Record<string, BurnSample[]> {
    const rows = this.db
      .prepare(
        'SELECT pool_id, at, remaining_fraction, reset_time FROM pool_samples WHERE at >= ? ORDER BY at ASC'
      )
      .all(sinceIso) as Array<Record<string, any>>;
    const byPool: Record<string, BurnSample[]> = {};
    for (const row of rows) {
      const poolId = String(row.pool_id);
      const list = byPool[poolId] ?? [];
      list.push({
        at: String(row.at),
        remainingFraction: Number(row.remaining_fraction),
        resetTime: String(row.reset_time),
      });
      byPool[poolId] = list;
    }
    return byPool;
  }

  public listEarlyResetEvents(sinceIso: string): Array<{
    id: number;
    poolId: string;
    firedAt: string;
    resetTime: string;
    headroomPercent: number | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, pool_id, fired_at, reset_time, headroom_percent
         FROM alert_events
         WHERE kind = 'early_reset' AND fired_at >= ?
         ORDER BY fired_at ASC, id ASC`
      )
      .all(sinceIso) as Array<Record<string, any>>;
    return rows.map((row) => ({
      id: Number(row.id),
      poolId: String(row.pool_id),
      firedAt: String(row.fired_at),
      resetTime: String(row.reset_time),
      headroomPercent:
        row.headroom_percent === null || row.headroom_percent === undefined
          ? null
          : Number(row.headroom_percent),
    }));
  }

  private pruneRetiredMilestones(poolId: string, currentResetTime: string): void {
    const cutoff = retentionCutoff(ALERT_EVENT_RETENTION_DAYS);
    this.db
      .prepare('DELETE FROM pool_milestones WHERE pool_id = ? AND reset_time <> ? AND fired_at < ?')
      .run(poolId, currentResetTime, cutoff);
  }

  private pruneAlertEvents(): void {
    const cutoff = retentionCutoff(ALERT_EVENT_RETENTION_DAYS);
    this.db
      .prepare(
        `DELETE FROM alert_events
         WHERE fired_at < ?
           AND id NOT IN (
             SELECT id FROM alert_events ORDER BY fired_at DESC, id DESC LIMIT ?
           )`
      )
      .run(cutoff, ALERT_EVENT_RETENTION_ROWS);
  }

  private getAlertsClearedMaxId(): number {
    const row = this.db
      .prepare('SELECT v FROM probe_state WHERE k = ?')
      .get(ALERTS_CLEARED_MAX_ID_KEY) as { v?: string } | undefined;
    const parsed = Number(row?.v ?? 0);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  }

  public clearAlertEvents(): number {
    return this.inTransaction(() => {
      const prevMaxId = this.getAlertsClearedMaxId();
      const stats = this.db
        .prepare(
          'SELECT COALESCE(MAX(id), 0) AS maxId, COUNT(*) AS visible FROM alert_events WHERE id > ?'
        )
        .get(prevMaxId) as { maxId?: number; visible?: number } | undefined;
      const maxId = Number(stats?.maxId ?? 0);
      const visible = Number(stats?.visible ?? 0);
      if (maxId > prevMaxId) {
        this.db
          .prepare(
            `INSERT INTO probe_state (k, v) VALUES (?, ?)
             ON CONFLICT(k) DO UPDATE SET v = excluded.v`
          )
          .run(ALERTS_CLEARED_MAX_ID_KEY, String(maxId));
      }
      return visible;
    });
  }

  public listAlertEvents(options: ListAlertEventsOptions = {}): AlertEventPage {
    const requested = options.limit ?? DEFAULT_ALERT_EVENT_LIMIT;
    const limit = Math.min(
      Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_ALERT_EVENT_LIMIT),
      MAX_ALERT_EVENT_LIMIT
    );

    const conditions: string[] = [];
    const params: any[] = [];
    const clearedMaxId = this.getAlertsClearedMaxId();
    if (clearedMaxId > 0) {
      conditions.push('id > ?');
      params.push(clearedMaxId);
    }
    if (options.poolId) {
      conditions.push('pool_id = ?');
      params.push(options.poolId);
    }
    if (options.kind) {
      conditions.push('kind = ?');
      params.push(options.kind);
    }

    const cursor = parseCursor(options.before ?? null);
    if (cursor !== null && cursor.id !== null) {
      conditions.push('(fired_at < ? OR (fired_at = ? AND id < ?))');
      params.push(cursor.firedAt, cursor.firedAt, cursor.id);
    } else if (cursor !== null) {
      conditions.push('fired_at < ?');
      params.push(cursor.firedAt);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit + 1);

    const rows = this.db
      .prepare(`SELECT * FROM alert_events ${where} ORDER BY fired_at DESC, id DESC LIMIT ?`)
      .all(...params) as Array<Record<string, any>>;

    const hasMore = rows.length > limit;
    const events = rows.slice(0, limit).map((row) => this.mapAlertEvent(row));
    const last = events[events.length - 1];
    return {
      events,
      nextBefore: hasMore && last ? `${last.firedAt}|${last.id}` : null,
    };
  }

  private mapAlertEvent(row: Record<string, any>): AlertEvent {
    return {
      id: Number(row.id),
      firedAt: String(row.fired_at),
      poolId: String(row.pool_id),
      kind: String(row.kind),
      milestoneHours:
        row.milestone_hours === null || row.milestone_hours === undefined
          ? null
          : Number(row.milestone_hours),
      headroomPercent:
        row.headroom_percent === null || row.headroom_percent === undefined
          ? null
          : Number(row.headroom_percent),
      resetTime: String(row.reset_time),
      channels: parseJsonObject<Record<string, DeliveryChannelResult>>(row.channels_json, {}),
    };
  }
}

interface AlertEventCursor {
  firedAt: string;
  id: number | null;
}

const parseCursor = (raw: string | null): AlertEventCursor | null => {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const separator = trimmed.lastIndexOf('|');
  if (separator === -1) return { firedAt: trimmed, id: null };
  const firedAt = trimmed.slice(0, separator).trim();
  const id = Number(trimmed.slice(separator + 1));
  if (firedAt === '' || !Number.isFinite(id)) return { firedAt: trimmed, id: null };
  return { firedAt, id };
};

const milestoneToColumn = (milestone: number | string): number | string => {
  const normalized = String(milestone).trim().toLowerCase();
  const withoutSuffix = normalized.endsWith('h') ? normalized.slice(0, -1) : normalized;
  const numeric = Number(withoutSuffix);
  return Number.isFinite(numeric) ? numeric : normalized;
};

export const normalizeMilestoneKey = (milestone: number | string): string => {
  const s = String(milestone).trim().toLowerCase();
  return s.endsWith('h') ? s : `${s}h`;
};
