import { faCloudArrowDown, faPlus } from '@fortawesome/free-solid-svg-icons';
import { Icon } from '../../Icon';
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
  <div class="flex flex-wrap items-center gap-2 border-b border-pine-highlight pb-4">
    <button
      type="button"
      onClick={onSyncGithub}
      disabled={!githubSyncConfigured || syncingGithub}
      class="flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3.5 text-xs font-semibold text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:text-sm"
      title={
        githubSyncConfigured
          ? 'Pull open GitHub issues labelled for the backlog'
          : GITHUB_SYNC_UNCONFIGURED_HINT
      }
    >
      <Icon icon={faCloudArrowDown} class={`size-3.5 ${syncingGithub ? 'animate-pulse' : ''}`} />
      <span>{syncingGithub ? 'Pulling...' : 'Pull Issues'}</span>
    </button>
    <button
      type="button"
      onClick={onNewTask}
      class="flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-pine-iris px-3.5 text-xs font-semibold text-pine-base transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden sm:min-h-9 sm:text-sm"
      title="Create a run, backlog item or routine"
    >
      <Icon icon={faPlus} class="size-3.5" />
      <span>New Task</span>
    </button>
    {!githubSyncConfigured && (
      <span class="order-first w-full text-xs text-pine-subtle sm:w-auto">
        {GITHUB_SYNC_UNCONFIGURED_HINT}
      </span>
    )}
  </div>
);
