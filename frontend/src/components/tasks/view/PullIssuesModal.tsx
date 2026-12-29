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
  const [mode, setMode] = useState<'label' | 'single'>('label');
  const [repositoryIds, setRepositoryIds] = useState<string[]>([]);
  const [cascade, setCascade] = useState<CascadeHop[]>([]);
  const [singleRepoId, setSingleRepoId] = useState(repositories[0]?.id ?? '');
  const [rawIssueNumber, setRawIssueNumber] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setMode('label');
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

  const handleSubmit = (event: Event) => {
    event.preventDefault();
    if (mode === 'single') {
      void handleImportSingle();
      return;
    }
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
          <Button
            tone="neutral"
            variant="ghost"
            size="icon-sm"
            icon={faXmark}
            onClick={onClose}
            aria-label="Close pull issues modal"
          />
        </div>

        <div
          role="tablist"
          aria-label="Import mode"
          class="grid grid-cols-2 gap-1 rounded-lg border border-pine-highlight bg-pine-base p-1"
        >
          {(
            [
              { id: 'label', label: 'By label' },
              { id: 'single', label: 'Single issue' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={mode === tab.id}
              onClick={() => setMode(tab.id)}
              class={`min-h-9 cursor-pointer rounded-md px-3 text-xs font-semibold whitespace-nowrap transition-colors ${
                mode === tab.id
                  ? 'bg-pine-iris text-pine-base'
                  : 'text-pine-subtle hover:bg-pine-overlay/60 hover:text-pine-text'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {mode === 'label' ? (
          <>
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
          </>
        ) : (
          <div class="flex flex-col gap-3">
            {repositories.length > 1 && (
              <div class="flex flex-col gap-1.5">
                <label for="pull-single-repo" class="text-xs font-semibold text-pine-subtle">
                  Repository
                </label>
                <select
                  id="pull-single-repo"
                  aria-label="Repository for single issue import"
                  value={singleRepoId}
                  disabled={importingIssue}
                  onChange={(event) => setSingleRepoId(event.currentTarget.value)}
                  class="min-h-10 w-full rounded-lg border border-pine-highlight bg-pine-base px-3 text-sm text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:opacity-50"
                >
                  {repositories.map((repo) => (
                    <option key={repo.id} value={repo.id}>
                      {repo.name || repo.id}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div class="flex flex-col gap-1.5">
              <label for="pull-single-issue-number" class="text-xs font-semibold text-pine-subtle">
                Issue number
              </label>
              <div class="flex min-h-10 items-center rounded-lg border border-pine-highlight bg-pine-base px-3 focus-within:ring-2 focus-within:ring-pine-iris">
                <Icon icon={faHashtag} class="size-3.5 text-pine-muted" />
                <input
                  id="pull-single-issue-number"
                  type="text"
                  inputMode="numeric"
                  value={rawIssueNumber}
                  disabled={importingIssue}
                  onInput={(event) => setRawIssueNumber(event.currentTarget.value)}
                  placeholder="e.g. 141"
                  aria-label="GitHub issue number"
                  class="w-full bg-transparent pl-2 text-sm text-pine-text placeholder:text-pine-muted focus:outline-hidden disabled:opacity-50"
                />
              </div>
              <p class="text-xs text-pine-subtle">
                Imports any open issue from the selected repository, regardless of label.
              </p>
            </div>
          </div>
        )}

        <div class="flex items-center justify-end gap-2 border-t border-pine-highlight/60 pt-4">
          <Button tone="neutral" variant="soft" size="md" onClick={onClose}>
            Cancel
          </Button>
          {mode === 'label' ? (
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
          ) : (
            <Button
              type="submit"
              tone="iris"
              variant="solid"
              size="md"
              icon={faHashtag}
              loading={importingIssue}
              disabled={!canImportSingle}
            >
              <span>
                {importingIssue
                  ? 'Importing...'
                  : singleIssueNumber !== null
                    ? `Import #${singleIssueNumber}`
                    : 'Import Issue'}
              </span>
            </Button>
          )}
        </div>
      </form>
    </ModalDialog>
  );
};
