import { faChevronDown } from '@fortawesome/free-solid-svg-icons';
import type { ComponentChildren } from 'preact';
import { Icon } from '../../Icon';
import { fieldClass } from './composerFields';

interface ComposerSelectProps {
  id: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  children: ComponentChildren;
}

export const ComposerSelect = ({
  id,
  name,
  value,
  onChange,
  required,
  children,
}: ComposerSelectProps) => (
  <div class="relative">
    <select
      id={id}
      name={name}
      class={`cursor-pointer appearance-none pr-9 ${fieldClass}`}
      value={value}
      onChange={(event) => onChange((event.target as HTMLSelectElement).value)}
      required={required}
    >
      {children}
    </select>
    <Icon
      icon={faChevronDown}
      class="pointer-events-none absolute top-1/2 right-3 size-3 -translate-y-1/2 text-pine-subtle"
    />
  </div>
);
