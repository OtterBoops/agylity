import { useEffect, useRef, useState } from 'preact/hooks';
import { faRotateRight, faStop, faTrash, faXmark } from '@fortawesome/free-solid-svg-icons';
import { Icon } from './Icon';
import { ABORT_CONFIRM_WINDOW_MS } from './tasks/view/constants';

interface BulkActionBarProps {
  selectedCount: number;
  busy: boolean;
  onStopAndPause?: () => void;
  onRetryFailed?: () => void;
  onDelete?: () => void;
  onClear: () => void;
}

export const BulkActionBar = ({
  selectedCount,
  busy,
  onStopAndPause,
  onRetryFailed,
  onDelete,
  onClear,
}: BulkActionBarProps) => {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearConfirm = () => {
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setConfirmingDelete(false);
  };

  useEffect(() => {
    clearConfirm();
  }, [selectedCount, busy]);

  useEffect(() => () => clearConfirm(), []);

  if (selectedCount <= 0) return null;

  const handleDeleteClick = () => {
    if (!onDelete) return;
    if (confirmingDelete) {
      clearConfirm();
      onDelete();
      return;
    }
    setConfirmingDelete(true);
    if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    confirmTimerRef.current = setTimeout(() => {
      confirmTimerRef.current = null;
      setConfirmingDelete(false);
    }, ABORT_CONFIRM_WINDOW_MS);
  };

  return (
    <div
      role="toolbar"
      aria-label="Bulk task actions"
      class="flex h-9 max-w-md shrink-0 items-center gap-2 overflow-hidden pl-1"
    >
      <span class="font-mono text-xs whitespace-nowrap text-pine-subtle tabular-nums">
        {selectedCount} selected
      </span>

      <div class="flex items-center gap-1.5">
        {onStopAndPause && (
          <button
            type="button"
            onClick={onStopAndPause}
            disabled={busy}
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
            onClick={onRetryFailed}
            disabled={busy}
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
            onClick={handleDeleteClick}
            disabled={busy}
            title={
              confirmingDelete ? 'Click again to delete selected runs' : 'Delete selected runs'
            }
            aria-label={confirmingDelete ? 'Confirm delete selected runs' : 'Delete selected runs'}
            class={
              confirmingDelete
                ? 'inline-flex h-7 cursor-pointer items-center justify-center gap-1 rounded-sm border border-pine-love bg-pine-love px-2 text-xs font-semibold whitespace-nowrap text-pine-base transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40'
                : 'inline-flex size-7 cursor-pointer items-center justify-center rounded-sm border border-pine-love/30 bg-pine-love/10 text-pine-love transition-colors hover:bg-pine-love hover:text-pine-base disabled:cursor-not-allowed disabled:opacity-40'
            }
          >
            <Icon icon={faTrash} class="size-3" />
            {confirmingDelete && <span>Confirm?</span>}
          </button>
        )}

        <button
          type="button"
          onClick={() => {
            clearConfirm();
            onClear();
          }}
          disabled={busy}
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
