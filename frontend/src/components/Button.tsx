import type { IconDefinition } from '@fortawesome/free-solid-svg-icons';
import type { ComponentChildren, JSX } from 'preact';
import { Icon } from './Icon';

export type ButtonVariant = 'solid' | 'soft' | 'surface' | 'ghost';
export type ButtonTone = 'neutral' | 'iris' | 'foam' | 'danger';
export type ButtonSize = 'md' | 'sm' | 'xs' | 'icon' | 'icon-sm';

export interface ButtonProps extends Omit<
  JSX.ButtonHTMLAttributes<HTMLButtonElement>,
  'size' | 'class' | 'className'
> {
  variant?: ButtonVariant;
  tone?: ButtonTone;
  size?: ButtonSize;
  icon?: IconDefinition;
  iconClass?: string;
  loading?: boolean;
  class?: string;
  children?: ComponentChildren;
}

const BASE =
  'inline-flex shrink-0 cursor-pointer items-center justify-center border font-semibold whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50';

const RING_BY_TONE: Record<ButtonTone, string> = {
  neutral: 'focus-visible:ring-pine-iris',
  iris: 'focus-visible:ring-pine-iris',
  foam: 'focus-visible:ring-pine-foam',
  danger: 'focus-visible:ring-pine-love',
};

// Literal class strings (never interpolated) so Tailwind v4's static scanner extracts every utility.
const APPEARANCE: Record<ButtonTone, Record<ButtonVariant, string>> = {
  neutral: {
    solid: 'border-transparent bg-pine-text text-pine-base hover:opacity-90',
    soft: 'border-pine-highlight bg-pine-overlay text-pine-text hover:bg-pine-highlight',
    surface: 'border-pine-highlight bg-pine-surface text-pine-text hover:bg-pine-overlay',
    ghost:
      'border-pine-highlight bg-transparent text-pine-subtle hover:bg-pine-overlay hover:text-pine-text',
  },
  iris: {
    solid: 'border-transparent bg-pine-iris text-pine-base hover:opacity-90',
    soft: 'border-pine-iris/40 bg-pine-iris/15 text-pine-iris hover:bg-pine-iris hover:text-pine-base',
    surface: 'border-pine-iris/40 bg-pine-surface text-pine-iris hover:bg-pine-overlay',
    ghost: 'border-transparent bg-transparent text-pine-iris hover:bg-pine-iris/15',
  },
  foam: {
    solid: 'border-transparent bg-pine-foam text-pine-base hover:opacity-90',
    soft: 'border-pine-foam/30 bg-pine-foam/10 text-pine-foam hover:bg-pine-foam hover:text-pine-base',
    surface: 'border-pine-foam/30 bg-pine-surface text-pine-foam hover:bg-pine-overlay',
    ghost: 'border-transparent bg-transparent text-pine-foam hover:bg-pine-foam/15',
  },
  danger: {
    solid: 'border-pine-love bg-pine-love text-pine-base hover:opacity-90',
    soft: 'border-pine-love/35 bg-pine-love/10 text-pine-love hover:bg-pine-love hover:text-pine-base',
    surface: 'border-pine-love/35 bg-pine-surface text-pine-love hover:bg-pine-love/15',
    ghost: 'border-transparent bg-transparent text-pine-love hover:bg-pine-love/15',
  },
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  md: 'min-h-11 gap-1.5 rounded-lg px-3.5 text-xs sm:min-h-9 sm:text-sm',
  sm: 'min-h-11 gap-1.5 rounded-lg px-3 text-xs sm:min-h-8',
  xs: 'min-h-11 gap-1 rounded-sm px-2 text-xs sm:min-h-7',
  icon: 'size-9 rounded-lg',
  'icon-sm': 'size-11 rounded-sm sm:size-7',
};

const DEFAULT_ICON_CLASS: Record<ButtonSize, string> = {
  md: 'size-3.5',
  sm: 'size-3',
  xs: 'size-3',
  icon: 'size-3.5',
  'icon-sm': 'size-3',
};

export const Button = ({
  variant = 'soft',
  tone = 'neutral',
  size = 'md',
  icon,
  iconClass,
  loading = false,
  disabled,
  type = 'button',
  class: extraClass,
  children,
  ...rest
}: ButtonProps) => {
  const iconCls = `${DEFAULT_ICON_CLASS[size]}${loading ? ' animate-spin' : ''}${iconClass ? ` ${iconClass}` : ''}`;
  return (
    <button
      type={type}
      disabled={Boolean(disabled) || loading}
      aria-busy={loading || undefined}
      class={[BASE, RING_BY_TONE[tone], APPEARANCE[tone][variant], SIZE_CLASSES[size], extraClass]
        .filter(Boolean)
        .join(' ')}
      {...rest}
    >
      {icon && <Icon icon={icon} class={iconCls} />}
      {children}
    </button>
  );
};
