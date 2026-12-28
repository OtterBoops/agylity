import { useState } from 'preact/hooks';
import { faClipboardCheck } from '@fortawesome/free-solid-svg-icons';
import type { RoutineTaskRecord, SwarmTask, TrackedPrRecord } from '../../../types';
import { Icon } from '../../Icon';
import { RoutineAuditDrawer } from '../RoutineAuditDrawer';
import { RoutineCard } from '../RoutineCard';
import { CARD_GRID, SECTION } from './constants';
import { EmptyCard, SectionHeader } from './Section';

interface RoutinesPanelProps {
  loaded: boolean;
  error: string | null;
  routines: RoutineTaskRecord[];
  tasks: SwarmTask[];
  trackedPrs: TrackedPrRecord[];
  highlightedId: string | null;
  actionId: string | null;
  pendingDelete: string | null;
  repositoryLabel: (repositoryId: string) => string;
  onOpenTask: (task: SwarmTask) => void;
  onToggle: (routine: RoutineTaskRecord) => void;
  onTrigger: (routine: RoutineTaskRecord) => void;
  onEdit: (routine: RoutineTaskRecord) => void;
  onAskDelete: (id: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
  onRoutinesChanged?: () => void;
}

const latestRoutineRun = (routine: RoutineTaskRecord, tasks: SwarmTask[]): SwarmTask | undefined =>
  (routine.lastTaskId ? tasks.find((t) => t.id === routine.lastTaskId) : undefined) ??
  tasks.find((t) => t.originId === routine.id && t.tier === 'routine');

export const RoutinesPanel = ({
  loaded,
  error,
  routines,
  tasks,
  trackedPrs,
  highlightedId,
  actionId,
  pendingDelete,
  repositoryLabel,
  onOpenTask,
  onToggle,
  onTrigger,
  onEdit,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
  onRoutinesChanged,
}: RoutinesPanelProps) => {
  const [auditOpen, setAuditOpen] = useState(false);

  return (
    <section aria-labelledby="routines-heading" class={SECTION}>
      <SectionHeader id="routines-heading" title="Routines" count={routines.length}>
        <button
          type="button"
          onClick={() => setAuditOpen(true)}
          title="Review routine run statistics and persisted audit report"
          class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-surface px-2.5 py-1 text-xs font-medium whitespace-nowrap text-pine-subtle transition-colors hover:border-pine-iris/50 hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
        >
          <Icon icon={faClipboardCheck} class="size-3" />
          <span>Audit Routines</span>
        </button>
      </SectionHeader>

      {!loaded ? (
        <EmptyCard>Loading routine templates...</EmptyCard>
      ) : routines.length === 0 ? (
        <EmptyCard>
          {error
            ? `Could not load routines: ${error}`
            : "No routines configured. Create one with 'New Task' to burn quota before weekly resets."}
        </EmptyCard>
      ) : (
        <div class={CARD_GRID}>
          {routines.map((routine) => (
            <RoutineCard
              key={routine.id}
              routine={routine}
              repositoryLabels={(routine.repositoryIds?.length
                ? routine.repositoryIds
                : [routine.repositoryId]
              ).map(repositoryLabel)}
              lastTask={latestRoutineRun(routine, tasks)}
              openPr={trackedPrs.find((pr) => pr.originId === routine.id && pr.state === 'open')}
              highlighted={highlightedId === routine.id}
              busy={actionId === routine.id}
              confirmingDelete={pendingDelete === routine.id}
              onOpenTask={onOpenTask}
              onToggle={() => onToggle(routine)}
              onTrigger={() => onTrigger(routine)}
              onEdit={() => onEdit(routine)}
              onAskDelete={() => onAskDelete(routine.id)}
              onConfirmDelete={() => onConfirmDelete(routine.id)}
              onCancelDelete={onCancelDelete}
            />
          ))}
        </div>
      )}

      {auditOpen && (
        <RoutineAuditDrawer
          routines={routines}
          onClose={() => setAuditOpen(false)}
          onRoutinesChanged={onRoutinesChanged}
        />
      )}
    </section>
  );
};
