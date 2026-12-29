import { faCloudArrowDown, faPlay, faPlus, faStop } from '@fortawesome/free-solid-svg-icons';
import { Button } from '../../Button';
import { GITHUB_SYNC_UNCONFIGURED_HINT } from './constants';

interface TasksToolbarProps {
  githubSyncConfigured: boolean;
  syncingGithub: boolean;
  backlogAutoDispatch: boolean;
  backlogRunArmed: boolean;
  backlogRunBusy: boolean;
  pendingBacklogCount: number;
  onSyncGithub: () => void;
  onToggleBacklogRun: () => void;
  onNewTask: () => void;
}

export const TasksToolbar = ({
  githubSyncConfigured,
  syncingGithub,
  backlogAutoDispatch,
  backlogRunArmed,
  backlogRunBusy,
  pendingBacklogCount,
  onSyncGithub,
  onToggleBacklogRun,
  onNewTask,
}: TasksToolbarProps) => (
  <div class="relative z-20 flex flex-wrap items-center gap-2 border-b border-pine-highlight pb-4">
    <Button
      variant="solid"
      tone="iris"
      size="md"
      icon={faPlus}
      onClick={onNewTask}
      title="Create a run, backlog item or routine"
    >
      <span>New Task</span>
    </Button>
    <Button
      variant="soft"
      tone="neutral"
      size="md"
      icon={faCloudArrowDown}
      loading={syncingGithub}
      onClick={onSyncGithub}
      disabled={!githubSyncConfigured}
      title={
        githubSyncConfigured
          ? 'Pull open GitHub issues labelled for the backlog or import a single issue'
          : GITHUB_SYNC_UNCONFIGURED_HINT
      }
    >
      <span>{syncingGithub ? 'Pulling...' : 'Pull Issues'}</span>
    </Button>
    {!backlogAutoDispatch && (
      <Button
        variant="soft"
        tone={backlogRunArmed ? 'danger' : 'foam'}
        size="md"
        icon={backlogRunArmed ? faStop : faPlay}
        disabled={backlogRunBusy || (!backlogRunArmed && pendingBacklogCount === 0)}
        onClick={onToggleBacklogRun}
        title={
          backlogRunArmed
            ? 'Stop draining queued backlog items after active runs settle'
            : pendingBacklogCount > 0
              ? 'Start draining staged backlog items (respects concurrency, blockers and headroom)'
              : 'No pending backlog items to run'
        }
      >
        <span>{backlogRunArmed ? 'Stop Backlog' : 'Run Backlog'}</span>
      </Button>
    )}
    {!githubSyncConfigured && (
      <span class="order-first w-full text-xs text-pine-subtle sm:w-auto">
        {GITHUB_SYNC_UNCONFIGURED_HINT}
      </span>
    )}
  </div>
);
