import {
  faClock,
  faCodeBranch,
  faNetworkWired,
  faShieldHalved,
} from '@fortawesome/free-solid-svg-icons';
import type { ConfigData } from '../../types';
import { SettingsForm } from '../../components/SettingsForm';
import { SettingsLayout } from '../../components/SettingsLayout';
import { CoordinatorDisabledCard } from '../../components/settings/CoordinatorDisabledCard';
import { RoutineAuditPanel } from '../../components/tasks/RoutineAuditPanel';
import { DISPATCH_SAFETY_FIELDS, GIT_GITHUB_FIELDS, SCHEDULING_FIELDS } from '../../config/fields';
import { toModelOptions, useModelCatalog } from '../../state/modelCatalogStore';

interface CoordinatorViewProps {
  config: ConfigData;
  onChanged: () => void;
}

export const CoordinatorView = ({ config, onChanged }: CoordinatorViewProps) => {
  const catalog = useModelCatalog();

  if (!config.resolved?.coordinatorEnabled) {
    return (
      <SettingsLayout>
        <CoordinatorDisabledCard
          icon={faNetworkWired}
          title="Task Coordinator"
          statusLabel="Disabled"
          description="The Task Coordinator is currently disabled. Agylity is operating in pure Quota Sentry mode: it monitors both quota windows and fires milestone alerts, but does not dispatch autonomous tasks or accept swarm pull runners."
          ctaSuffix="to queue tasks and register runners."
        />
      </SettingsLayout>
    );
  }

  return (
    <SettingsLayout wide>
      <div class="flex flex-col gap-6">
        <SettingsForm
          title="Model &amp; Quota Safety"
          icon={faShieldHalved}
          fields={DISPATCH_SAFETY_FIELDS}
          config={config}
          onSaved={onChanged}
          modelOptions={toModelOptions(catalog.models)}
        />

        <SettingsForm
          title="Autonomous Scheduling"
          icon={faClock}
          fields={SCHEDULING_FIELDS}
          config={config}
          onSaved={onChanged}
          modelOptions={toModelOptions(catalog.models)}
        />

        <SettingsForm
          title="Git &amp; GitHub"
          icon={faCodeBranch}
          fields={GIT_GITHUB_FIELDS}
          config={config}
          onSaved={onChanged}
        />

        <RoutineAuditPanel />
      </div>
    </SettingsLayout>
  );
};
