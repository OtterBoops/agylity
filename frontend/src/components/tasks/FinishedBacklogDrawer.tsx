import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { faExternalLinkAlt, faTimes, faTrash } from '@fortawesome/free-solid-svg-icons';
import type { BacklogStatus, BacklogTaskRecord } from '../../types';
import {
  type BacklogPage,
  clearFinishedBacklog,
  deleteBacklogTask,
  getBacklogPage,
  getBacklogTask,
} from '../../api';
import { isHttpUrl } from '../../../../src/shared/urls.ts';
import { toneBadgeClass } from '../../utils/status';
import { pushErrorToast, pushToast } from '../../state/toastStore';
import { Icon } from '../Icon';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { STATUS_PILL_CLASS } from './badges';
import { githubIssueLabel } from './executionRow';

const PAGE = 100;
const SEARCH_DEBOUNCE_MS = 250;
const HIGHLIGHT_MS = 2500;

// Every row here is completed or canceled; the scope filter never yields a failed one.
const finishedStatusClass = (status: BacklogStatus): string =>
  status === 'completed' ? toneBadgeClass('good') : toneBadgeClass('neutral');

const appendRows = (prev: BacklogTaskRecord[], page: BacklogPage): BacklogTaskRecord[] => [
  ...prev,
  ...page.tasks.filter((item) => !prev.some((row) => row.id === item.id)),
];

interface FinishedBacklogDrawerProps {
  onClose: () => void;
  initialFocusId?: string | null;
  repositoryLabel?: (repositoryId: string) => string;
  onCountChange?: (finishedCount: number | null) => void;
}

