import { useState, useCallback } from 'preact/hooks';
import { faMinus, faNetworkWired, faPlus } from '@fortawesome/free-solid-svg-icons';
import type { ConfigData, SwarmRunnerRecord } from '../../types';
import { getRunners, revokeRunner, setRunnerEnabled } from '../../api';
import { Button } from '../../components/Button';
import { Icon } from '../../components/Icon';
import { Card } from '../../components/Card';
import { RunnerRegistrationPanel } from '../../components/RunnerRegistrationPanel';
import { SwarmRunnersGrid } from '../../components/SwarmRunnersGrid';
import { SettingsLayout } from '../../components/SettingsLayout';
import { CoordinatorDisabledCard } from '../../components/settings/CoordinatorDisabledCard';
import { pushErrorToast } from '../../state/toastStore';
import { useVisibilityPoll } from '../../utils/useVisibilityPoll';

interface RunnersViewProps {
  config: ConfigData;
}

export const RunnersView = ({ config }: RunnersViewProps) => {
  const [runners, setRunners] = useState<SwarmRunnerRecord[]>([]);
  // Optimistic until the first poll answers: a transient failure must not accuse the config.
  const [credentialsAvailable, setCredentialsAvailable] = useState(true);
  const [showRegisterPanel, setShowRegisterPanel] = useState(false);

  const isCoordinatorEnabled = Boolean(config.resolved?.coordinatorEnabled);

  const refreshRunners = useCallback(() => {
    getRunners()
      .then((next) => {
        setRunners(next.runners);
        setCredentialsAvailable(next.credentialsAvailable);
      })
      .catch(() => {
        // Keep the last known fleet: a failed poll is not an empty one.
      });
  }, []);

  useVisibilityPoll(refreshRunners, 8000, { enabled: isCoordinatorEnabled });

  // A refused write must say so: the grid would otherwise keep showing the old state as success.
  const handleToggleRunnerEnabled = async (runner: SwarmRunnerRecord) => {
    try {
      await setRunnerEnabled(runner.runnerId, !runner.enabled);
    } catch (err) {
      pushErrorToast(
        runner.enabled ? 'Could not disable runner' : 'Could not enable runner',
        err instanceof Error ? err.message : 'The control plane refused the request.'
      );
      return;
    }
    refreshRunners();
  };

  const handleRevokeRunner = async (runner: SwarmRunnerRecord) => {
    try {
      await revokeRunner(runner.runnerId);
    } catch (err) {
      pushErrorToast(
        'Could not revoke runner',
        err instanceof Error ? err.message : 'The control plane refused the request.'
      );
      return;
    }
    refreshRunners();
  };

  const coordinatorOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://agylity:8484';

  if (!isCoordinatorEnabled) {
    return (
      <SettingsLayout>
        <CoordinatorDisabledCard
          icon={faNetworkWired}
          title="Runners"
          description="Enable the Task Coordinator first to register and manage swarm pull runners."
          ctaSuffix="to accept runners."
        />
      </SettingsLayout>
    );
  }

  return (
    <SettingsLayout>
      <Card class="flex flex-col gap-4 p-4">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div class="mb-1 flex flex-wrap items-center gap-2">
              <Icon icon={faNetworkWired} class="size-5 text-pine-iris" />
              <h2 class="text-lg font-semibold text-pine-text">Runners</h2>
            </div>
          </div>

          <Button
            tone="iris"
            variant="soft"
            size="md"
            icon={showRegisterPanel ? faMinus : faPlus}
            onClick={() => setShowRegisterPanel(!showRegisterPanel)}
          >
            {showRegisterPanel ? 'Hide Form' : 'New Runner'}
          </Button>
        </div>

        {showRegisterPanel && <RunnerRegistrationPanel coordinatorOrigin={coordinatorOrigin} />}
      </Card>

      <SwarmRunnersGrid
        runners={runners}
        credentialsAvailable={credentialsAvailable}
        onToggleEnabled={handleToggleRunnerEnabled}
        onRevoke={handleRevokeRunner}
      />
    </SettingsLayout>
  );
};
