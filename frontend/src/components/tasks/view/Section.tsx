import type { ComponentChildren } from 'preact';
import { Card } from '../../Card';

interface SectionHeaderProps {
  id: string;
  title: string;
  count: number;
  children?: ComponentChildren;
}

export const SectionHeader = ({ id, title, count, children }: SectionHeaderProps) => (
  <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
    <h2 id={id} class="text-sm font-semibold text-pine-text">
      {title}
      <span class="ml-1 text-pine-muted">({count})</span>
    </h2>
    <div class="flex flex-wrap items-center gap-2">{children}</div>
  </div>
);

export const EmptyCard = ({ children }: { children: ComponentChildren }) => (
  <Card class="p-6 text-center text-sm text-pine-subtle">{children}</Card>
);
