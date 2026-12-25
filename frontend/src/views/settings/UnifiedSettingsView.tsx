import type { ConfigData } from '../../types';
import { configStore, useStore } from '../../state';
import { resolveSettingsSection, type SettingsSectionId } from '../../utils/settingsHash';
import { AdvancedView } from './AdvancedView';
import { CoordinatorView } from './CoordinatorView';
import { GeneralView } from './GeneralView';
import { RepositoriesView } from './RepositoriesView';
import { RunnersView } from './RunnersView';

interface UnifiedSettingsViewProps {
  /** Read by preact-router directly from the VNode. */
  path?: string;
  config: ConfigData;
  onChanged: () => void;
  section?: SettingsSectionId;
}

export const UnifiedSettingsView = ({ config, onChanged, section }: UnifiedSettingsViewProps) => {
  const { error: configError } = useStore(configStore);
  const current = section ?? resolveSettingsSection() ?? 'general';
  const configUnloaded = Object.keys(config.resolved ?? {}).length === 0;

  if (configError && configUnloaded) {
    return (
      <div class="mx-auto flex w-full max-w-5xl flex-col gap-4">
        <div
          role="alert"
          class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-pine-love/40 bg-pine-love/10 p-5 text-pine-love"
        >
          <div class="flex flex-col gap-1">
            <span class="text-sm font-semibold">[Error] Settings Unavailable</span>
            <p class="text-xs text-pine-subtle">Could not load configuration: {configError}.</p>
          </div>
          <button
            type="button"
            onClick={onChanged}
            class="cursor-pointer rounded-lg border border-pine-love/40 bg-pine-love/20 px-3 py-1 text-xs font-semibold hover:bg-pine-love hover:text-pine-base focus-visible:ring-2 focus-visible:ring-pine-love focus-visible:outline-hidden"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div class="mx-auto flex w-full max-w-5xl flex-col gap-5">
      <section id={current} class="flex flex-col gap-4">
        {current === 'general' && <GeneralView config={config} onChanged={onChanged} />}
        {current === 'coordinator' && <CoordinatorView config={config} onChanged={onChanged} />}
        {current === 'runners' && <RunnersView config={config} onChanged={onChanged} />}
        {current === 'repositories' && <RepositoriesView config={config} onChanged={onChanged} />}
        {current === 'advanced' && <AdvancedView config={config} onChanged={onChanged} />}
      </section>
    </div>
  );
};
