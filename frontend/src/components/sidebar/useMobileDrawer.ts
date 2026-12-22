import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useDialogScrollLock } from '../../utils/dialog';

export const useMobileDrawer = () => {
  const [mobileOpen, setMobileOpen] = useState(false);
  const mobileNavRef = useRef<HTMLDialogElement>(null);
  const mobileToggleRef = useRef<HTMLButtonElement>(null);

  const openMobileNav = useCallback(() => {
    const dialog = mobileNavRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    setMobileOpen(true);
  }, []);

  const closeMobileNav = useCallback(() => {
    const dialog = mobileNavRef.current;
    if (dialog?.open) dialog.close();
  }, []);

  useDialogScrollLock(mobileOpen);

  useEffect(() => {
    if (!mobileOpen) return;
    const frame = requestAnimationFrame(() => {
      mobileNavRef.current?.querySelector<HTMLElement>('a[href]')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [mobileOpen]);

  useEffect(() => {
    const query = window.matchMedia('(min-width: 768px)');
    const sync = () => {
      if (query.matches) closeMobileNav();
    };
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [closeMobileNav]);

  const onDialogClose = useCallback(() => {
    setMobileOpen(false);
    mobileToggleRef.current?.focus();
  }, []);

  return {
    mobileOpen,
    mobileNavRef,
    mobileToggleRef,
    openMobileNav,
    closeMobileNav,
    onDialogClose,
  };
};
