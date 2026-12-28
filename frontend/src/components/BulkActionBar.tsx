import { useEffect, useRef, useState } from 'preact/hooks';
import { faRotateRight, faStop, faTrash, faXmark } from '@fortawesome/free-solid-svg-icons';
import { Button } from './Button';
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
          <Button
            tone="danger"
            variant="soft"
            size="icon-sm"
            icon={faStop}
            onClick={onStopAndPause}
            disabled={busy}
            title="Stop & Pause selected active runs"
            aria-label="Stop and pause selected runs"
          />
        )}

        {onRetryFailed && (
          <Button
            tone="neutral"
            variant="soft"
            size="icon-sm"
            icon={faRotateRight}
            onClick={onRetryFailed}
            disabled={busy}
            title="Retry failed runs"
            aria-label="Retry failed runs"
          />
        )}

        {onDelete && (
          <Button
            tone="danger"
            variant={confirmingDelete ? 'solid' : 'soft'}
            size={confirmingDelete ? 'xs' : 'icon-sm'}
            icon={faTrash}
            onClick={handleDeleteClick}
            disabled={busy}
            title={
              confirmingDelete ? 'Click again to delete selected runs' : 'Delete selected runs'
            }
            aria-label={confirmingDelete ? 'Confirm delete selected runs' : 'Delete selected runs'}
          >
            {confirmingDelete ? 'Confirm?' : undefined}
          </Button>
        )}

        <Button
          tone="neutral"
          variant="soft"
          size="icon-sm"
          icon={faXmark}
          onClick={() => {
            clearConfirm();
            onClear();
          }}
          disabled={busy}
          title="Deselect all"
          aria-label="Deselect all"
        />
      </div>
    </div>
  );
};
