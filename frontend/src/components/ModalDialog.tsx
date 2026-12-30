import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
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

const MODAL_BASE_CLASS =
  'overscroll-contain rounded-2xl border border-pine-highlight bg-pine-surface text-pine-text transition-all duration-150 ease-out backdrop:transition-all backdrop:duration-150 motion-reduce:transition-none motion-reduce:backdrop:transition-none starting:scale-95 starting:opacity-0 backdrop:starting:opacity-0 backdrop:starting:backdrop-blur-none';

const MODAL_OPEN_STATE = 'scale-100 opacity-100 backdrop:bg-black/60 backdrop:backdrop-blur-xs';
const MODAL_CLOSING_STATE = 'scale-95 opacity-0 backdrop:bg-black/0 backdrop:backdrop-blur-none';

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
  const closeTimerRef = useRef<number | null>(null);
  const [rendered, setRendered] = useState(isOpen);
  const [closing, setClosing] = useState(false);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      clearCloseTimer();
      setClosing(false);
      setRendered(true);
      return;
    }
    if (!rendered) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setRendered(false);
      setClosing(false);
      return;
    }
    setClosing(true);
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setClosing(false);
      setRendered(false);
    }, 160);
  }, [isOpen, rendered, clearCloseTimer]);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  useDialogScrollLock(rendered);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (rendered) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [rendered]);

  if (!rendered) return null;

  const stateClass = closing ? MODAL_CLOSING_STATE : MODAL_OPEN_STATE;

  return (
    <dialog
      id={id}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledby}
      aria-modal="true"
      ref={dialogRef}
      onClose={() => {
        if (isOpen) onClose();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={dialogBackdropClickHandler(dialogRef, onClose)}
      class={
        className
          ? `${MODAL_BASE_CLASS} ${className} ${stateClass}`
          : `${MODAL_BASE_CLASS} ${stateClass}`
      }
    >
      {children}
    </dialog>
  );
};
