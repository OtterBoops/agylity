import { faBell, faIdCard, faNetworkWired } from '@fortawesome/free-solid-svg-icons';
import type { ConfigData } from '../../types';
import { Card } from '../../components/Card';
import { Icon } from '../../components/Icon';
import { ToggleSwitch } from '../../components/ToggleSwitch';
import { GeneralSettingsCard } from '../../components/GeneralSettingsCard';
import { PoolGroupPoliciesCard } from '../../components/PoolGroupPoliciesCard';
import { SettingsForm } from '../../components/SettingsForm';
import { SettingsLayout } from '../../components/SettingsLayout';
import { ProvenanceBadge } from '../../components/settings/ProvenanceBadge';
import { INSTANCE_FIELDS, SENTRY_GENERAL_FIELDS } from '../../config/fields';
import { configStore, setDraft } from '../../state/configStore';
import { useStore } from '../../state/store';

interface GeneralViewProps {
  config: ConfigData;
  onChanged: () => void;
}

export const GeneralView = ({ config, onChanged }: GeneralViewProps) => {
  const { drafts } = useStore(configStore);
  const coordinatorEnvLocked = config.sources?.coordinatorEnabled === 'env';
  const isCoordinatorEnabled = Boolean(
    coordinatorEnvLocked
      ? config.resolved?.coordinatorEnabled
      : (drafts.coordinatorEnabled ?? config.resolved?.coordinatorEnabled)
  );

  return (
    <SettingsLayout>
      <SettingsForm
        title="Instance identity"
        icon={faIdCard}
        fields={INSTANCE_FIELDS}
        config={config}
        onSaved={onChanged}
      />

      <GeneralSettingsCard />

      <Card class="flex flex-col gap-3 p-6 sm:flex-row sm:items-center sm:justify-between">
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <Icon icon={faNetworkWired} class="size-4.5 text-pine-iris" />
            <h2 class="text-lg font-semibold text-pine-text">Task Coordinator</h2>
            <ProvenanceBadge source={config.sources?.coordinatorEnabled} />
          </div>
          <p class="mt-1 text-xs text-pine-subtle">
            {isCoordinatorEnabled
              ? 'Autonomous execution and swarm runner dispatch enabled.'
              : 'Quota Sentry only; enable to queue tasks and connect runners.'}
          </p>
        </div>

        <div
          class={`flex shrink-0 items-center gap-2.5 ${coordinatorEnvLocked ? 'opacity-60' : ''}`}
        >
          <span class="text-xs font-medium whitespace-nowrap text-pine-subtle">
            {isCoordinatorEnabled ? 'Enabled' : 'Disabled'}
          </span>
          <ToggleSwitch
            size="sm"
            checked={isCoordinatorEnabled}
            disabled={coordinatorEnvLocked}
            onChange={(next) => setDraft('coordinatorEnabled', next)}
            label="Task Coordinator"
          />
        </div>
      </Card>

      <SettingsForm
        title="Quota Sentry &amp; Alerting"
        icon={faBell}
        fields={SENTRY_GENERAL_FIELDS}
        config={config}
        onSaved={onChanged}
      />

      <PoolGroupPoliciesCard config={config} />
    </SettingsLayout>
  );
};
