import { useEffect, useState } from 'preact/hooks';
import { faCloudArrowDown, faXmark } from '@fortawesome/free-solid-svg-icons';
import type { GithubSyncOptions } from '../../../api';
import type { CascadeHop } from '../../../types';
import { Icon } from '../../Icon';
import { ModalDialog } from '../../ModalDialog';
import { ModelCascadeField } from '../ModelCascadeField';
import { moveOrderedItem } from '../OrderedItemList';
import { ComposerRoutineTargets } from '../composer/ComposerRoutineTargets';

interface PullIssuesModalProps {
  isOpen: boolean;
  syncing: boolean;
  repositories: Array<{ id: string; name: string }>;
  onClose: () => void;
  onPull: (options?: GithubSyncOptions) => void;
}

export const PullIssuesModal = ({
  isOpen,
  syncing,
  repositories,
  onClose,
  onPull,
}: PullIssuesModalProps) => {
  const [repositoryIds, setRepositoryIds] = useState<string[]>([]);
  const [cascade, setCascade] = useState<CascadeHop[]>([]);

  useEffect(() => {
    if (!isOpen) return;
    setRepositoryIds(repositories.map((repo) => repo.id));
    setCascade([]);
  }, [isOpen, repositories]);

  const unaddedRepositories = repositories.filter((repo) => !repositoryIds.includes(repo.id));

  const addRepository = (id: string) =>
    setRepositoryIds((current) => (current.includes(id) ? current : [...current, id]));

  const addAllRepositories = () =>
    setRepositoryIds((current) => {
      const next = [...current];
      for (const repo of repositories) {
        if (!next.includes(repo.id)) next.push(repo.id);
      }
      return next;
    });

  const removeRepository = (id: string) =>
    setRepositoryIds((current) => current.filter((entry) => entry !== id));

  const removeAllRepositories = () => setRepositoryIds([]);

  const moveRepository = (index: number, delta: number) =>
    setRepositoryIds((current) => moveOrderedItem(current, index, delta));

  const handleSubmit = (event: Event) => {
    event.preventDefault();
    if (syncing || repositoryIds.length === 0) return;
    const options: GithubSyncOptions = {};
    if (repositoryIds.length < repositories.length) {
      options.repositoryIds = repositoryIds;
    }
    if (cascade.length > 0) {
      options.cascade = cascade;
    }
    onClose();
    onPull(Object.keys(options).length > 0 ? options : undefined);
  };

  return (
    <ModalDialog
      isOpen={isOpen}
      onClose={onClose}
      id="pull-issues-modal"
      ariaLabelledby="pull-issues-modal-title"
      class="m-auto w-[calc(100%-2rem)] max-w-xl overscroll-contain rounded-2xl border border-pine-highlight bg-pine-surface p-0 transition-all backdrop:bg-black/60 backdrop:backdrop-blur-xs"
    >
      <form onSubmit={handleSubmit} class="flex flex-col gap-5 p-5 sm:p-6">
        <div class="flex items-center justify-between border-b border-pine-highlight/60 pb-3">
          <div class="flex items-center gap-2.5">
            <span class="text-pine-iris">
              <Icon icon={faCloudArrowDown} />
            </span>
            <h2 id="pull-issues-modal-title" class="text-base font-semibold text-pine-text">
              Pull GitHub Issues
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close pull issues modal"
            class="flex size-8 cursor-pointer items-center justify-center rounded-lg text-pine-subtle transition-colors hover:bg-pine-highlight hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
          >
            <Icon icon={faXmark} />
          </button>
        </div>

        <ComposerRoutineTargets
          legend="Repositories"
          emptyHint="No repositories selected. Add at least one repository to pull issues."
          repositoryIds={repositoryIds}
          routineRepoOptions={repositories}
          unaddedRepositories={unaddedRepositories}
          onAddRepository={addRepository}
          onAddAllRepositories={addAllRepositories}
          onRemoveRepository={removeRepository}
          onRemoveAllRepositories={removeAllRepositories}
          onMoveRepository={moveRepository}
        />

        <ModelCascadeField
          id="pullIssuesModelCascade"
          label="Model Cascade (optional)"
          value={cascade}
          onChange={setCascade}
        />

        <div class="flex items-center justify-end gap-2 border-t border-pine-highlight/60 pt-4">
          <button
            type="button"
            onClick={onClose}
            class="min-h-10 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-4 text-xs font-medium text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden sm:min-h-9 sm:text-sm"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={syncing || repositoryIds.length === 0}
            class="flex min-h-10 cursor-pointer items-center gap-1.5 rounded-lg bg-pine-iris px-4 text-xs font-semibold text-pine-base transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:text-sm"
          >
            <Icon icon={faCloudArrowDown} class="size-3.5" />
            <span>{syncing ? 'Pulling...' : 'Pull Issues'}</span>
          </button>
        </div>
      </form>
    </ModalDialog>
  );
};
