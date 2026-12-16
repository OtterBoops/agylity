import { faCheck } from '@fortawesome/free-solid-svg-icons';
import { Icon } from './Icon';

interface CheckboxProps {
  checked: boolean;
  onChange?: () => void;
  ariaLabel: string;
  sizeClass?: string;
}

export const Checkbox = ({
  checked,
  onChange,
  ariaLabel,
  sizeClass = 'size-3.5',
}: CheckboxProps) => (
  <span class={`relative inline-flex shrink-0 items-center justify-center ${sizeClass}`}>
    <input
      type="checkbox"
      aria-label={ariaLabel}
      checked={checked}
      onClick={(event) => event.stopPropagation()}
      onChange={onChange}
      class="peer size-full cursor-pointer appearance-none rounded-sm border border-pine-highlight bg-pine-overlay transition-colors checked:border-pine-iris checked:bg-pine-iris hover:border-pine-subtle focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden"
    />
    <Icon
      icon={faCheck}
      class="pointer-events-none absolute size-2.5 text-pine-base opacity-0 transition-opacity peer-checked:opacity-100"
    />
  </span>
);
