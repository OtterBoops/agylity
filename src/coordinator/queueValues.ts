import {
  PR_POLICY_VALUES,
  ROUTINE_REPO_STRATEGY_VALUES,
  type CascadeHop,
  type PrPolicy,
  type RoutinePrMode,
  type RoutineRepoStrategy,
  type RoutineTriggerMode,
  type TrackedPrCiState,
  type TrackedPrMergeable,
  type TrackedPrState,
} from '../shared/contracts.js';
import { tailWindow } from '../shared/text.js';
import { DEFAULT_DISPATCH_MODEL } from '../shared/models.js';
import { readJsonColumn } from '../storage/json.js';
import { BacklogStatusSchema, normalizeCascade, type BacklogStatus } from './models.js';

export const OUTPUT_CAP = 512 * 1024;

/** Keeps the tail, which is where a failure explains itself, and says how much was dropped. */
export const capOutput = (text: string, cap: number = OUTPUT_CAP): string => {
  if (text.length <= cap) return text;
  const kept = tailWindow(text, cap);
  return `[truncated ${text.length - kept.length} characters]\n${kept}`;
};

export const coerceCascade = (value: unknown, fallbackModel?: string): CascadeHop[] =>
  normalizeCascade(value, fallbackModel ?? DEFAULT_DISPATCH_MODEL);

export const coerceNumber = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

export const floorOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) ? Math.floor(value) : fallback;

// Attempt bookkeeping is a domain invariant, not a caller's choice: a row may never carry a negative
// number of spent attempts or fewer than one allowed attempt.
export const coerceAttempts = (value: unknown, fallback: number, minimum: number): number =>
  Math.max(minimum, Math.trunc(coerceNumber(value, fallback)));

// The scheduler only selects attempt_count < max_attempts, so a refund at the cap must settle terminal.
export const settleStatusForAttempts = (
  attemptCount: number,
  maxAttempts: number
): BacklogStatus => (attemptCount >= maxAttempts ? 'failed' : 'pending');

export const coerceIssueNumber = (value: unknown, fallback: number | null): number | null => {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  return fallback;
};

export const bitFlag = (value: boolean): 0 | 1 => (value ? 1 : 0);

export const patchFlag = (value: unknown, fallback: boolean): 0 | 1 =>
  bitFlag(typeof value === 'boolean' ? value : fallback);

const PR_POLICY_SET: ReadonlySet<string> = new Set(PR_POLICY_VALUES);

// An unrecognised policy string must never be stored, or it would read as "no restriction".
export const coercePrPolicy = (value: unknown): PrPolicy | undefined =>
  typeof value === 'string' && PR_POLICY_SET.has(value) ? (value as PrPolicy) : undefined;

export const coerceStoredPrPolicy = (value: unknown): PrPolicy | undefined =>
  value ? (value === 'inherit' ? undefined : (value as PrPolicy)) : undefined;

export const coerceTriggerMode = (
  value: unknown,
  fallback: RoutineTriggerMode
): RoutineTriggerMode => (value === 'on_reset' || value === 'pre_reset' ? value : fallback);

export const coercePrMode = (value: unknown, fallback: RoutinePrMode): RoutinePrMode =>
  value === 'rolling' || value === 'per_run' ? value : fallback;

export const coerceTrackedPrState = (value: unknown): TrackedPrState =>
  value === 'merged' || value === 'closed' ? value : 'open';

export const coerceTrackedPrMergeable = (value: unknown): TrackedPrMergeable =>
  value === 'MERGEABLE' || value === 'CONFLICTING' ? value : 'UNKNOWN';

export const coerceTrackedPrCiState = (value: unknown): TrackedPrCiState =>
  value === 'passing' || value === 'failing' || value === 'pending' ? value : 'unknown';

const REPO_STRATEGY_SET: ReadonlySet<string> = new Set(ROUTINE_REPO_STRATEGY_VALUES);

// An unknown strategy would have to guess how many runs to spawn, so it falls back to the
// single-target default the schema declares.
export const coerceRepoStrategy = (
  value: unknown,
  fallback: RoutineRepoStrategy
): RoutineRepoStrategy =>
  typeof value === 'string' && REPO_STRATEGY_SET.has(value)
    ? (value as RoutineRepoStrategy)
    : fallback;

// Order is the caller's; duplicates and blanks are not, because the first entry becomes
// `repository_id` and every later reader resolves the target from there.
export const coerceRepositoryIds = (value: unknown, fallback: readonly string[] = []): string[] => {
  const entries = Array.isArray(value) ? value : fallback;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const id = entry.trim();
    if (id === '') continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
  }
  return ids;
};

export const parseRepositoryIds = (raw: unknown, repositoryId: string): string[] => {
  const stored = coerceRepositoryIds(readJsonColumn<unknown>(raw, []));
  if (stored.length > 0) return stored;
  const fallback = repositoryId.trim();
  return fallback === '' ? [] : [fallback];
};

export const coerceBacklogStatus = (value: unknown, fallback: BacklogStatus): BacklogStatus => {
  if (value === undefined) return fallback;
  const parsed = BacklogStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
};

// An explicit null clears the column; an omitted key keeps it, so the two must not collapse.
export const coerceNullableString = (value: unknown, fallback: string | null): string | null => {
  if (value === null) return null;
  return typeof value === 'string' ? value : fallback;
};

export const coerceTrimmedString = (value: unknown, fallback: string): string => {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed === '' ? fallback : trimmed;
};

export const coerceNonNegativeInt = (value: unknown, fallback: number): number =>
  Math.max(0, Math.trunc(coerceNumber(value, fallback)));

export const numberOrUndefined = (value: unknown): number | undefined =>
  value !== null && value !== undefined ? Number(value) : undefined;

export const optionalString = (value: unknown): string | undefined =>
  value ? String(value) : undefined;

// `q` is a LIKE term: `%%` would match every row and a stray `_` would silently widen a wildcard,
// so the three metacharacters are escaped.
export const escapeLikeTerm = (term: string): string =>
  term.replace(/[\\%_]/g, (char) => `\\${char}`);

const parseJsonString = (raw: unknown): { parsed: unknown } | undefined => {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  try {
    return { parsed: JSON.parse(raw) };
  } catch {
    return undefined;
  }
};

export const parseIssueUrls = (raw: unknown): string[] | undefined => {
  const result = parseJsonString(raw);
  if (!result || !Array.isArray(result.parsed)) return undefined;
  const urls = result.parsed.filter(
    (entry): entry is string => typeof entry === 'string' && entry !== ''
  );
  return urls.length > 0 ? urls : undefined;
};

export const coerceBlockedBy = (value: unknown, fallback: readonly number[] = []): number[] => {
  if (!Array.isArray(value)) return [...fallback];
  const numbers = new Set<number>();
  for (const entry of value) {
    if (typeof entry === 'number' && Number.isInteger(entry) && entry > 0) {
      numbers.add(entry);
    }
  }
  return Array.from(numbers).sort((a, b) => a - b);
};

export const parseBlockedBy = (raw: unknown): number[] =>
  coerceBlockedBy(readJsonColumn<unknown>(raw, []));

export const parseCycleMap = (raw: unknown): Record<string, string> => {
  const result = parseJsonString(raw);
  if (!result) return {};
  const parsed = result.parsed;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const map: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'string' && value.trim() !== '') {
      map[key] = value;
    }
  }
  return map;
};
