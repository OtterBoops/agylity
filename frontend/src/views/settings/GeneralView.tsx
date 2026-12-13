import { useState } from 'preact/hooks';
import { pushErrorToast } from '../../state/toastStore';
import { faNetworkWired } from '@fortawesome/free-solid-svg-icons';
import type { ConfigData } from '../../types';
import { updateConfig } from '../../api';
import { Icon } from '../../components/Icon';
import { ToggleSwitch } from '../../components/ToggleSwitch';
import { GeneralSettingsCard } from '../../components/GeneralSettingsCard';
import { PoolGroupPoliciesCard } from '../../components/PoolGroupPoliciesCard';
import { SettingsForm } from '../../components/SettingsForm';
import { SettingsLayout } from '../../components/SettingsLayout';
import { INSTANCE_FIELDS, SENTRY_GENERAL_FIELDS } from '../../config/fields';

interface GeneralViewProps {
  config: ConfigData;
  onChanged: () => void;
  searchQuery?: string;
}

export const GeneralView = ({ config, onChanged, searchQuery }: GeneralViewProps) => {
  const isCoordinatorEnabled = Boolean(config.resolved?.coordinatorEnabled);
  const [isTogglingCoordinator, setIsTogglingCoordinator] = useState(false);

  const handleToggleCoordinator = async () => {
    setIsTogglingCoordinator(true);
    try {
      await updateConfig({ coordinatorEnabled: !isCoordinatorEnabled });
      onChanged();
    } catch (err: any) {
      const message = err?.message || 'Failed to update the Task Coordinator state';
      pushErrorToast('Could not update the Task Coordinator', message);
    } finally {
      setIsTogglingCoordinator(false);
    }
  };

  return (
    <SettingsLayout>
      <SettingsForm
        title="Instance identity"
        description="The public origin this dashboard is reached at, so links inside Discord and webhook embeds point back here."
        fields={INSTANCE_FIELDS}
        config={config}
        onSaved={onChanged}
        searchQuery={searchQuery}
      />

      <GeneralSettingsCard />

      <div class="rounded-xl border border-pine-highlight bg-pine-surface p-6">
        <div class="flex items-center justify-between gap-4">
          <div class="flex min-w-0 flex-1 items-start gap-3">
            <div class="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border border-pine-highlight bg-pine-overlay/40 text-pine-iris">
              <Icon icon={faNetworkWired} class="size-4.5" />
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <h2 class="text-base font-bold text-pine-text">Task Coordinator</h2>
                {!isCoordinatorEnabled && (
                  <span class="rounded-full border border-pine-highlight bg-pine-overlay px-2.5 py-0.5 text-xs font-bold tracking-wider whitespace-nowrap text-pine-subtle uppercase">
                    Disabled
                  </span>
                )}
              </div>
              <p class="mt-0.5 text-xs text-pine-subtle">
                Enable or disable autonomous background execution and swarm pull runners. When
                disabled, Agylity operates in pure Quota Sentry mode (monitoring &amp; alerting
                only).
              </p>
            </div>
          </div>

          <div class="flex shrink-0 items-center">
            <ToggleSwitch
              checked={isCoordinatorEnabled}
              disabled={isTogglingCoordinator}
              onChange={handleToggleCoordinator}
              label="Task Coordinator"
            />
          </div>
        </div>
      </div>

      <SettingsForm
        title="Quota Sentry &amp; Alerting"
        description="Control how often rolling quota is polled and when milestone warnings fire before a pool reset."
        fields={SENTRY_GENERAL_FIELDS}
        config={config}
        onSaved={onChanged}
        searchQuery={searchQuery}
      />

      <PoolGroupPoliciesCard config={config} onSaved={onChanged} />
    </SettingsLayout>
  );
};
