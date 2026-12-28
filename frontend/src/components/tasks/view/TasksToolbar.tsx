import { faCloudArrowDown, faPlus } from '@fortawesome/free-solid-svg-icons';
import { Button } from '../../Button';
import { GITHUB_SYNC_UNCONFIGURED_HINT } from './constants';

interface TasksToolbarProps {
  githubSyncConfigured: boolean;
  syncingGithub: boolean;
  onSyncGithub: () => void;
  onNewTask: () => void;
}

export const TasksToolbar = ({
  githubSyncConfigured,
  syncingGithub,
  onSyncGithub,
  onNewTask,
}: TasksToolbarProps) => (
  <div class="relative z-20 flex flex-wrap items-center gap-2 border-b border-pine-highlight pb-4">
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
    {!githubSyncConfigured && (
      <span class="order-first w-full text-xs text-pine-subtle sm:w-auto">
        {GITHUB_SYNC_UNCONFIGURED_HINT}
      </span>
    )}
  </div>
);
