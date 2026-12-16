import { faRotateRight, faStop, faTrash, faXmark } from '@fortawesome/free-solid-svg-icons';
import { Icon } from './Icon';

interface BulkActionBarProps {
  selectedCount: number;
  busy: boolean;
  onStopAndPause?: () => void;
  onRetryFailed?: () => void;
  onDelete?: () => void;
  onClear: () => void;
  note?: string | null;
}

export const BulkActionBar = ({
  selectedCount,
  busy,
  onStopAndPause,
  onRetryFailed,
  onDelete,
  onClear,
  note,
}: BulkActionBarProps) => {
  const open = selectedCount > 0;

  return (
    <div
      role="toolbar"
      aria-label="Bulk task actions"
      inert={!open}
      class={`flex shrink-0 items-center gap-2 overflow-hidden transition-all duration-200 ease-out ${
        open
          ? 'h-9 max-w-md scale-100 pl-1 opacity-100'
          : 'pointer-events-none h-0 max-w-0 scale-95 pl-0 opacity-0'
      }`}
    >
      <span
        class="font-mono text-xs whitespace-nowrap text-pine-subtle tabular-nums"
        title={note ?? undefined}
      >
        {selectedCount} selected
      </span>

      <div class="flex items-center gap-1.5">
        {onStopAndPause && (
          <button
            type="button"
            tabIndex={open ? 0 : -1}
            onClick={onStopAndPause}
            disabled={busy || !open}
            title="Stop & Pause selected active runs"
            aria-label="Stop and pause selected runs"
            class="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm border border-pine-love/30 bg-pine-love/10 text-pine-love transition-colors hover:bg-pine-love hover:text-pine-base disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon icon={faStop} class="size-3" />
          </button>
        )}

        {onRetryFailed && (
          <button
            type="button"
            tabIndex={open ? 0 : -1}
            onClick={onRetryFailed}
            disabled={busy || !open}
            title="Retry failed runs"
            aria-label="Retry failed runs"
            class="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm border border-pine-highlight bg-pine-overlay text-pine-text transition-colors hover:bg-pine-highlight disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon icon={faRotateRight} class="size-3" />
          </button>
        )}

        {onDelete && (
          <button
            type="button"
            tabIndex={open ? 0 : -1}
            onClick={onDelete}
            disabled={busy || !open}
            title="Delete selected runs"
            aria-label="Delete selected runs"
            class="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm border border-pine-love/30 bg-pine-love/10 text-pine-love transition-colors hover:bg-pine-love hover:text-pine-base disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon icon={faTrash} class="size-3" />
          </button>
        )}

        <button
          type="button"
          tabIndex={open ? 0 : -1}
          onClick={onClear}
          disabled={busy || !open}
          title="Deselect all"
          aria-label="Deselect all"
          class="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm border border-pine-highlight bg-pine-overlay text-pine-subtle transition-colors hover:bg-pine-highlight hover:text-pine-text disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Icon icon={faXmark} class="size-3" />
        </button>
      </div>
    </div>
  );
};
