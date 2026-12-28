import { faCodeBranch, faExternalLinkAlt } from '@fortawesome/free-solid-svg-icons';
import type { BacklogStatus, BacklogTaskRecord } from '../../types';
import { toneBadgeClass } from '../../utils/status';
import { isHttpUrl } from '../../../../src/shared/urls.ts';
import { STATUS_PILL_CLASS, taskCardClass } from './badges';
import { Card } from '../Card';
import { Icon } from '../Icon';
import { CardActionButtons } from './CardActionButtons';
import { useModelCatalog } from '../../state/modelCatalogStore';
import { configStore, useStore } from '../../state';
import { DEFAULT_DISPATCH_MODEL } from '../../../../src/shared/models.ts';
import { modelChainLabel, retiredCascadeModels } from './ModelCascadeField';
import { stripGhTitlePrefix } from './executionRow';

const backlogStatusBadgeClass = (status: BacklogStatus): string =>
  status === 'completed'
    ? toneBadgeClass('good')
    : status === 'failed'
      ? toneBadgeClass('bad')
      : status === 'dispatched'
        ? `animate-pulse ${toneBadgeClass('busy')}`
        : toneBadgeClass('neutral');

interface BacklogCardProps {
  item: BacklogTaskRecord;
  repositoryLabel: string;
  highlighted: boolean;
  busy: boolean;
  confirmingDelete: boolean;
  onDispatch: () => void;
  onEdit?: () => void;
  onAskDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
}

export const BacklogCard = ({
  item,
  repositoryLabel,
  highlighted,
  busy,
  confirmingDelete,
  onDispatch,
  onEdit,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
}: BacklogCardProps) => {
  const { models: catalogModels } = useModelCatalog();
  const { config } = useStore(configStore);
  const inheritsDefault = item.cascade.length === 0;
  const effectiveCascade = inheritsDefault
    ? [
        {
          model: config.resolved?.defaultDispatchModel || DEFAULT_DISPATCH_MODEL,
          effort: config.resolved?.defaultDispatchEffort ?? 'medium',
        },
      ]
    : item.cascade;
  const retiredModels = retiredCascadeModels(effectiveCascade, catalogModels);
  const live = item.status === 'dispatched';
  const dispatchable = item.status === 'pending' || item.status === 'failed' || live;

  return (
    <Card
      as="article"
      id={`task-row-${item.id}`}
      onClick={onEdit}
      class={taskCardClass(highlighted)}
    >
      <div class="flex items-start justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <span class="shrink-0 rounded-sm bg-pine-overlay px-1.5 py-0.5 font-mono text-xs font-bold whitespace-nowrap text-pine-iris">
            #{item.taskNumber}
          </span>
          <span class="flex min-w-0 items-center gap-1 font-mono text-xs text-pine-subtle">
            <Icon icon={faCodeBranch} class="size-3 shrink-0 text-pine-muted" />
            <span class="min-w-0 truncate">{repositoryLabel}</span>
          </span>
        </div>
        <span class={`${STATUS_PILL_CLASS} ${backlogStatusBadgeClass(item.status)}`}>
          {item.status}
        </span>
      </div>

      <h3 class="text-sm font-semibold text-pine-text">
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onEdit?.();
          }}
          aria-label={`Edit ${stripGhTitlePrefix(item.title)}`}
          class="w-full cursor-pointer rounded-sm text-left wrap-break-word focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
        >
          {stripGhTitlePrefix(item.title)}
        </button>
      </h3>
      <p class="line-clamp-2 text-xs text-pine-subtle" title={item.prompt}>
        {item.prompt}
      </p>
      {item.lastError && (
        <p class="line-clamp-1 font-mono text-xs text-pine-love" title={item.lastError}>
          Last error: {item.lastError}
        </p>
      )}
      {item.blockedBy.length > 0 && (
        <p class="flex flex-wrap items-center gap-1 font-mono text-xs">
          <span
            title={`Autonomous dispatch waits until upstream issue(s) ${item.blockedBy.map((n) => `#${n}`).join(', ')} close and backlog sync refreshes.`}
            class="inline-block rounded-sm border border-pine-gold/40 bg-pine-gold/10 px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-pine-gold"
          >
            Blocked by {item.blockedBy.map((n) => `#${n}`).join(', ')}
          </span>
        </p>
      )}

      <p class="font-mono text-xs wrap-break-word text-pine-subtle">
        <span class={inheritsDefault ? 'text-pine-subtle' : 'text-pine-iris'}>
          {modelChainLabel(effectiveCascade)}
          {inheritsDefault ? ' (default)' : ''}
        </span>
        {retiredModels.length > 0 && (
          <span
            title={`Unavailable in live agy models: ${retiredModels.join(', ')}. Dispatch will skip to the next live hop or substitute within the same pool.`}
            class="ml-1.5 inline-block rounded-sm border border-pine-gold/40 bg-pine-gold/10 px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-pine-gold"
          >
            Model retired
          </span>
        )}
        {' · '}P{item.priorityOrder}
        {' · '}
        <span
          title="Autonomous retry budget. A manual dispatch is always allowed."
          class={item.attemptCount >= item.maxAttempts ? 'font-bold text-pine-love' : ''}
        >
          {item.attemptCount}/{item.maxAttempts}
        </span>
      </p>

      <div class="mt-auto flex items-center justify-between gap-2 border-t border-pine-highlight/40 pt-2.5">
        {item.githubIssueUrl ? (
          <a
            href={isHttpUrl(item.githubIssueUrl) ? item.githubIssueUrl : undefined}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => event.stopPropagation()}
            class="inline-flex min-w-0 items-center gap-1 font-mono text-xs text-pine-iris hover:underline"
          >
            <span class="truncate">#{item.githubIssueNumber}</span>
            <Icon icon={faExternalLinkAlt} class="size-2.5 shrink-0" />
          </a>
        ) : (
          <span class="font-mono text-xs text-pine-muted">—</span>
        )}
        <div class="flex shrink-0 items-center gap-1.5">
          {dispatchable && (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onDispatch();
              }}
              disabled={busy}
              class="cursor-pointer rounded-sm border border-pine-iris/30 bg-pine-iris/10 px-2.5 py-1 text-xs font-semibold whitespace-nowrap text-pine-iris transition-colors hover:bg-pine-iris hover:text-pine-base disabled:opacity-50"
              title={
                live
                  ? 'Queue another run behind the live one'
                  : 'Dispatch immediately to swarm queue'
              }
            >
              {live ? 'Queue' : 'Dispatch'}
            </button>
          )}
          <CardActionButtons
            entityLabel={item.title}
            busy={busy}
            confirmingDelete={confirmingDelete}
            onAskDelete={onAskDelete}
            onConfirmDelete={onConfirmDelete}
            onCancelDelete={onCancelDelete}
          />
        </div>
      </div>
    </Card>
  );
};
