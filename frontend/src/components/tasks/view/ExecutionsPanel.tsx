import { useEffect, useRef, useState } from 'preact/hooks';
import type { SwarmTask, TrackedPrRecord } from '../../../types';
import { BulkActionBar } from '../../BulkActionBar';
import { Card } from '../../Card';
import { ACTIVE_TASK_STATUSES } from '../badges';
import { ExecutionTable } from '../ExecutionTable';
import { MobileTaskCard } from '../MobileTaskCard';
import { normalizePrUrlKey } from '../PrStatusBadge';
import { STATUS_BUCKETS, type StatusBucketId } from '../statusLabels';
import { MAX_VISIBLE_TASKS, SECTION } from './constants';
import { SectionHeader } from './Section';

interface ExecutionsFilter {
  bucket: StatusBucketId;
  query: string;
  activeFilterLabel: string;
  onBucketChange: (bucket: StatusBucketId) => void;
  onQueryChange: (query: string) => void;
  onClear: () => void;
}

interface ExecutionsBulk {
  selectedIds: Set<string>;
  busy: boolean;
  onToggleSelected: (id: string) => void;
  onToggleAll: () => void;
  onStopAndPause: () => void;
  onRetryFailed: () => void;
  onDelete: () => void;
  onClear: () => void;
}

interface ExecutionsPanelProps {
  visibleTasks: SwarmTask[];
  trackedPrsByUrl: Map<string, TrackedPrRecord>;
  loadedCount: number;
  executionsInitialLoaded: boolean;
  bucketTotal: number;
  totalTasks: number;
  executionsError: string | null;
  loadingMore: boolean;
  onLoadMore: () => void;
  desktopLayout: boolean;
  actionLoading: Set<string>;
  pendingAbortId: string | null;
  onOpen: (task: SwarmTask) => void;
  requestAbort: (taskId: string) => void;
  onRetry: (taskId: string) => void;
  filter: ExecutionsFilter;
  bulk: ExecutionsBulk;
}

