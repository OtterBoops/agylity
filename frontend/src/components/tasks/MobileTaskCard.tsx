import type { SwarmTask, TrackedPrRecord } from '../../types';
import { isHttpUrl } from '../../../../src/shared/urls.ts';
import { formatDuration, useTimeFormat } from '../../utils/time';
import { Card } from '../Card';
import { Checkbox } from '../Checkbox';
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

interface MobileTaskCardProps {
  task: SwarmTask;
  trackedPr?: TrackedPrRecord;
  busy: boolean;
  abortArmed: boolean;
  onOpen: (task: SwarmTask) => void;
  onAbort: (taskId: string) => void;
  onRetry: (taskId: string) => void;
  selectedIds?: Set<string>;
  onToggleSelected?: (id: string) => void;
}

export const MobileTaskCard = ({
  task,
  trackedPr,
  busy,
  abortArmed,
  onOpen,
  onAbort,
  onRetry,
  selectedIds,
  onToggleSelected,
}: MobileTaskCardProps) => {
  const [timeFormat] = useTimeFormat();
  const stoppable = ACTIVE_TASK_STATUSES.has(task.status);
  const origin = taskOriginChip(task);
  const display = executionRowDisplayTitle(task);
  // Anchors cannot nest inside the card's open-task button, so issues live in the action row.
  const issues = summarizeIssueLinks(task.issueUrls);

  return (
    <Card as="article" id={`task-row-card-${task.id}`} class="p-3">
      <div class="flex items-start gap-2">
        <label class="-m-2 mt-0 inline-flex shrink-0 cursor-pointer items-center justify-center p-2">
          <Checkbox
            ariaLabel={`Select task ${task.taskNumber}`}
            checked={selectedIds?.has(task.id) ?? false}
            onChange={() => onToggleSelected?.(task.id)}
            sizeClass="size-4"
          />
        </label>
        <button
          type="button"
          onClick={() => onOpen(task)}
          class="flex min-w-0 flex-1 cursor-pointer flex-col gap-1.5 text-left"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="flex items-center gap-1.5">
              <span class="font-mono text-xs text-pine-muted">#{task.taskNumber ?? 0}</span>
              <span
                class="rounded-xs border border-pine-highlight bg-pine-overlay/70 px-1.5 py-0.5 font-mono text-[10px] leading-none whitespace-nowrap text-pine-subtle"
                title={origin.title}
              >
                {origin.label}
              </span>
            </span>
            <span class="flex min-w-0 items-center gap-1.5">
              <span class={taskDisplayDotTextClass(task)}>
                <span class="inline-block size-[6px] rounded-full bg-current" />
              </span>
              <span class="min-w-0 truncate text-xs tracking-wider text-pine-subtle uppercase">
                {taskDisplayStatusLabel(task)}
              </span>
            </span>
          </div>

          <h3
            class={`line-clamp-2 text-sm font-medium ${
              display.muted ? 'text-pine-subtle' : 'text-pine-text'
            }`}
          >
            {display.text}
          </h3>

          {task.summary && !display.muted && (
            <p class="line-clamp-2 text-xs/tight text-pine-subtle">{task.summary}</p>
          )}

          <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-xs text-pine-subtle">
            <span class="max-w-full truncate">{task.repositoryName}</span>
            <span aria-hidden="true">&middot;</span>
            <span class="tabular-nums">{formatCompactDateTime(task.createdAt, timeFormat)}</span>
            <span aria-hidden="true">&middot;</span>
            <span class="truncate">
              {task.model} &middot; {formatDuration(task.durationMs)}
            </span>
          </div>
        </button>
      </div>

      <div class="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        {task.prUrl ? (
          <span class="flex flex-wrap items-center gap-1.5">
            <a
              href={isHttpUrl(task.prUrl) ? task.prUrl : undefined}
              target="_blank"
              rel="noreferrer"
              aria-label="Open pull request"
              class="inline-flex min-h-7 items-center rounded-md border border-pine-iris/30 bg-pine-iris/10 px-2 font-mono text-xs whitespace-nowrap text-pine-iris tabular-nums transition-colors hover:bg-pine-iris/20 hover:text-pine-foam"
            >
              {githubPrLabel(task.prUrl)}
            </a>
            {trackedPr && normalizePrUrlKey(trackedPr.prUrl) === normalizePrUrlKey(task.prUrl) && (
              <PrStatusBadge pr={trackedPr} />
            )}
          </span>
        ) : issues.links.length > 0 ? (
          <span class="flex min-w-0 flex-wrap items-center gap-1 font-mono text-xs">
            {issues.links.map((issue) => (
              <a
                key={issue.url}
                href={isHttpUrl(issue.url) ? issue.url : undefined}
                target="_blank"
                rel="noreferrer"
                aria-label={`Open issue ${issue.label}`}
                class="inline-flex min-h-7 items-center rounded-md border border-pine-iris/30 bg-pine-iris/10 px-2 whitespace-nowrap text-pine-iris tabular-nums transition-colors hover:bg-pine-iris/20 hover:text-pine-foam"
              >
                {issues.links.length === 1 && issues.overflow === 0
                  ? `IS ${issue.label}`
                  : issue.label}
              </a>
            ))}
            {issues.overflow > 0 && (
              <span
                class="text-pine-subtle"
                title={`${issues.overflow} more issue${issues.overflow === 1 ? '' : 's'}`}
              >
                +{issues.overflow}
              </span>
            )}
          </span>
        ) : (
          <span />
        )}
        {stoppable ? (
          <button
            type="button"
            onClick={() => onAbort(task.id)}
            disabled={busy}
            class="h-8 cursor-pointer rounded-lg border border-pine-love/30 bg-pine-love/10 px-3 text-xs font-semibold text-pine-love transition-colors hover:bg-pine-love hover:text-pine-base disabled:opacity-50"
          >
            {abortArmed ? 'Confirm abort' : 'Abort'}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onRetry(task.id)}
            disabled={busy}
            class="h-8 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 text-xs font-semibold text-pine-text transition-colors hover:bg-pine-highlight disabled:opacity-50"
          >
            Retry
          </button>
        )}
      </div>
    </Card>
  );
};
