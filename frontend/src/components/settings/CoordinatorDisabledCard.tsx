import type { ComponentChildren } from 'preact';
import { faArrowRight, type IconDefinition } from '@fortawesome/free-solid-svg-icons';
import { Link } from 'preact-router/match';
import { Card } from '../Card';
import { Icon } from '../Icon';

interface CoordinatorDisabledCardProps {
  icon: IconDefinition;
  title: string;
  statusLabel?: string;
  extraBadge?: ComponentChildren;
  description: string;
  ctaSuffix: string;
}

export const CoordinatorDisabledCard = ({
  icon,
  title,
  statusLabel = 'Coordinator Off',
  extraBadge,
  description,
  ctaSuffix,
}: CoordinatorDisabledCardProps) => (
  <Card class="p-6">
    <div class="mb-1 flex flex-wrap items-center gap-2">
      <Icon icon={icon} class="size-5 text-pine-subtle" />
      <h2 class="text-lg font-semibold text-pine-text">{title}</h2>
      {extraBadge}
      <span class="rounded-full border border-pine-highlight bg-pine-overlay px-2.5 py-0.5 text-xs font-bold tracking-wider whitespace-nowrap text-pine-subtle uppercase">
        {statusLabel}
      </span>
    </div>
    <p class="mt-1 text-sm text-pine-subtle">{description}</p>
    <p class="mt-2 text-sm text-pine-subtle">
      Enable it from{' '}
      <Link
        href="/settings/general"
        class="inline-flex items-center gap-1 font-semibold text-pine-iris transition-colors hover:text-pine-foam"
      >
        <span>General Settings</span>
        <Icon icon={faArrowRight} class="size-3" />
      </Link>{' '}
      {ctaSuffix}
    </p>
  </Card>
);
