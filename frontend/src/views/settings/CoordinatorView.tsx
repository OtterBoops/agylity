import { useCallback, useState } from 'preact/hooks';
import { faArrowRight, faClipboardCheck, faNetworkWired } from '@fortawesome/free-solid-svg-icons';
import { Link } from 'preact-router/match';
import { getRoutines } from '../../api';
import type { ConfigData, RoutineTaskRecord } from '../../types';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Icon } from '../../components/Icon';
import { SettingsForm } from '../../components/SettingsForm';
import { SettingsLayout } from '../../components/SettingsLayout';
import { RoutineAuditDrawer } from '../../components/tasks/RoutineAuditDrawer';
import { DISPATCH_SAFETY_FIELDS, GIT_GITHUB_FIELDS, SCHEDULING_FIELDS } from '../../config/fields';
import { toModelOptions, useModelCatalog } from '../../state/modelCatalogStore';

interface CoordinatorViewProps {
  config: ConfigData;
  onChanged: () => void;
}

export const CoordinatorView = ({ config, onChanged }: CoordinatorViewProps) => {
  const catalog = useModelCatalog();
  const [auditOpen, setAuditOpen] = useState(false);
  const [routines, setRoutines] = useState<RoutineTaskRecord[]>([]);

  const loadRoutines = useCallback(async () => {
    try {
      const list = await getRoutines();
      setRoutines(list);
    } catch {
      // Drawer handles audit fetch errors directly.
    }
  }, []);

  const handleOpenAudit = () => {
    setAuditOpen(true);
    void loadRoutines();
  };

  if (!config.resolved?.coordinatorEnabled) {
    return (
      <SettingsLayout>
        <Card class="p-6">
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
              href="/settings/general"
              class="inline-flex items-center gap-1 font-semibold text-pine-iris transition-colors hover:text-pine-foam"
            >
              <span>General Settings</span>
              <Icon icon={faArrowRight} class="size-3" />
            </Link>{' '}
            to queue tasks and register runners.
          </p>
        </Card>
      </SettingsLayout>
    );
  }

  return (
    <SettingsLayout wide>
      <div class="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
        <SettingsForm
          title="Model &amp; Quota Safety"
          fields={DISPATCH_SAFETY_FIELDS}
          config={config}
          onSaved={onChanged}
          modelOptions={toModelOptions(catalog.models)}
        />

        <SettingsForm
          title="Git &amp; GitHub"
          fields={GIT_GITHUB_FIELDS}
          config={config}
          onSaved={onChanged}
        />

        <SettingsForm
          title="Autonomous Scheduling"
          fields={SCHEDULING_FIELDS}
          config={config}
          onSaved={onChanged}
          modelOptions={toModelOptions(catalog.models)}
        />

        <Card class="flex flex-wrap items-center justify-between gap-4 p-4 sm:p-5">
          <div class="flex min-w-0 flex-1 flex-col gap-1">
            <div class="flex items-center gap-2">
              <Icon icon={faClipboardCheck} class="size-4 text-pine-iris" />
              <h3 class="text-sm font-semibold text-pine-text">Routine Audit</h3>
            </div>
            <p class="text-xs text-pine-subtle">
              Inspect per-routine run stats, no-op rates, and PR outcomes, or run an optional
              on-demand LLM audit to catch overlapping prompts and stale schedules.
            </p>
          </div>
          <Button
            tone="neutral"
            variant="soft"
            size="sm"
            icon={faClipboardCheck}
            iconClass="text-pine-iris"
            onClick={handleOpenAudit}
          >
            <span>Audit Routines</span>
          </Button>
        </Card>
      </div>

      {auditOpen && (
        <RoutineAuditDrawer
          routines={routines}
          onClose={() => setAuditOpen(false)}
          onRoutinesChanged={() => void loadRoutines()}
        />
      )}
    </SettingsLayout>
  );
};
