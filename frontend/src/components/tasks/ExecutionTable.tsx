import type { SwarmTask, TrackedPrRecord } from '../../types';
import { isHttpUrl } from '../../../../src/shared/urls.ts';
import { formatDuration, useTimeFormat } from '../../utils/time';
import { Checkbox } from '../Checkbox';
import { TableHeadRow, TableRow, TableShell, TH } from '../TableShell';
import { ACTIVE_TASK_STATUSES } from './badges';
import {
  executionRowDisplayTitle,
  formatCompactDateTime,
  githubPrLabel,
  summarizeIssueLinks,
  taskOriginChip,
} from './executionRow';
import { taskDisplayDotTextClass, taskDisplayStatusLabel } from './statusLabels';
import { normalizePrUrlKey, PrStatusBadge } from './PrStatusBadge';
import { moveRowIndex, resolveRowKey } from './TaskKeyboardNav';

interface ExecutionTableProps {
  tasks: SwarmTask[];
  trackedPrsByUrl?: Map<string, TrackedPrRecord>;
  loadError: string | null;
  activeTaskId: string | null;
  onActiveTaskId: (taskId: string | null) => void;
  onOpen: (task: SwarmTask) => void;
  onAbort: (taskId: string) => void;
  activeFilterLabel: string;
  onClearFilters: () => void;
  pendingAbortId: string | null;
  selectedIds?: Set<string>;
  onToggleSelected?: (id: string) => void;
  onToggleAll?: () => void;
  allSelected?: boolean;
}

const CELL = 'truncate px-2.5 align-middle';

