import type { ComponentChildren, JSX } from 'preact';
import { Card } from './Card';

const cx = (...parts: Array<string | false | null | undefined>): string =>
  parts.filter(Boolean).join(' ');

type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined };

interface TableShellProps {
  children: ComponentChildren;
}

export const TableShell = ({ children }: TableShellProps) => (
  <Card class="overflow-hidden">
    <div class="overflow-x-auto">{children}</div>
  </Card>
);

interface TableHeadRowProps {
  children: ComponentChildren;
}

export const TableHeadRow = ({ children }: TableHeadRowProps) => (
  <tr class="h-9 border-b border-pine-highlight/60 bg-pine-overlay/60 text-[11px] font-semibold tracking-wider text-pine-subtle uppercase">
    {children}
  </tr>
);

interface THProps {
  children?: ComponentChildren;
  class?: string;
}

export const TH = ({ children, class: className }: THProps) => (
  <th
    scope="col"
    class={cx('px-3 text-left align-middle font-semibold whitespace-nowrap', className)}
  >
    {children}
  </th>
);

interface TableRowProps
  extends Omit<JSX.HTMLAttributes<HTMLTableRowElement>, 'class'>, DataAttributes {
  children?: ComponentChildren;
  class?: string;
}

export const TableRow = ({ children, class: className, ...rowProps }: TableRowProps) => (
  <tr
    class={cx(
      'h-8 border-b border-pine-highlight/50 last:border-0 hover:bg-pine-overlay/40',
      className
    )}
    {...rowProps}
  >
    {children}
  </tr>
);
