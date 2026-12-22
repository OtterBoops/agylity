import { STATUS_BUCKETS, type StatusBucketId } from '../statusLabels';

/** Abort is destructive and one keypress away from the arrow keys, so it needs a second press. */
export const ABORT_CONFIRM_WINDOW_MS = 3000;

export const CARD_GRID = 'grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3';

export const TASK_PAGE_SIZE = 100;
export const MAX_VISIBLE_TASKS = 500;
export const BULK_PAUSE_CHUNK = 200;
export const HIGHLIGHT_MS = 2500;
export const DESKTOP_TASKS_QUERY = '(min-width: 1024px)';

export const SECTION = 'mt-6 flex flex-col first:mt-0';

export const GITHUB_SYNC_UNCONFIGURED_HINT = 'No repository has GitHub issue sync configured.';

/** Mobile cards, active-run cards and desktop rows use different id prefixes; a deep link may land on any. */
export const taskCardElement = (taskId: string): HTMLElement | null =>
  document.getElementById(`task-row-${taskId}`) ??
  document.getElementById(`task-row-card-${taskId}`) ??
  document.getElementById(`active-run-${taskId}`);

export const taskFilterParams = (raw: string): { q?: string; taskNumber?: number } => {
  const term = raw.trim().replace(/^#/, '');
  if (!term) return {};
  const taskNumber = /^\d+$/.test(term) ? Number(term) : 0;
  return taskNumber > 0 ? { taskNumber } : { q: term };
};

/** Drops `?id=` (and any consumed `?tab=` / `?status=`) once handled. */
export const clearSearchId = (expectedId?: string): void => {
  try {
    const url = new URL(window.location.href);
    const current = url.searchParams.get('id');
    if (expectedId !== undefined && current !== expectedId) return;
    if (current === null && !url.searchParams.has('tab') && !url.searchParams.has('status')) return;
    url.searchParams.delete('id');
    url.searchParams.delete('tab');
    url.searchParams.delete('status');
    window.history.replaceState({}, '', url.toString());
  } catch {}
};

export const initialStatusBucket = (): StatusBucketId => {
  try {
    const raw = new URLSearchParams(window.location.search).get('status');
    if (raw && STATUS_BUCKETS.some((entry) => entry.id === raw)) {
      return raw as StatusBucketId;
    }
  } catch {}
  return 'all';
};

export const bucketStatusParam = (bucket: StatusBucketId): string | undefined => {
  const entry = STATUS_BUCKETS.find((candidate) => candidate.id === bucket);
  return entry?.statuses ? entry.statuses.join(',') : undefined;
};
