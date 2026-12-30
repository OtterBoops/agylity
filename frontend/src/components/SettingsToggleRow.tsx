import type { ComponentChildren } from 'preact';

interface SettingsToggleRowProps {
  title: string;
  description?: string;
  badges?: ComponentChildren;
  controls: ComponentChildren;
  disabled?: boolean;
  flushBottom?: boolean;
}

export const SettingsToggleRow = ({
  title,
  description,
  badges,
  controls,
  disabled = false,
  flushBottom = false,
}: SettingsToggleRowProps) => (
  <div
    class={`flex flex-col gap-3 py-4 first:pt-4 sm:flex-row sm:items-center sm:justify-between ${
      flushBottom ? 'last:pb-0' : ''
    } ${disabled ? 'opacity-60' : ''}`}
  >
    <div class="min-w-0 flex-1">
      <div class="flex flex-wrap items-center gap-2">
        <h4 class="text-sm font-semibold wrap-break-word text-pine-text">{title}</h4>
        {badges}
      </div>
      {description && <p class="mt-0.5 text-xs text-pine-subtle">{description}</p>}
    </div>
    {controls}
  </div>
);