export const ExecutionsPanel = ({
  visibleTasks,
  trackedPrsByUrl,
  loadedCount,
  executionsInitialLoaded,
  bucketTotal,
  totalTasks,
  executionsError,
  loadingMore,
  onLoadMore,
  desktopLayout,
  actionLoading,
  pendingAbortId,
  onOpen,
  requestAbort,
  onRetry,
  filter,
  bulk,
}: ExecutionsPanelProps) => {
  const [filterBarStuck, setFilterBarStuck] = useState(false);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const filterSentinelRef = useRef<HTMLDivElement | null>(null);
  const filterBarRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const update = () => {
      const sentinel = filterSentinelRef.current;
      const bar = filterBarRef.current;
      if (!sentinel || !bar) return;
      setFilterBarStuck(
        bar.getBoundingClientRect().top > sentinel.getBoundingClientRect().bottom + 1
      );
    };
    window.addEventListener('scroll', update, { passive: true, capture: true });
    return () => window.removeEventListener('scroll', update, { capture: true });
  }, []);

  const cappedTasks = loadedCount >= MAX_VISIBLE_TASKS && loadedCount < totalTasks;
  const hasMoreTasks = loadedCount < totalTasks && !cappedTasks;

  return (
    <section aria-labelledby="executions-heading" class={SECTION}>
      <SectionHeader
        id="executions-heading"
        title="Execution History"
        count={executionsInitialLoaded ? bucketTotal : loadedCount}
      >
        {(hasMoreTasks || cappedTasks) && (
          <span class="font-mono text-xs text-pine-subtle tabular-nums">
            {cappedTasks
              ? `showing ${loadedCount} of ${totalTasks}`
              : `showing ${visibleTasks.length}`}
          </span>
        )}
      </SectionHeader>

      <div class="flex flex-col">
        <div ref={filterSentinelRef} aria-hidden="true" class="h-0" />
        <div
          ref={filterBarRef}
          class="sticky z-10 mb-2 flex flex-wrap items-center gap-2 bg-pine-base py-2 max-md:top-13 md:-top-6 2xl:-top-8"
        >
          <div
            role="group"
            aria-label="Filter executions by status"
            class="flex max-w-full flex-wrap gap-1 rounded-lg border border-pine-highlight bg-pine-surface p-1"
          >
            {STATUS_BUCKETS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                aria-pressed={filter.bucket === entry.id}
                onClick={() => filter.onBucketChange(entry.id)}
                class={`cursor-pointer rounded-md px-3 py-1 text-xs font-semibold whitespace-nowrap uppercase transition-colors ${
                  filter.bucket === entry.id
                    ? 'bg-pine-iris text-pine-base'
                    : 'text-pine-subtle hover:bg-pine-overlay/60 hover:text-pine-text'
                }`}
              >
                {entry.label}
              </button>
            ))}
          </div>

          <input
            id="task-filter-input"
            type="search"
            value={filter.query}
            onInput={(event) => filter.onQueryChange(event.currentTarget.value)}
            placeholder="Filter by title, repo, model or #"
            aria-label="Filter executions"
            class="h-9 w-full min-w-0 rounded-lg border border-pine-highlight bg-pine-surface px-3 text-xs text-pine-text placeholder:text-pine-muted focus-visible:border-pine-iris focus-visible:ring-1 focus-visible:ring-pine-iris focus-visible:outline-hidden sm:w-auto sm:max-w-xs sm:flex-1"
          />

          {(() => {
            const selectedTasks = visibleTasks.filter((task) => bulk.selectedIds.has(task.id));
            const hasActiveSelected = selectedTasks.some((task) =>
              ACTIVE_TASK_STATUSES.has(task.status)
            );
            const hasFailedSelected = selectedTasks.some(
              (task) => task.status === 'failed' || task.status === 'aborted'
            );
            const hasDeletableSelected = selectedTasks.some(
              (task) => !ACTIVE_TASK_STATUSES.has(task.status)
            );
            return (
              <BulkActionBar
                selectedCount={selectedTasks.length}
                busy={bulk.busy}
                onStopAndPause={hasActiveSelected ? bulk.onStopAndPause : undefined}
                onRetryFailed={hasFailedSelected ? bulk.onRetryFailed : undefined}
                onDelete={hasDeletableSelected ? bulk.onDelete : undefined}
                onClear={bulk.onClear}
              />
            );
          })()}
          {filterBarStuck && (
            <div
              aria-hidden="true"
              class="pointer-events-none absolute inset-x-0 -bottom-2 h-2 bg-linear-to-b from-black/25 to-transparent"
            />
          )}
        </div>

        {desktopLayout ? (
          <div class="hidden lg:block">
            <ExecutionTable
              tasks={visibleTasks}
              trackedPrsByUrl={trackedPrsByUrl}
              loadError={executionsError}
              activeTaskId={activeTaskId}
              onActiveTaskId={setActiveTaskId}
              onOpen={onOpen}
              onAbort={requestAbort}
              activeFilterLabel={filter.activeFilterLabel}
              onClearFilters={filter.onClear}
              pendingAbortId={pendingAbortId}
              selectedIds={bulk.selectedIds}
              onToggleSelected={bulk.onToggleSelected}
              onToggleAll={bulk.onToggleAll}
              allSelected={
                visibleTasks.length > 0 &&
                visibleTasks.every((task) => bulk.selectedIds.has(task.id))
              }
            />
          </div>
        ) : (
          <div class="flex flex-col gap-2 lg:hidden">
            {visibleTasks.map((task) => (
              <MobileTaskCard
                key={task.id}
                task={task}
                trackedPr={
                  task.prUrl ? trackedPrsByUrl.get(normalizePrUrlKey(task.prUrl)) : undefined
                }
                busy={actionLoading.has(task.id)}
                abortArmed={pendingAbortId === task.id}
                onOpen={onOpen}
                onAbort={requestAbort}
                onRetry={onRetry}
                selectedIds={bulk.selectedIds}
                onToggleSelected={bulk.onToggleSelected}
              />
            ))}

            {visibleTasks.length === 0 && (
              <Card class="p-6 text-center text-xs text-pine-subtle">
                <p>
                  {executionsError
                    ? `Could not load executions: ${executionsError}`
                    : `No executions match ${filter.activeFilterLabel}.`}
                </p>
                {!executionsError && (
                  <button
                    type="button"
                    onClick={filter.onClear}
                    class="mt-2 min-h-11 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 text-xs font-semibold text-pine-text hover:bg-pine-highlight"
                  >
                    Clear filters
                  </button>
                )}
              </Card>
            )}
          </div>
        )}

        {hasMoreTasks && (
          <button
            type="button"
            onClick={() => void onLoadMore()}
            disabled={loadingMore}
            class="min-h-11 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-2 text-sm text-pine-text enabled:hover:bg-pine-highlight disabled:opacity-50"
          >
            {loadingMore ? 'Loading...' : `Load more (${loadedCount} of ${totalTasks})`}
          </button>
        )}
      </div>
    </section>
  );
};
