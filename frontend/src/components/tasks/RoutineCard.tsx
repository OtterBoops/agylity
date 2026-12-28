import { faCodeBranch } from '@fortawesome/free-solid-svg-icons';
import type { RoutineTaskRecord, SwarmTask, TrackedPrRecord } from '../../types';
import { formatDateTime, useTimeFormat } from '../../utils/time';
import { Card } from '../Card';
import { Icon } from '../Icon';
import { ToggleSwitch } from '../ToggleSwitch';
import {
  STATUS_PILL_CLASS,
  eligibilityBadgeClass,
  resolveRoutineEligibility,
  taskCardClass,
} from './badges';
import { useModelCatalog } from '../../state/modelCatalogStore';
import { modelChainLabel, retiredCascadeModels } from './ModelCascadeField';
import { CardActionButtons } from './CardActionButtons';
import { PrStatusBadge } from './PrStatusBadge';

interface RoutineCardProps {
  routine: RoutineTaskRecord;
  repositoryLabels: string[];
  lastTask?: SwarmTask;
  openPr?: TrackedPrRecord;
  highlighted: boolean;
  busy: boolean;
  confirmingDelete: boolean;
  onOpenTask: (task: SwarmTask) => void;
  onToggle: () => void;
  onTrigger: () => void;
  onEdit?: () => void;
  onAskDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
}

const REPO_STRATEGY_LABELS: Record<RoutineTaskRecord['repoStrategy'], string> = {
  first_only: 'First only',
  round_robin: 'Round robin',
  parallel: 'Parallel',
};

