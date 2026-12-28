import type { BacklogTaskRecord } from '../../../types';
import { BacklogCard } from '../BacklogCard';
import { CARD_GRID, SECTION } from './constants';
import { ImportIssueForm } from './ImportIssueForm';
import { EmptyCard, SectionHeader } from './Section';

interface BacklogPanelProps {
  loaded: boolean;
  error: string | null;
  items: BacklogTaskRecord[];
  emptyCopy: string;
  finishedCount: number;
  repositories: Array<{ id: string; name: string }>;
  importingIssue: boolean;
  highlightedId: string | null;
  actionId: string | null;
  pendingDelete: string | null;
  repositoryLabel: (repositoryId: string) => string;
  onImportIssue: (repositoryId: string, issueNumber: number) => Promise<boolean>;
  onOpenFinished: () => void;
  onDispatch: (item: BacklogTaskRecord) => void;
  onEdit: (item: BacklogTaskRecord) => void;
  onAskDelete: (id: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
}

export const BacklogPanel = ({
  loaded,
  error,
  items,
  emptyCopy,
  finishedCount,
  repositories,
  importingIssue,
  highlightedId,
  actionId,
  pendingDelete,
  repositoryLabel,
  onImportIssue,
  onOpenFinished,
  onDispatch,
  onEdit,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
}: BacklogPanelProps) => (
  <section aria-labelledby="backlog-heading" class={SECTION}>
    <SectionHeader id="backlog-heading" title="Backlog" count={items.length}>
      <ImportIssueForm
        repositories={repositories}
        importing={importingIssue}
        onImport={onImportIssue}
      />
      {finishedCount > 0 && (
        <button
          type="button"
          onClick={onOpenFinished}
          class="min-h-11 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-2.5 text-xs font-semibold whitespace-nowrap text-pine-subtle transition-colors hover:bg-pine-highlight hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden sm:min-h-8"
        >
          Finished ({finishedCount > 99 ? '99+' : finishedCount})
        </button>
      )}
    </SectionHeader>

    {!loaded ? (
      <EmptyCard>Loading backlog tasks...</EmptyCard>
    ) : items.length === 0 ? (
      <EmptyCard>{error ? `Could not load backlog: ${error}` : emptyCopy}</EmptyCard>
    ) : (
      <div id="backlog-grid" class={CARD_GRID}>
        {items.map((item) => (
          <BacklogCard
            key={item.id}
            item={item}
            repositoryLabel={repositoryLabel(item.repositoryId)}
            highlighted={highlightedId === item.id}
            busy={actionId === item.id}
            confirmingDelete={pendingDelete === item.id}
            onDispatch={() => onDispatch(item)}
            onEdit={() => onEdit(item)}
            onAskDelete={() => onAskDelete(item.id)}
            onConfirmDelete={() => onConfirmDelete(item.id)}
            onCancelDelete={onCancelDelete}
          />
        ))}
      </div>
    )}
  </section>
);