export const ExecutionTable = ({
  tasks,
  trackedPrsByUrl,
  loadError,
  activeTaskId,
  onActiveTaskId,
  onOpen,
  onAbort,
  activeFilterLabel,
  onClearFilters,
  pendingAbortId,
  selectedIds,
  onToggleSelected,
  onToggleAll,
  allSelected = false,
}: ExecutionTableProps) => {
  const [timeFormat] = useTimeFormat();

  // Rows are keyed by data-task-id so the focus target survives the re-render the move triggers.
  const focusRow = (taskId: string): void => {
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-task-id="${taskId}"]`)?.focus();
    });
  };

  const handleRowKeyDown = (event: KeyboardEvent, task: SwarmTask, index: number): void => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('a, button, input, select, textarea, [contenteditable]')) return;
    const action = resolveRowKey(event);
    if (!action) return;
    event.preventDefault();
    if (action === 'open') {
      onOpen(task);
      return;
    }
    if (action === 'abort') {
      if (ACTIVE_TASK_STATUSES.has(task.status)) onAbort(task.id);
      return;
    }
    if (action === 'filter') {
      document.getElementById('task-filter-input')?.focus();
      return;
    }
    const next = tasks[moveRowIndex(index, tasks.length, action)];
    if (!next) return;
    onActiveTaskId(next.id);
    focusRow(next.id);
  };

  return (
    <TableShell>
      <table class="w-full min-w-[1070px] table-fixed text-left">
        <caption class="sr-only">Execution history</caption>
        <colgroup>
          <col class="w-[36px]" />
          <col class="w-[56px]" />
          <col />
          <col class="w-[124px]" />
          <col class="w-[144px]" />
          <col class="w-[210px]" />
          <col class="w-[165px]" />
          <col class="w-[72px]" />
          <col class="w-[88px]" />
        </colgroup>
        <thead>
          <TableHeadRow>
            <TH>
              <Checkbox
                ariaLabel="Select all visible tasks"
                checked={allSelected}
                onChange={onToggleAll}
              />
            </TH>
            <TH>#ID</TH>
            <TH>Task</TH>
            <TH>Status</TH>
            <TH>When</TH>
            <TH>Repo</TH>
            <TH>Model</TH>
            <TH class="text-right">Duration</TH>
            <TH class="text-right">Output</TH>
          </TableHeadRow>
        </thead>
        <tbody>
          {tasks.length === 0 ? (
            <tr>
              <td colSpan={9} class="px-2.5 py-[32px] text-center text-sm text-pine-subtle">
                {loadError ? (
                  `Could not load executions: ${loadError}`
                ) : (
                  <span class="inline-flex flex-wrap items-center justify-center gap-2.5">
                    <span>
                      No executions match <span class="text-pine-text">{activeFilterLabel}</span>.
                    </span>
                    <button
                      type="button"
                      onClick={onClearFilters}
                      class="cursor-pointer rounded-[4px] border border-pine-highlight bg-pine-overlay px-[8px] py-[3px] text-xs font-semibold text-pine-text hover:bg-pine-highlight"
                    >
                      Clear filters
                    </button>
                  </span>
                )}
              </td>
            </tr>
          ) : (
            tasks.map((task, index) => {
              const isActive = task.id === activeTaskId;
              const tabbable = isActive || (activeTaskId === null && index === 0);
              const issues = summarizeIssueLinks(task.issueUrls);
              const origin = taskOriginChip(task);
              const display = executionRowDisplayTitle(task);
              return (
                <TableRow
                  key={task.id}
                  id={`task-row-${task.id}`}
                  data-task-id={task.id}
                  role="row"
                  aria-selected={isActive}
                  tabIndex={tabbable ? 0 : -1}
                  onClick={() => {
                    onActiveTaskId(task.id);
                    onOpen(task);
                  }}
                  onKeyDown={(event) => handleRowKeyDown(event, task, index)}
                  class={`cursor-pointer transition-colors focus-visible:bg-pine-overlay/60 focus-visible:outline-hidden ${
                    isActive ? 'bg-pine-overlay/40' : ''
                  }`}
                >
                  <td class={CELL}>
                    <Checkbox
                      ariaLabel={`Select task ${task.taskNumber}`}
                      checked={selectedIds?.has(task.id) ?? false}
                      onChange={() => onToggleSelected?.(task.id)}
                    />
                  </td>
                  <td class={`${CELL} font-mono text-xs text-pine-muted`}>
                    #{task.taskNumber ?? 0}
                  </td>
                  <td class={`${CELL} text-sm text-pine-text`}>
                    <div class="flex min-w-0 items-center gap-2">
                      <span
                        class="shrink-0 rounded-xs border border-pine-highlight bg-pine-overlay/70 px-1.5 py-0.5 font-mono text-[10px] leading-none whitespace-nowrap text-pine-subtle"
                        title={origin.title}
                      >
                        {origin.label}
                      </span>
                      <span
                        class={`min-w-0 truncate ${display.muted ? 'text-pine-subtle' : ''}`}
                        title={display.text}
                      >
                        {display.text}
                      </span>
                    </div>
                  </td>
                  <td class={CELL}>
                    <span class="flex items-center gap-1.5">
                      <span class={taskDisplayDotTextClass(task)}>
                        <span class="inline-block size-1.5 rounded-full bg-current" />
                      </span>
                      <span
                        class="min-w-0 truncate text-xs tracking-wider text-pine-subtle uppercase"
                        title={task.status}
                      >
                        {taskDisplayStatusLabel(task)}
                      </span>
                    </span>
                  </td>
                  <td class="px-2.5 align-middle font-mono text-xs whitespace-nowrap text-pine-subtle tabular-nums">
                    {formatCompactDateTime(task.createdAt, timeFormat)}
                  </td>
                  <td class={`${CELL} font-mono text-xs text-pine-subtle`}>
                    {task.repositoryName}
                  </td>
                  <td class={CELL}>
                    {pendingAbortId === task.id ? (
                      <span class="font-mono text-xs whitespace-nowrap text-pine-love">
                        press x again to abort
                      </span>
                    ) : (
                      <span class="block truncate font-mono text-xs text-pine-text">
                        {task.model}
                      </span>
                    )}
                  </td>
                  <td class={`${CELL} text-right font-mono text-xs text-pine-subtle tabular-nums`}>
                    {formatDuration(task.durationMs)}
                  </td>
                  <td class={`${CELL} text-right`}>
                    <div class="flex items-center justify-end gap-1.5">
                      {task.prUrl ? (
                        <>
                          {trackedPrsByUrl?.get(normalizePrUrlKey(task.prUrl)) && (
                            <PrStatusBadge
                              pr={trackedPrsByUrl.get(normalizePrUrlKey(task.prUrl))!}
                            />
                          )}
                          <a
                            href={isHttpUrl(task.prUrl) ? task.prUrl : undefined}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(event) => event.stopPropagation()}
                            aria-label="Open pull request"
                            class="inline-flex items-center rounded-md border border-pine-iris/30 bg-pine-iris/10 px-2 py-0.5 font-mono text-xs whitespace-nowrap text-pine-iris tabular-nums transition-colors hover:bg-pine-iris/20 hover:text-pine-foam"
                          >
                            {githubPrLabel(task.prUrl)}
                          </a>
                        </>
                      ) : issues.links.length > 0 ? (
                        <>
                          {issues.links.map((issue) => (
                            <a
                              key={issue.url}
                              href={isHttpUrl(issue.url) ? issue.url : undefined}
                              target="_blank"
                              rel="noreferrer"
                              onClick={(event) => event.stopPropagation()}
                              aria-label={`Open issue ${issue.label}`}
                              title={`Open issue ${issue.label}`}
                              class="inline-flex shrink-0 items-center rounded-md border border-pine-iris/30 bg-pine-iris/10 px-2 py-0.5 font-mono text-xs whitespace-nowrap text-pine-iris tabular-nums transition-colors hover:bg-pine-iris/20 hover:text-pine-foam"
                            >
                              {issues.links.length === 1 && issues.overflow === 0
                                ? `IS ${issue.label}`
                                : issue.label}
                            </a>
                          ))}
                          {issues.overflow > 0 && (
                            <span
                              class="shrink-0 font-mono text-xs text-pine-subtle"
                              title={`${issues.overflow} more issue${issues.overflow === 1 ? '' : 's'}`}
                            >
                              +{issues.overflow}
                            </span>
                          )}
                        </>
                      ) : (
                        <span class="text-pine-subtle">{'\u2014'}</span>
                      )}
                    </div>
                  </td>
                </TableRow>
              );
            })
          )}
        </tbody>
      </table>
    </TableShell>
  );
};
