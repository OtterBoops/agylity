import type { ComponentChildren } from 'preact';

interface CardProps {
  children: ComponentChildren;
  class?: string;
}

export const Card = ({ children, class: className }: CardProps) => (
  <div
    class={['rounded-xl border border-pine-highlight bg-pine-surface', className]
      .filter(Boolean)
      .join(' ')}
  >
    {children}
  </div>
);
