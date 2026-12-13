import { useEffect, useState } from 'preact/hooks';
import type { ConfigData } from '../../types';
import { UnsavedBar } from '../../components/settings/UnsavedBar';
import { resolveSettingsSection, type SettingsSectionId } from '../../utils/settingsHash';
import { AdvancedView } from './AdvancedView';
import { CoordinatorView } from './CoordinatorView';
import { GeneralView } from './GeneralView';
import { RepositoriesView } from './RepositoriesView';
import { RunnersView } from './RunnersView';

interface UnifiedSettingsViewProps {
  config: ConfigData;
  onChanged: () => void;
  path?: string;
}

export const UnifiedSettingsView = ({ config, onChanged }: UnifiedSettingsViewProps) => {
  const [activeSection, setActiveSection] = useState<SettingsSectionId | null>(() =>
    resolveSettingsSection()
  );

  useEffect(() => {
    const sync = () => setActiveSection(resolveSettingsSection());
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  const current = activeSection ?? 'general';

  return (
    <div class="mx-auto flex w-full max-w-5xl flex-col gap-5">
      <UnsavedBar />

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
