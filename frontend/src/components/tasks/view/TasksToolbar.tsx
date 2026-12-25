import { useState } from 'preact/hooks';
import { faCloudArrowDown, faPlus } from '@fortawesome/free-solid-svg-icons';
import { EFFORT_OPTIONS, resolveModelEffort } from '../../../config/fields';
import { toModelOptions, useModelCatalog } from '../../../state/modelCatalogStore';
import type { GithubSyncOptions } from '../../../api';
import type { ReasoningEffort } from '../../../types';
import { Icon } from '../../Icon';
import { GITHUB_SYNC_UNCONFIGURED_HINT } from './constants';

const EFFORT_LABELS = new Map(EFFORT_OPTIONS.map((option) => [option.value, option.label]));

interface TasksToolbarProps {
  githubSyncConfigured: boolean;
  syncingGithub: boolean;
  repositories?: Array<{ id: string; name: string }>;
  onSyncGithub: (options?: GithubSyncOptions) => void;
  onNewTask: () => void;
}

export const TasksToolbar = ({
  githubSyncConfigured,
  syncingGithub,
  repositories = [],
  onSyncGithub,
  onNewTask,
}: TasksToolbarProps) => {
  const catalog = useModelCatalog();
  const modelOptions = toModelOptions(catalog.models);

  const [selectedRepoId, setSelectedRepoId] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedEffort, setSelectedEffort] = useState<ReasoningEffort>('medium');

  const validRepoId = repositories.some((repo) => repo.id === selectedRepoId) ? selectedRepoId : '';
  const validModel = modelOptions.some((m) => m.value === selectedModel) ? selectedModel : '';
  const effortMeta = validModel ? resolveModelEffort(catalog.models, validModel) : null;
  const supportedEfforts = effortMeta?.supported ?? [];
  const validEffort: ReasoningEffort =
    effortMeta && supportedEfforts.includes(selectedEffort)
      ? selectedEffort
      : (effortMeta?.defaultEffort ?? 'medium');

  const handleModelChange = (nextModel: string) => {
    setSelectedModel(nextModel);
    if (nextModel) {
      setSelectedEffort(resolveModelEffort(catalog.models, nextModel).defaultEffort);
    }
  };

  const handlePull = () => {
    const options: GithubSyncOptions = {};
    if (validRepoId) options.repositoryId = validRepoId;
    if (validModel) options.cascade = [{ model: validModel, effort: validEffort }];
    onSyncGithub(Object.keys(options).length > 0 ? options : undefined);
  };

  const selectClass =
    'min-h-11 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 text-xs font-medium text-pine-text outline-none focus:border-pine-iris disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:text-sm';

  return (
    <div class="flex flex-wrap items-center gap-2 border-b border-pine-highlight pb-4">
      {githubSyncConfigured && repositories.length > 1 && (
        <select
          id="github-sync-repo"
          name="githubSyncRepo"
          aria-label="Repository scope for GitHub issue pull"
          value={validRepoId}
          disabled={syncingGithub}
          onChange={(e) => setSelectedRepoId((e.target as HTMLSelectElement).value)}
          class={`${selectClass} max-w-56`}
        >
          <option value="">All repositories ({repositories.length})</option>
          {repositories.map((repo) => (
            <option key={repo.id} value={repo.id}>
              {repo.name}
            </option>
          ))}
        </select>
      )}
      {githubSyncConfigured && (
        <select
          id="github-sync-model"
          name="githubSyncModel"
          aria-label="Model for pulled GitHub issues"
          title="Model for pulled issues (default resolves at dispatch)"
          value={validModel}
          disabled={syncingGithub}
          onChange={(e) => handleModelChange((e.target as HTMLSelectElement).value)}
          class={`${selectClass} max-w-52`}
        >
          <option value="">Default model</option>
          {modelOptions.map((model) => (
            <option key={model.value} value={model.value}>
              {model.label}
            </option>
          ))}
        </select>
      )}
      {githubSyncConfigured && validModel !== '' && supportedEfforts.length > 0 && (
        <select
          id="github-sync-effort"
          name="githubSyncEffort"
          aria-label="Reasoning effort for pulled GitHub issues"
          value={validEffort}
          disabled={syncingGithub}
          onChange={(e) =>
            setSelectedEffort((e.target as HTMLSelectElement).value as ReasoningEffort)
          }
          class={selectClass}
        >
          {supportedEfforts.map((effort) => (
            <option key={effort} value={effort}>
              {EFFORT_LABELS.get(effort) ?? effort}
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        onClick={handlePull}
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
};
