import { faArrowRight, faNetworkWired } from '@fortawesome/free-solid-svg-icons';
import { Link } from 'preact-router/match';
import type { ConfigData } from '../../types';
import { Icon } from '../../components/Icon';
import { SettingsForm } from '../../components/SettingsForm';
import { SettingsLayout } from '../../components/SettingsLayout';
import { DISPATCH_SAFETY_FIELDS, GIT_GITHUB_FIELDS, SCHEDULING_FIELDS } from '../../config/fields';
import { toModelOptions, useModelCatalog } from '../../state/modelCatalogStore';

interface CoordinatorViewProps {
  config: ConfigData;
  onChanged: () => void;
  searchQuery?: string;
}

export const CoordinatorView = ({ config, onChanged, searchQuery }: CoordinatorViewProps) => {
  const catalog = useModelCatalog();

  if (!config.resolved?.coordinatorEnabled) {
    return (
      <SettingsLayout>
        <div class="rounded-xl border border-pine-highlight bg-pine-surface p-6">
          <div class="mb-1 flex flex-wrap items-center gap-2">
            <Icon icon={faNetworkWired} class="size-5 text-pine-subtle" />
            <h2 class="text-lg font-semibold text-pine-text">Task Coordinator</h2>
            <span class="rounded-full border border-pine-highlight bg-pine-overlay px-2.5 py-0.5 text-xs font-bold tracking-wider whitespace-nowrap text-pine-subtle uppercase">
              Disabled
            </span>
          </div>
          <p class="mt-1 text-sm text-pine-subtle">
            The Task Coordinator is currently disabled. Agylity is operating in pure Quota Sentry
            mode: it monitors both quota windows and fires milestone alerts, but does not dispatch
            autonomous tasks or accept swarm pull runners.
          </p>
          <p class="mt-2 text-sm text-pine-subtle">
            Enable it from{' '}
            <Link
              href="/settings#general"
              class="inline-flex items-center gap-1 font-semibold text-pine-iris transition-colors hover:text-pine-foam"
            >
              <span>General Settings</span>
              <Icon icon={faArrowRight} class="size-3" />
            </Link>{' '}
            to queue tasks and register runners.
          </p>
        </div>
      </SettingsLayout>
    );
  }

  return (
    <SettingsLayout>
      <SettingsForm
        title="Model &amp; Quota Safety"
        description="What a dispatch lands on, and the floor that blocks it instead of spending paid credits."
        fields={DISPATCH_SAFETY_FIELDS}
        config={config}
        onSaved={onChanged}
        modelOptions={toModelOptions(catalog.models)}
        searchQuery={searchQuery}
      />

      <SettingsForm
        title="Git &amp; GitHub"
        description="The identity runners commit as, the token they push with, and what a finished run is allowed to publish."
        fields={GIT_GITHUB_FIELDS}
        config={config}
        onSaved={onChanged}
        searchQuery={searchQuery}
      />

      <SettingsForm
        title="Autonomous Scheduling"
        description="Routine automation, the pre-reset burn window, and how much backlog work may run at once."
        fields={SCHEDULING_FIELDS}
        config={config}
        onSaved={onChanged}
        modelOptions={toModelOptions(catalog.models)}
        searchQuery={searchQuery}
      />
    </SettingsLayout>
  );
};
