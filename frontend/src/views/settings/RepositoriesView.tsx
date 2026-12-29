import { faCodeBranch } from '@fortawesome/free-solid-svg-icons';
import type { ConfigData } from '../../types';
import { RepoEditor } from '../../components/RepoEditor';
import { SettingsLayout } from '../../components/SettingsLayout';
import { CoordinatorDisabledCard } from '../../components/settings/CoordinatorDisabledCard';

interface RepositoriesViewProps {
  config: ConfigData;
  onChanged: () => void;
}

export const RepositoriesView = ({ config, onChanged }: RepositoriesViewProps) => {
  const isCoordinatorEnabled = Boolean(config.resolved?.coordinatorEnabled);

  return (
    <SettingsLayout>
      {!isCoordinatorEnabled ? (
        <CoordinatorDisabledCard
          icon={faCodeBranch}
          title="Repositories"
          description="Enable the Task Coordinator first to register and manage local git repositories for swarm runners."
          ctaSuffix="to manage repositories."
        />
      ) : (
        <RepoEditor config={config} onSaved={onChanged} />
      )}
    </SettingsLayout>
  );
};
