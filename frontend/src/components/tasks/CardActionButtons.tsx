import { faPlay, faTimes, faTrash } from '@fortawesome/free-solid-svg-icons';
import { Button } from '../Button';

interface CardActionButtonsProps {
  entityLabel: string;
  busy: boolean;
  confirmingDelete: boolean;
  onTrigger?: () => void;
  onAskDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
}

/** Each press stops at the button: the card root underneath opens the editor on click. */
export const CardActionButtons = ({
  entityLabel,
  busy,
  confirmingDelete,
  onTrigger,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
}: CardActionButtonsProps) => (
  <div class="flex shrink-0 items-center gap-1.5">
    {onTrigger && (
      <Button
        tone="foam"
        variant="soft"
        size="icon-sm"
        icon={faPlay}
        onClick={(event) => {
          event.stopPropagation();
          onTrigger();
        }}
        disabled={busy}
        title="Trigger immediate execution with preference chain"
        aria-label={`Trigger ${entityLabel}`}
      />
    )}
    {confirmingDelete ? (
      <>
        <Button
          tone="danger"
          variant="soft"
          size="xs"
          onClick={(event) => {
            event.stopPropagation();
            onConfirmDelete();
          }}
          disabled={busy}
        >
          Delete?
        </Button>
        <Button
          tone="neutral"
          variant="ghost"
          size="icon-sm"
          icon={faTimes}
          iconClass="size-3.5"
          onClick={(event) => {
            event.stopPropagation();
            onCancelDelete();
          }}
          aria-label="Cancel delete"
        />
      </>
    ) : (
      <Button
        tone="danger"
        variant="soft"
        size="icon-sm"
        icon={faTrash}
        onClick={(event) => {
          event.stopPropagation();
          onAskDelete();
        }}
        disabled={busy}
        title="Delete"
        aria-label={`Delete ${entityLabel}`}
      />
    )}
  </div>
);
