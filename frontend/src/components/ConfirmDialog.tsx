import type { ComponentChildren } from 'preact';
import { useId } from 'preact/hooks';
import { Button } from './Button';
import { ModalDialog } from './ModalDialog';

interface ConfirmDialogProps {
  isOpen: boolean;
  title: string;
  description: ComponentChildren;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'iris';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmDialog = ({
  isOpen,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'danger',
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) => {
  const titleId = useId();

  return (
    <ModalDialog
      isOpen={isOpen}
      onClose={() => {
        if (!busy) onCancel();
      }}
      ariaLabelledby={titleId}
      class="m-auto w-[calc(100%-2rem)] max-w-md p-6"
    >
      <div class="flex flex-col gap-4">
        <div class="flex flex-col gap-1.5">
          <h3 id={titleId} class="text-base font-semibold text-pine-text">
            {title}
          </h3>
          <div class="text-sm/relaxed wrap-break-word text-pine-subtle">{description}</div>
        </div>
        <div class="flex justify-end gap-2">
          <Button tone="neutral" variant="surface" size="sm" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button tone={tone} variant="solid" size="sm" disabled={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
};
