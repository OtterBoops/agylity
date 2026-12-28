import type { RoutineTaskRecord, SwarmTask, TrackedPrRecord } from '../../../types';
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
}: RoutinesPanelProps) => (
  <section aria-labelledby="routines-heading" class={SECTION}>
    <SectionHeader id="routines-heading" title="Routines" count={routines.length} />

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
  </section>
);
