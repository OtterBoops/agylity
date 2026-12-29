import { PR_POLICY_SHORT_LABELS } from '../../../../../src/shared/policies.ts';
import { ROUTINE_TEMPLATES, type RoutineTemplate } from '../../../config/routineTemplates';
import type { RoutineTaskRecord, SwarmTask, TrackedPrRecord } from '../../../types';
import { Button } from '../../Button';
import { Card } from '../../Card';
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
  onUseTemplate?: (template: RoutineTemplate) => void;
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
  onUseTemplate,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
}: RoutinesPanelProps) => (
  <section aria-labelledby="routines-heading" class={SECTION}>
    <SectionHeader id="routines-heading" title="Routines" count={routines.length} />

    {!loaded ? (
      <EmptyCard>Loading routine templates...</EmptyCard>
    ) : routines.length === 0 ? (
      error ? (
        <EmptyCard>{`Could not load routines: ${error}`}</EmptyCard>
      ) : (
        <div class="flex flex-col gap-3">
          <p class="text-xs text-pine-subtle">
            No routines configured. Pick a starter template below or create a custom routine with
            &lsquo;New Task&rsquo;.
          </p>
          <div class={CARD_GRID}>
            {ROUTINE_TEMPLATES.map((template) => (
              <Card key={template.id} as="article" class="flex flex-col gap-2.5 p-4">
                <h3 class="text-sm font-semibold wrap-break-word text-pine-text">
                  {template.title}
                </h3>
                <p class="text-xs text-pine-subtle">{template.summary}</p>
                <div class="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                  <span class="rounded-sm border border-pine-highlight bg-pine-overlay px-1.5 py-0.5 font-semibold whitespace-nowrap text-pine-subtle">
                    {PR_POLICY_SHORT_LABELS[template.prPolicy]}
                  </span>
                  <span class="rounded-sm border border-pine-iris/40 bg-pine-iris/10 px-1.5 py-0.5 font-semibold whitespace-nowrap text-pine-iris">
                    {template.prMode === 'rolling' ? 'Rolling PR' : 'New PR per run'}
                  </span>
                </div>
                <div class="mt-auto flex items-center justify-end border-t border-pine-highlight/40 pt-2.5">
                  <Button
                    size="xs"
                    tone="iris"
                    variant="soft"
                    onClick={() => onUseTemplate?.(template)}
                  >
                    Use template
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        </div>
      )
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