export const RoutineCard = ({
  routine,
  repositoryLabels,
  lastTask,
  openPr,
  highlighted,
  busy,
  confirmingDelete,
  onOpenTask,
  onToggle,
  onTrigger,
  onEdit,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
}: RoutineCardProps) => {
  const [timeFormat] = useTimeFormat();
  const { models: catalogModels } = useModelCatalog();
  const retiredModels = retiredCascadeModels(routine.cascade, catalogModels);
  const eligibility = resolveRoutineEligibility(routine);
  const primaryRepoLabel = repositoryLabels[0] ?? '';
  const extraRepoLabels = repositoryLabels.slice(1);
  const showStrategy = repositoryLabels.length > 1 || routine.repoStrategy !== 'first_only';

  return (
    <Card
      as="article"
      id={`task-row-${routine.id}`}
      onClick={onEdit}
      class={taskCardClass(highlighted)}
    >
      <div class="flex items-start justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <span class="shrink-0 rounded-sm bg-pine-overlay px-1.5 py-0.5 font-mono text-xs font-bold whitespace-nowrap text-pine-iris">
            #{routine.taskNumber}
          </span>
          <span class="flex min-w-0 items-center gap-1 font-mono text-xs text-pine-subtle">
            <Icon icon={faCodeBranch} class="size-3 shrink-0 text-pine-muted" />
            <span class="min-w-0 truncate">{primaryRepoLabel}</span>
            {extraRepoLabels.length > 0 && (
              <span
                title={`Also targets: ${extraRepoLabels.join(', ')}`}
                class="shrink-0 rounded-sm bg-pine-overlay px-1.5 whitespace-nowrap"
              >
                +{extraRepoLabels.length}
              </span>
            )}
          </span>
        </div>
        <span
          title={eligibility.detail}
          class={`${STATUS_PILL_CLASS} ${eligibilityBadgeClass(eligibility.state)}`}
        >
          {eligibility.label}
        </span>
      </div>

      <h3 class="text-sm font-semibold text-pine-text">
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onEdit?.();
          }}
          aria-label={`Edit ${routine.title}`}
          class="w-full cursor-pointer rounded-sm text-left wrap-break-word focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
        >
          {routine.title}
        </button>
      </h3>
      <p class="line-clamp-2 text-xs text-pine-subtle" title={routine.prompt}>
        {routine.prompt}
      </p>

      <p class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-xs text-pine-subtle">
        {showStrategy && (
          <>
            <span class="whitespace-nowrap">
              {REPO_STRATEGY_LABELS[routine.repoStrategy] ?? routine.repoStrategy}
            </span>
            <span aria-hidden="true">·</span>
          </>
        )}
        <span class="whitespace-nowrap text-pine-iris">{modelChainLabel(routine.cascade)}</span>
        {routine.prMode === 'rolling' && (
          <span
            title="Reuses its open tracked PR branch across runs until merged or closed"
            class="inline-block rounded-sm border border-pine-iris/40 bg-pine-iris/10 px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-pine-iris"
          >
            Rolling PR
          </span>
        )}
        {openPr && <PrStatusBadge pr={openPr} />}
        {retiredModels.length > 0 && (
          <span
            title={`Unavailable in live agy models: ${retiredModels.join(', ')}. Dispatch will skip to the next live hop or substitute within the same pool.`}
            class="inline-block rounded-sm border border-pine-gold/40 bg-pine-gold/10 px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-pine-gold"
          >
            Model retired
          </span>
        )}
        <span aria-hidden="true">·</span>
        <span class="inline-flex items-center gap-1.5 whitespace-nowrap">
          {routine.triggerMode === 'on_reset' ? (
            <>
              <span class="rounded-sm border border-pine-iris/40 bg-pine-iris/10 px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-pine-iris">
                On reset
              </span>
              {typeof routine.minHeadroomPercent === 'number' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>&ge;{routine.minHeadroomPercent}%</span>
                </>
              )}
            </>
          ) : typeof routine.triggerBeforeResetHours === 'number' ||
            typeof routine.minHeadroomPercent === 'number' ? (
            <>
              {typeof routine.triggerBeforeResetHours === 'number' && (
                <span>&le;{routine.triggerBeforeResetHours}h</span>
              )}
              {typeof routine.triggerBeforeResetHours === 'number' &&
                typeof routine.minHeadroomPercent === 'number' && <span aria-hidden="true">·</span>}
              {typeof routine.minHeadroomPercent === 'number' && (
                <span>&ge;{routine.minHeadroomPercent}%</span>
              )}
            </>
          ) : (
            <span class="text-pine-muted">Global defaults</span>
          )}
        </span>
      </p>

      <div class="mt-auto flex items-center justify-between gap-2 border-t border-pine-highlight/40 pt-2.5">
        <div class="flex min-w-0 items-center gap-2">
          <span
            class="flex shrink-0 items-center"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <ToggleSwitch
              size="sm"
              checked={routine.enabled}
              label={`Toggle ${routine.title}`}
              onChange={onToggle}
              disabled={busy}
            />
          </span>
          {lastTask ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onOpenTask(lastTask);
              }}
              aria-label={`Open run #${lastTask.taskNumber ?? 0} of ${routine.title}`}
              class="min-w-0 cursor-pointer truncate rounded-sm font-mono text-xs text-pine-subtle hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
            >
              Last #{lastTask.taskNumber ?? 0} &middot;{' '}
              {formatDateTime(lastTask.createdAt, { timeFormat })}
            </button>
          ) : routine.lastTriggeredResetTime ? (
            <span
              class="truncate font-mono text-xs text-pine-muted"
              title="Quota cycle already burned for this pool"
            >
              Cycle lock: {formatDateTime(routine.lastTriggeredResetTime, { timeFormat })}
            </span>
          ) : (
            <span class="truncate font-mono text-xs text-pine-muted">Never run</span>
          )}
        </div>
        <CardActionButtons
          entityLabel={routine.title}
          busy={busy}
          confirmingDelete={confirmingDelete}
          onTrigger={onTrigger}
          onAskDelete={onAskDelete}
          onConfirmDelete={onConfirmDelete}
          onCancelDelete={onCancelDelete}
        />
      </div>
    </Card>
  );
};
