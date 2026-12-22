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
  onMoveRepository: (index: number, delta: number) => void;
}

export const ComposerRoutineTargets = ({
  repositoryIds,
  routineRepoOptions,
  unaddedRepositories,
  onAddRepository,
  onAddAllRepositories,
  onRemoveRepository,
  onMoveRepository,
}: ComposerRoutineTargetsProps) => (
  <fieldset class="flex flex-col gap-1.5 md:col-span-2">
    <legend class={labelClass}>Target Repositories</legend>
    <div class="flex flex-col gap-1 rounded-lg border border-pine-highlight bg-pine-base/40 p-1">
      {repositoryIds.length === 0 ? (
        <p class="p-2 text-xs text-pine-subtle">
          No target repositories yet. Add at least one repository.
        </p>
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
