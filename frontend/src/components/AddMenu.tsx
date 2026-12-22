import { faChevronDown, faPlus, type IconDefinition } from '@fortawesome/free-solid-svg-icons';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from './Icon';

const cx = (...parts: Array<string | false | null | undefined>): string =>
  parts.filter(Boolean).join(' ');

export interface AddMenuAction {
  id: string;
  label: string;
  icon?: IconDefinition;
  iconClass?: string;
  onSelect: () => void;
}

interface AddMenuProps {
  label: string;
  actions: AddMenuAction[];
  bulkAction?: { label: string; onSelect: () => void };
  disabled?: boolean;
  title?: string;
  align?: 'left' | 'right';
  width?: 'sm' | 'md';
  density?: 'compact' | 'comfortable';
}

const buttonClass = (density: AddMenuProps['density']): string =>
  density === 'compact'
    ? 'inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-medium whitespace-nowrap text-pine-text transition-colors hover:border-pine-iris'
    : 'inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-1.5 text-xs font-medium whitespace-nowrap text-pine-text transition-colors hover:border-pine-iris focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50';

export const AddMenu = ({
  label,
  actions,
  bulkAction,
  disabled = false,
  title,
  align = 'left',
  width = 'md',
  density = 'comfortable',
}: AddMenuProps) => {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    // Capture phase so Escape closes the menu without also closing the parent drawer.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const close = () => setOpen(false);

  return (
    <div ref={menuRef} class="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        title={title}
        onClick={() => setOpen((current) => !current)}
        class={buttonClass(density)}
      >
        <Icon icon={faPlus} class="size-3" />
        <span>{label}</span>
        <Icon icon={faChevronDown} class="size-2.5 text-pine-subtle" />
      </button>

      {open && (actions.length > 0 || bulkAction) && (
        <div
          role="menu"
          class={cx(
            'absolute z-20 mt-1.5 overflow-hidden rounded-lg border border-pine-highlight bg-pine-surface py-1 shadow-lg',
            align === 'right' ? 'right-0' : 'left-0',
            width === 'sm' ? 'w-44' : 'w-56'
          )}
        >
          {bulkAction && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                bulkAction.onSelect();
              }}
              class="flex w-full cursor-pointer items-center gap-2 border-b border-pine-highlight/40 px-3 py-2 text-left text-xs font-medium text-pine-iris transition-colors hover:bg-pine-overlay"
            >
              <Icon icon={faPlus} class="size-3" />
              <span>{bulkAction.label}</span>
            </button>
          )}
          {actions.map((action) => (
            <button
              key={action.id}
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                action.onSelect();
              }}
              class="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left text-xs font-medium text-pine-text transition-colors hover:bg-pine-overlay"
            >
              {action.icon && (
                <Icon icon={action.icon} class={cx('size-3.5 shrink-0', action.iconClass)} />
              )}
              <span class="min-w-0 truncate">{action.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
