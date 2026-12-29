import { AddMenu } from '../../AddMenu';
import { moveOrderedItem, OrderedItemList, OrderedItemRow } from '../OrderedItemList';
import { hintClass, labelClass } from './composerFields';

interface ComposerRoutineTargetsProps {
  repositoryIds: string[];
  options: Array<{ id: string; name: string }>;
  onChange: (next: string[]) => void;
  legend?: string;
  emptyHint?: string;
}

const bulkButtonClass =
  'min-h-8 cursor-pointer rounded-md border border-pine-highlight bg-pine-overlay px-2.5 text-xs font-medium text-pine-subtle transition-colors hover:border-pine-iris/60 hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden';

export const ComposerRoutineTargets = ({
  repositoryIds,
  options,
  onChange,
  legend = 'Target Repositories',
  emptyHint = 'No target repositories yet. Add at least one repository.',
}: ComposerRoutineTargetsProps) => {
  const unaddedRepositories = options.filter((repo) => !repositoryIds.includes(repo.id));

  const addRepository = (id: string) =>
    onChange(repositoryIds.includes(id) ? repositoryIds : [...repositoryIds, id]);

  const addAllRepositories = () =>
    onChange([...repositoryIds, ...unaddedRepositories.map((repo) => repo.id)]);

  const removeRepository = (id: string) => onChange(repositoryIds.filter((entry) => entry !== id));

  const removeAllRepositories = () => onChange([]);

  const moveRepository = (index: number, delta: number) =>
    onChange(moveOrderedItem(repositoryIds, index, delta));

  return (
    <fieldset class="flex flex-col gap-1.5 md:col-span-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <legend class={labelClass}>{legend}</legend>
        <div class="flex items-center gap-1.5">
          {unaddedRepositories.length > 0 && (
            <button type="button" onClick={addAllRepositories} class={bulkButtonClass}>
              Add all
            </button>
          )}
          {repositoryIds.length > 0 && (
            <button type="button" onClick={removeAllRepositories} class={bulkButtonClass}>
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
              const name = options.find((repo) => repo.id === id)?.name ?? id;
              return (
                <OrderedItemRow
                  key={id}
                  index={index}
                  count={repositoryIds.length}
                  indexLabel={`#${index + 1}`}
                  name={name}
                  onMove={(delta) => moveRepository(index, delta)}
                  onRemove={() => removeRepository(id)}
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
                  onSelect: addAllRepositories,
                }
              : undefined
          }
          actions={unaddedRepositories.map((repo) => ({
            id: repo.id,
            label: repo.name,
            onSelect: () => addRepository(repo.id),
          }))}
        />
        {options.length === 0 ? (
          <span class={hintClass}>No repositories configured.</span>
        ) : (
          unaddedRepositories.length === 0 && <span class={hintClass}>All repositories added.</span>
        )}
      </div>
    </fieldset>
  );
};
