import type { SwarmRunnerRecord, SwarmTask } from '../../../types';
import { ActiveRunCard } from '../ActiveRunsBanner';
import { runnerCoversRepo } from '../runners';
import { CARD_GRID, SECTION } from './constants';
import { EmptyCard, SectionHeader } from './Section';

interface ActiveRunsPanelProps {
  activeRuns: SwarmTask[];
  highlightedId: string | null;
  actionLoading: Set<string>;
  pendingAbortId: string | null;
  runners: SwarmRunnerRecord[];
  onOpen: (task: SwarmTask) => void;
  requestAbort: (taskId: string) => void;
}

export const ActiveRunsPanel = ({
  activeRuns,
  highlightedId,
  actionLoading,
  pendingAbortId,
  runners,
  onOpen,
  requestAbort,
}: ActiveRunsPanelProps) => (
  <section aria-labelledby="active-runs-heading" class={SECTION}>
    <SectionHeader id="active-runs-heading" title="Active Runs" count={activeRuns.length} />

    {activeRuns.length === 0 ? (
      <EmptyCard>
        No tasks queued or executing. Use the &apos;New Task&apos; button above to start a run.
      </EmptyCard>
    ) : (
      <div class={CARD_GRID}>
        {activeRuns.map((run) => (
          <ActiveRunCard
            key={run.id}
            run={run}
            highlighted={highlightedId === run.id}
            busy={actionLoading.has(run.id)}
            abortArmed={pendingAbortId === run.id}
            noRunnerOnline={!runnerCoversRepo(runners, run.repositoryId)}
            onOpen={onOpen}
            onAbort={requestAbort}
          />
        ))}
      </div>
    )}
  </section>
);
