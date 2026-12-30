import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { faExternalLinkAlt, faTrash } from '@fortawesome/free-solid-svg-icons';
import type { BacklogStatus, BacklogTaskRecord } from '../../types';
import { type BacklogPage, deleteBacklogTask, getBacklogPage, getBacklogTask } from '../../api';
import { isHttpUrl } from '../../../../src/shared/urls.ts';
import { toneBadgeClass } from '../../utils/status';
import { pushErrorToast } from '../../state/toastStore';
import { Button } from '../Button';
import { Card } from '../Card';
import { ConfirmDialog } from '../ConfirmDialog';
import { Icon } from '../Icon';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { STATUS_PILL_CLASS } from './badges';
import { githubIssueLabel, stripGhTitlePrefix } from './executionRow';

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
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteItem, setConfirmDeleteItem] = useState<BacklogTaskRecord | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);

  // The parent re-renders this drawer with fresh inline callbacks every poll; held by ref, they
  // cannot restart the fetch they are notified from.
  const countChange = useRef(onCountChange);
  countChange.current = onCountChange;
  const request = useRef(0);
  const focused = useRef<string | null>(null);
  // The focused-row prepend is client-only, so pagination must track the server page separately.
  const serverOffset = useRef(0);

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
        serverOffset.current = offset + page.tasks.length;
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

  const repoLabel = (repositoryId: string): string =>
    repositoryLabel ? repositoryLabel(repositoryId) : repositoryId;

  return (
    <SlideOverDrawer
      token="finished-backlog"
      label="Finished backlog"
      width="inspector"
      onClosed={onClose}
    >
      <input
        type="search"
        data-drawer-focus
        value={query}
        onInput={(event) => setQuery(event.currentTarget.value)}
        placeholder="Search finished items"
        aria-label="Search finished backlog"
        class="h-9 w-full rounded-lg border border-pine-highlight bg-pine-surface px-3 text-xs text-pine-text placeholder:text-pine-muted focus-visible:border-pine-iris focus-visible:ring-1 focus-visible:ring-pine-iris focus-visible:outline-hidden"
      />

      {loading ? (
        <p class="text-xs text-pine-subtle">Loading finished items...</p>
      ) : rows.length === 0 ? (
        <Card as="p" class="p-6 text-center text-xs text-pine-subtle">
          {error ? `Could not load finished backlog: ${error}` : 'No finished backlog items.'}
        </Card>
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
                  <p class="text-sm font-semibold wrap-break-word text-pine-text">
                    {stripGhTitlePrefix(item.title)}
                  </p>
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
                <Button
                  tone="danger"
                  variant="soft"
                  size="icon-sm"
                  icon={faTrash}
                  onClick={() => setConfirmDeleteItem(item)}
                  disabled={deletingId === item.id}
                  aria-label={`Delete ${stripGhTitlePrefix(item.title)}`}
                  title="Delete"
                />
              </li>
            ))}
          </ul>

          {error && <p class="text-xs text-pine-love">Could not refresh: {error}</p>}

          {hasMore && (
            <Button
              tone="neutral"
              variant="soft"
              size="md"
              onClick={() => void loadPage(serverOffset.current, true)}
              disabled={loadingMore}
            >
              {loadingMore ? 'Loading...' : 'Load more'}
            </Button>
          )}
        </>
      )}

      <ConfirmDialog
        isOpen={confirmDeleteItem !== null}
        title="Delete backlog item?"
        description={
          confirmDeleteItem ? (
            <>
              Permanently remove{' '}
              <span class="font-medium text-pine-text">
                {stripGhTitlePrefix(confirmDeleteItem.title)}
              </span>
              .
            </>
          ) : null
        }
        confirmLabel={
          confirmDeleteItem && deletingId === confirmDeleteItem.id ? 'Deleting...' : 'Delete'
        }
        busy={confirmDeleteItem !== null && deletingId === confirmDeleteItem.id}
        onConfirm={() => {
          if (!confirmDeleteItem) return;
          const target = confirmDeleteItem;
          setConfirmDeleteItem(null);
          void handleDelete(target.id);
        }}
        onCancel={() => setConfirmDeleteItem(null)}
      />
    </SlideOverDrawer>
  );
};
