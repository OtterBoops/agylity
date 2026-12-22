import type { ConfigData } from '../../types';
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
  const current = section ?? resolveSettingsSection() ?? 'general';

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
