import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { dialogBackdropClickHandler, useDialogScrollLock } from '../utils/dialog';

interface ModalDialogProps {
  isOpen: boolean;
  onClose: () => void;
  id?: string;
  ariaLabel?: string;
  ariaLabelledby?: string;
  class?: string;
  children: ComponentChildren;
}

export const ModalDialog = ({
  isOpen,
  onClose,
  id,
  ariaLabel,
  ariaLabelledby,
  class: className,
  children,
}: ModalDialogProps) => {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useDialogScrollLock(isOpen);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <dialog
      id={id}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledby}
      aria-modal="true"
      ref={dialogRef}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={dialogBackdropClickHandler(dialogRef, onClose)}
      class={className}
    >
      {children}
    </dialog>
  );
};
