import { faArrowDown, faArrowUp, faXmark } from '@fortawesome/free-solid-svg-icons';
import type { ComponentChildren } from 'preact';
import { Icon } from '../Icon';

const cx = (...parts: Array<string | false | null | undefined>): string =>
  parts.filter(Boolean).join(' ');

const chipButtonClass =
  'inline-flex min-h-8 min-w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-pine-muted transition-colors hover:bg-pine-highlight/40 hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-30';

export const moveOrderedItem = <T,>(items: T[], index: number, delta: number): T[] => {
  const target = index + delta;
  if (target < 0 || target >= items.length) return items;
  const next = [...items];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
};

interface OrderedItemListProps {
  labelledBy?: string;
  class?: string;
  children: ComponentChildren;
}

export const OrderedItemList = ({
  labelledBy,
  class: className,
  children,
}: OrderedItemListProps) => (
  <ol aria-labelledby={labelledBy} class={cx('flex flex-col gap-1', className)}>
    {children}
  </ol>
);

interface OrderedItemRowProps {
  index: number;
  count: number;
  indexLabel: string;
  indexClass?: string;
  name: string;
  details?: ComponentChildren;
  trailing?: (controls: ComponentChildren) => ComponentChildren;
  controlsClass?: string;
  onMove: (delta: number) => void;
  onRemove: () => void;
  removeLabel: string;
}

export const OrderedItemRow = ({
  index,
  count,
  indexLabel,
  indexClass = 'w-6',
  name,
  details,
  trailing,
  controlsClass = 'ml-auto flex shrink-0 items-center',
  onMove,
  onRemove,
  removeLabel,
}: OrderedItemRowProps) => {
  const controls = (
    <span class={controlsClass}>
      <button
        type="button"
        class={chipButtonClass}
        onClick={() => onMove(-1)}
        disabled={index === 0}
        aria-label={`Move ${name} up`}
      >
        <Icon icon={faArrowUp} class="size-3" />
      </button>
      <button
        type="button"
        class={chipButtonClass}
        onClick={() => onMove(1)}
        disabled={index === count - 1}
        aria-label={`Move ${name} down`}
      >
        <Icon icon={faArrowDown} class="size-3" />
      </button>
      <button type="button" class={chipButtonClass} onClick={onRemove} aria-label={removeLabel}>
        <Icon icon={faXmark} class="size-3" />
      </button>
    </span>
  );

  return (
    <li class="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-pine-overlay px-2 py-1">
      <span class={cx('shrink-0 font-mono text-xs text-pine-subtle', indexClass)}>
        {indexLabel}
      </span>
      <span class="min-w-0 flex-1 truncate text-xs font-medium text-pine-text">{name}</span>
      {details}
      {trailing ? trailing(controls) : controls}
    </li>
  );
};
