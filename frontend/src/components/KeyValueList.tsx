import type { ComponentChildren } from 'preact';

const cx = (...parts: Array<string | false | null | undefined>): string =>
  parts.filter(Boolean).join(' ');

export interface KeyValueItem {
  label: string;
  value: ComponentChildren;
  valueClass?: string;
}

interface KeyValueListProps {
  items: KeyValueItem[];
  class?: string;
}

export const KeyValueList = ({ items, class: className }: KeyValueListProps) => (
  <dl
    class={cx(
      'flex shrink-0 flex-col divide-y divide-pine-highlight/40 overflow-hidden rounded-xl border border-pine-highlight bg-pine-overlay/20 text-xs',
      className
    )}
  >
    {items.map((item) => (
      <div
        key={item.label}
        class="flex flex-col gap-0.5 px-3 py-2.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4"
      >
        <dt class="text-pine-subtle">{item.label}</dt>
        <dd class={cx('font-mono text-pine-text', item.valueClass)}>{item.value}</dd>
      </div>
    ))}
  </dl>
);
