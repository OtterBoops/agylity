// Upstream reports an idle 100% pool as resetting at the Unix epoch. No window has started, so that
// timestamp carries no deadline and must never be formatted as a date or counted down.
const ISO_RESET_TIME_PREFIX = /^\d{4}-\d{2}-\d{2}T/;

export const resetTimeMs = (value?: string | null): number | null => {
  if (!value) return null;
  const text = value.trim();
  if (!ISO_RESET_TIME_PREFIX.test(text)) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return ms;
};

export const isValidResetTime = (value?: string | null): boolean => resetTimeMs(value) !== null;

/** The one spelling of "unset": an empty string, so a stored pool never holds an epoch placeholder. */
export const normalizeResetTime = (value?: string | null): string => {
  const ms = resetTimeMs(value);
  return ms === null ? '' : new Date(ms).toISOString();
};

const RESET_CYCLE_TOLERANCE_MS = 2 * 60_000;

/**
 * Two ISO reset deadlines within 2 minutes refer to the same quota cycle, smoothing ACP's
 * minute-granularity timestamps and upstream :59 -> :00 clock wobble without colliding 5h/weekly windows.
 */
export const sameResetCycle = (a?: string | null, b?: string | null): boolean => {
  const aMs = resetTimeMs(a);
  const bMs = resetTimeMs(b);
  if (aMs !== null && bMs !== null) {
    return Math.abs(aMs - bMs) <= RESET_CYCLE_TOLERANCE_MS;
  }
  return Boolean(a && b && a.trim() === b.trim());
};
