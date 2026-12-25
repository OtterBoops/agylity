import { AddMenu } from '../../AddMenu';
import { OrderedItemList, OrderedItemRow } from '../OrderedItemList';
import { hintClass, labelClass } from './composerFields';

interface ComposerRoutineTargetsProps {
  repositoryIds: string[];
  routineRepoOptions: Array<{ id: string; name: string }>;
  unaddedRepositories: Array<{ id: string; name: string }>;
  onAddRepository: (id: string) => void;
  onAddAllRepositories: () => void;
  onRemoveRepository: (id: string) => void;
  onRemoveAllRepositories?: () => void;
  onMoveRepository: (index: number, delta: number) => void;
  legend?: string;
  emptyHint?: string;
}

const bulkButtonClass =
  'min-h-8 cursor-pointer rounded-md border border-pine-highlight bg-pine-overlay px-2.5 text-xs font-medium text-pine-subtle transition-colors hover:border-pine-iris/60 hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden';

export const ComposerRoutineTargets = ({
  repositoryIds,
  routineRepoOptions,
  unaddedRepositories,
  onAddRepository,
  onAddAllRepositories,
  onRemoveRepository,
  onRemoveAllRepositories,
  onMoveRepository,
  legend = 'Target Repositories',
  emptyHint = 'No target repositories yet. Add at least one repository.',
}: ComposerRoutineTargetsProps) => (
  <fieldset class="flex flex-col gap-1.5 md:col-span-2">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <legend class={labelClass}>{legend}</legend>
      <div class="flex items-center gap-1.5">
        {unaddedRepositories.length > 0 && (
          <button type="button" onClick={onAddAllRepositories} class={bulkButtonClass}>
            Add all
          </button>
        )}
        {repositoryIds.length > 0 && onRemoveAllRepositories && (
          <button type="button" onClick={onRemoveAllRepositories} class={bulkButtonClass}>
            Remove all
          </button>
        )}
      </div>
    </div>
    <div class="flex flex-col gap-1 rounded-lg border border-pine-highlight bg-pine-base/40 p-1">
      {repositoryIds.length === 0 ? (
        <p class="p-2 text-xs text-pine-subtle">{emptyHint}</p>
      ) : (
        <OrderedItemList>
          {repositoryIds.map((id, index) => {
            const name = routineRepoOptions.find((repo) => repo.id === id)?.name ?? id;
            return (
              <OrderedItemRow
                key={id}
                index={index}
                count={repositoryIds.length}
                indexLabel={`#${index + 1}`}
                name={name}
                onMove={(delta) => onMoveRepository(index, delta)}
                onRemove={() => onRemoveRepository(id)}
                removeLabel={`Remove ${name} from the targets`}
              />
            );
          })}
        </OrderedItemList>
      )}
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <AddMenu
        label="Add repository"
        align="left"
        width="md"
        density="comfortable"
        disabled={unaddedRepositories.length === 0}
        title={
          unaddedRepositories.length === 0
            ? 'All configured repositories are already added'
            : undefined
        }
        bulkAction={
          unaddedRepositories.length > 1
            ? {
                label: `Add all (${unaddedRepositories.length})`,
                onSelect: onAddAllRepositories,
              }
            : undefined
        }
        actions={unaddedRepositories.map((repo) => ({
          id: repo.id,
          label: repo.name,
          onSelect: () => onAddRepository(repo.id),
        }))}
      />
      {routineRepoOptions.length === 0 ? (
        <span class={hintClass}>No repositories configured.</span>
      ) : (
        unaddedRepositories.length === 0 && <span class={hintClass}>All repositories added.</span>
      )}
    </div>
  </fieldset>
);
