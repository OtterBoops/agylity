import { useEffect, useState } from 'preact/hooks';
import { faCloudArrowDown, faHashtag, faXmark } from '@fortawesome/free-solid-svg-icons';
import type { GithubSyncOptions } from '../../../api';
import type { CascadeHop } from '../../../types';
import { Button } from '../../Button';
import { Icon } from '../../Icon';
import { ModalDialog } from '../../ModalDialog';
import { ModelCascadeField } from '../ModelCascadeField';
import { moveOrderedItem } from '../OrderedItemList';
import { ComposerRoutineTargets } from '../composer/ComposerRoutineTargets';

export const parseIssueNumberInput = (raw: string): number | null => {
  const cleaned = raw.trim().replace(/^#/, '');
  if (!/^\d+$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

interface PullIssuesModalProps {
  isOpen: boolean;
  syncing: boolean;
  importingIssue: boolean;
  repositories: Array<{ id: string; name: string }>;
  onClose: () => void;
  onPull: (options?: GithubSyncOptions) => void;
  onImportIssue: (repositoryId: string, issueNumber: number) => Promise<boolean>;
}

export const PullIssuesModal = ({
  isOpen,
  syncing,
  importingIssue,
  repositories,
  onClose,
  onPull,
  onImportIssue,
}: PullIssuesModalProps) => {
  const [repositoryIds, setRepositoryIds] = useState<string[]>([]);
  const [cascade, setCascade] = useState<CascadeHop[]>([]);
  const [singleRepoId, setSingleRepoId] = useState(repositories[0]?.id ?? '');
  const [rawIssueNumber, setRawIssueNumber] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setRepositoryIds([]);
    setCascade([]);
    setSingleRepoId(repositories[0]?.id ?? '');
    setRawIssueNumber('');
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

  const singleIssueNumber = parseIssueNumberInput(rawIssueNumber);
  const canImportSingle = !importingIssue && Boolean(singleRepoId) && singleIssueNumber !== null;

  const handleImportSingle = async () => {
    if (!canImportSingle || singleIssueNumber === null) return;
    const ok = await onImportIssue(singleRepoId, singleIssueNumber);
    if (ok) {
      setRawIssueNumber('');
      onClose();
    }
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

        <div class="flex flex-col gap-2 border-t border-pine-highlight/60 pt-4">
          <span class="text-xs font-semibold text-pine-subtle">Or import a single issue</span>
          <div class="flex flex-wrap items-center gap-2">
            {repositories.length > 1 && (
              <select
                aria-label="Repository for single issue import"
                value={singleRepoId}
                disabled={importingIssue}
                onChange={(event) => setSingleRepoId(event.currentTarget.value)}
                class="min-h-9 max-w-52 flex-1 rounded-lg border border-pine-highlight bg-pine-base px-2.5 text-xs text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:opacity-50"
              >
                {repositories.map((repo) => (
                  <option key={repo.id} value={repo.id}>
                    {repo.name || repo.id}
                  </option>
                ))}
              </select>
            )}
            <div class="flex min-h-9 w-36 items-center rounded-lg border border-pine-highlight bg-pine-base px-2.5 focus-within:ring-2 focus-within:ring-pine-iris">
              <Icon icon={faHashtag} class="size-3 text-pine-muted" />
              <input
                type="text"
                inputMode="numeric"
                value={rawIssueNumber}
                disabled={importingIssue}
                onInput={(event) => setRawIssueNumber(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && canImportSingle) {
                    event.preventDefault();
                    void handleImportSingle();
                  }
                }}
                placeholder="issue number"
                aria-label="GitHub issue number"
                class="w-full bg-transparent pl-1.5 text-xs text-pine-text placeholder:text-pine-muted focus:outline-hidden disabled:opacity-50"
              />
            </div>
            <Button
              tone="neutral"
              variant="soft"
              size="sm"
              loading={importingIssue}
              disabled={!canImportSingle}
              onClick={() => void handleImportSingle()}
            >
              {importingIssue ? 'Importing...' : 'Import #'}
            </Button>
          </div>
        </div>

        <div class="flex items-center justify-end gap-2 border-t border-pine-highlight/60 pt-4">
          <Button tone="neutral" variant="soft" size="md" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            tone="iris"
            variant="solid"
            size="md"
            icon={faCloudArrowDown}
            loading={syncing}
            disabled={repositoryIds.length === 0}
          >
            <span>{syncing ? 'Pulling...' : 'Pull Issues'}</span>
          </Button>
        </div>
      </form>
    </ModalDialog>
  );
};