export const FinishedBacklogDrawer = ({
  onClose,
  initialFocusId,
  repositoryLabel,
  onCountChange,
}: FinishedBacklogDrawerProps) => {
  const [rows, setRows] = useState<BacklogTaskRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [query, setQuery] = useState('');
  const [term, setTerm] = useState('');
  const [clearArmed, setClearArmed] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);

  // The parent re-renders this drawer with fresh inline callbacks every poll; held by ref, they
  // cannot restart the fetch they are notified from.
  const countChange = useRef(onCountChange);
  countChange.current = onCountChange;
  const request = useRef(0);
  const focused = useRef<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setTerm(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const loadPage = useCallback(
    async (offset: number, append: boolean) => {
      const ticket = ++request.current;
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        const page = await getBacklogPage({
          scope: 'finished',
          limit: PAGE,
          offset,
          q: term || undefined,
        });
        if (ticket !== request.current) return;
        countChange.current?.(page.finishedCount);
        setHasMore(page.tasks.length === PAGE);
        setRows((prev) => (append ? appendRows(prev, page) : page.tasks));
        setError(null);
      } catch (err: any) {
        if (ticket !== request.current) return;
        setError(err?.message || String(err));
      } finally {
        if (ticket === request.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [term]
  );

  useEffect(() => {
    void loadPage(0, false);
  }, [loadPage]);

  useEffect(() => {
    if (!highlightId) return;
    const timer = setTimeout(() => setHighlightId(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [highlightId]);

  const revealRow = useCallback((id: string) => {
    requestAnimationFrame(() => {
      document.getElementById(`finished-row-${id}`)?.scrollIntoView({ block: 'center' });
    });
    setHighlightId(id);
  }, []);

  useEffect(() => {
    if (!initialFocusId || loading || focused.current === initialFocusId) return;
    focused.current = initialFocusId;
    if (rows.some((item) => item.id === initialFocusId)) {
      revealRow(initialFocusId);
      return;
    }
    void getBacklogTask(initialFocusId)
      .then((row) => {
        if (row.status !== 'completed' && row.status !== 'canceled') return;
        setRows((prev) => (prev.some((item) => item.id === row.id) ? prev : [row, ...prev]));
        revealRow(row.id);
      })
      .catch(() => {
        // A linked row that no longer exists cannot be shown; the list below it is still valid.
      });
  }, [initialFocusId, loading, rows, revealRow]);

  const handleDelete = async (id: string) => {
    if (deletingId) return;
    setDeletingId(id);
    try {
      await deleteBacklogTask(id);
      setRows((prev) => prev.filter((item) => item.id !== id));
    } catch (err: any) {
      pushErrorToast('Could not delete finished item', err?.message || String(err));
    } finally {
      setDeletingId(null);
    }
  };

  const handleClear = async () => {
    if (!clearArmed) {
      setClearArmed(true);
      return;
    }
    setClearing(true);
    try {
      const res = await clearFinishedBacklog();
      pushToast({
        tone: 'success',
        title: `Cleared ${res.deleted} finished backlog item(s)`,
      });
      // A row whose run is still live survives the clear, so the refetch decides the count.
      await loadPage(0, false);
      setClearArmed(false);
    } catch (err: any) {
      setClearArmed(false);
      pushErrorToast('Could not clear finished backlog', err?.message || String(err));
    } finally {
      setClearing(false);
    }
  };

  const repoLabel = (repositoryId: string): string =>
    repositoryLabel ? repositoryLabel(repositoryId) : repositoryId;

  return (
    <SlideOverDrawer
      token="finished-backlog"
      label="Finished backlog"
      width="inspector"
      onClosed={onClose}
    >
      <div class="flex flex-wrap items-center gap-2">
        <input
          type="search"
          data-drawer-focus
          value={query}
          onInput={(event) => setQuery(event.currentTarget.value)}
          placeholder="Search finished items"
          aria-label="Search finished backlog"
          class="h-9 min-w-0 flex-1 rounded-lg border border-pine-highlight bg-pine-surface px-3 text-xs text-pine-text placeholder:text-pine-muted focus-visible:border-pine-iris focus-visible:ring-1 focus-visible:ring-pine-iris focus-visible:outline-hidden"
        />
        {clearArmed ? (
          <>
            <button
              type="button"
              onClick={() => void handleClear()}
              disabled={clearing}
              class="min-h-11 cursor-pointer rounded-lg border border-pine-love/50 bg-pine-love/15 px-3 text-xs font-bold whitespace-nowrap text-pine-love disabled:opacity-50 sm:min-h-9"
            >
              {clearing ? 'Clearing...' : 'Confirm clear'}
            </button>
            <button
              type="button"
              onClick={() => setClearArmed(false)}
              aria-label="Cancel clear"
              class="inline-flex size-11 cursor-pointer items-center justify-center rounded-lg border border-pine-highlight text-pine-muted hover:text-pine-text sm:size-9"
            >
              <Icon icon={faTimes} class="size-3.5" />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => void handleClear()}
            class="min-h-11 cursor-pointer rounded-lg border border-pine-love/30 bg-pine-love/10 px-3 text-xs font-semibold whitespace-nowrap text-pine-love transition-colors hover:bg-pine-love hover:text-pine-base sm:min-h-9"
          >
            Clear finished
          </button>
        )}
      </div>

      {loading ? (
        <p class="text-xs text-pine-subtle">Loading finished items...</p>
      ) : rows.length === 0 ? (
        <p class="rounded-xl border border-pine-highlight bg-pine-surface p-6 text-center text-xs text-pine-subtle">
          {error ? `Could not load finished backlog: ${error}` : 'No finished backlog items.'}
        </p>
      ) : (
        <>
          <ul class="flex flex-col gap-2">
            {rows.map((item) => (
              <li
                key={item.id}
                id={`finished-row-${item.id}`}
                class={`flex items-start gap-2 rounded-lg border border-pine-highlight bg-pine-surface p-3 transition-colors ${
                  highlightId === item.id ? 'ring-2 ring-pine-iris/60 ring-inset' : ''
                }`}
              >
                <div class="flex min-w-0 flex-1 flex-col gap-1">
                  <p class="text-sm font-semibold wrap-break-word text-pine-text">{item.title}</p>
                  <div class="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-xs text-pine-subtle">
                    <span class="whitespace-nowrap">#{item.taskNumber}</span>
                    <span class="min-w-0 truncate">{repoLabel(item.repositoryId)}</span>
                    {isHttpUrl(item.githubIssueUrl) && (
                      <a
                        href={item.githubIssueUrl}
                        target="_blank"
                        rel="noreferrer"
                        class="inline-flex items-center gap-1 whitespace-nowrap text-pine-iris hover:underline"
                      >
                        {githubIssueLabel(item.githubIssueUrl)}
                        <Icon icon={faExternalLinkAlt} class="size-2.5 shrink-0" />
                      </a>
                    )}
                  </div>
                  {item.lastError && (
                    <p class="truncate font-mono text-xs text-pine-love" title={item.lastError}>
                      Last error: {item.lastError}
                    </p>
                  )}
                </div>
                <span class={`${STATUS_PILL_CLASS} ${finishedStatusClass(item.status)}`}>
                  {item.status}
                </span>
                <button
                  type="button"
                  onClick={() => void handleDelete(item.id)}
                  disabled={deletingId === item.id}
                  aria-label={`Delete ${item.title}`}
                  title="Delete"
                  class="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-sm border border-pine-love/30 bg-pine-love/10 text-pine-love transition-colors hover:bg-pine-love hover:text-pine-base disabled:opacity-50 sm:size-8"
                >
                  <Icon icon={faTrash} class="size-3" />
                </button>
              </li>
            ))}
          </ul>

          {error && <p class="text-xs text-pine-love">Could not refresh: {error}</p>}

          {hasMore && (
            <button
              type="button"
              onClick={() => void loadPage(rows.length, true)}
              disabled={loadingMore}
              class="min-h-11 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-2 text-sm text-pine-text enabled:hover:bg-pine-highlight disabled:opacity-50"
            >
              {loadingMore ? 'Loading...' : 'Load more'}
            </button>
          )}
        </>
      )}
    </SlideOverDrawer>
  );
};
