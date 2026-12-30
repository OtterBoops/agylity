import { useState } from 'preact/hooks';
import { faRotateRight, faStop, faTrash, faXmark } from '@fortawesome/free-solid-svg-icons';
import { Button } from './Button';
import { ConfirmDialog } from './ConfirmDialog';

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

  if (selectedCount <= 0) return null;

  return (
    <>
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
              variant="soft"
              size="icon-sm"
              icon={faTrash}
              onClick={() => setConfirmingDelete(true)}
              disabled={busy}
              title="Delete selected runs"
              aria-label="Delete selected runs"
            />
          )}

          <Button
            tone="neutral"
            variant="soft"
            size="icon-sm"
            icon={faXmark}
            onClick={onClear}
            disabled={busy}
            title="Deselect all"
            aria-label="Deselect all"
          />
        </div>
      </div>

      <ConfirmDialog
        isOpen={confirmingDelete}
        title={`Delete ${selectedCount} selected run${selectedCount === 1 ? '' : 's'}?`}
        description="Permanently removes the selected execution records. Active runs will be skipped."
        confirmLabel={busy ? 'Deleting...' : 'Delete'}
        busy={busy}
        onConfirm={() => {
          setConfirmingDelete(false);
          onDelete?.();
        }}
        onCancel={() => setConfirmingDelete(false)}
      />
    </>
  );
};
