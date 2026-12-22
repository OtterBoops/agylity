import type { RoutineRepoStrategy } from '../../../types';
import { ComposerSelect } from './ComposerSelect';
import { hintClass, labelClass, REPO_STRATEGY_OPTIONS } from './composerFields';
import type { ComposerMode } from './useComposerForm';

interface ComposerRepositoryFieldProps {
  mode: ComposerMode;
  repositoryId: string;
  repoOptions: Array<{ id: string; name: string }>;
  repoStrategy: RoutineRepoStrategy;
  onRepositoryChange: (value: string) => void;
  onRepoStrategyChange: (value: RoutineRepoStrategy) => void;
}

export const ComposerRepositoryField = ({
  mode,
  repositoryId,
  repoOptions,
  repoStrategy,
  onRepositoryChange,
  onRepoStrategyChange,
}: ComposerRepositoryFieldProps) => {
  if (mode === 'routine') {
    return (
      <div class="flex flex-col gap-1.5">
        <label for="composer-repo-strategy" class={labelClass}>
          Repository Strategy
        </label>
        <ComposerSelect
          id="composer-repo-strategy"
          name="repoStrategy"
          value={repoStrategy}
          onChange={(value) => onRepoStrategyChange(value as RoutineRepoStrategy)}
        >
          {REPO_STRATEGY_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </ComposerSelect>
        <p class={hintClass}>
          {REPO_STRATEGY_OPTIONS.find((option) => option.value === repoStrategy)?.hint}
        </p>
      </div>
    );
  }

  return (
    <div class="flex flex-col gap-1.5">
      <label for="composer-repository" class={labelClass}>
        Repository
      </label>
      <ComposerSelect
        id="composer-repository"
        name="repositoryId"
        value={repositoryId}
        onChange={onRepositoryChange}
        required
      >
        <option value="">Select a repository</option>
        {repoOptions.map((repo) => (
          <option key={repo.id} value={repo.id}>
            {repo.name}
          </option>
        ))}
      </ComposerSelect>
    </div>
  );
};
