import { h, type ComponentChildren, type JSX } from 'preact';

const cx = (...parts: Array<string | false | null | undefined>): string =>
  parts.filter(Boolean).join(' ');

type CardTag = 'div' | 'section' | 'article' | 'p';

interface CardProps extends Omit<JSX.HTMLAttributes<HTMLElement>, 'class' | 'children' | 'as'> {
  children?: ComponentChildren;
  class?: string;
  as?: CardTag;
}

export const Card = ({ children, class: className, as = 'div', ...rest }: CardProps) =>
  h(
    as,
    { class: cx('rounded-xl border border-pine-highlight bg-pine-surface', className), ...rest },
    children
  );
