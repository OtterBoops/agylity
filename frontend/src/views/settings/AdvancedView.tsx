import type { ConfigData } from '../../types';
import { SettingsForm } from '../../components/SettingsForm';
import { SettingsLayout } from '../../components/SettingsLayout';
import {
  NETWORK_SECURITY_FIELDS,
  RUNTIME_FIELDS,
  TELEMETRY_OVERRIDE_FIELDS,
} from '../../config/fields';

interface AdvancedViewProps {
  config: ConfigData;
  onChanged: () => void;
  searchQuery?: string;
}

export const AdvancedView = ({ config, onChanged, searchQuery }: AdvancedViewProps) => (
  <SettingsLayout>
    <SettingsForm
      title="Network &amp; Access Control"
      fields={NETWORK_SECURITY_FIELDS}
      config={config}
      onSaved={onChanged}
      searchQuery={searchQuery}
    />

    <SettingsForm
      title="Language Server Telemetry"
      fields={TELEMETRY_OVERRIDE_FIELDS}
      config={config}
      onSaved={onChanged}
      searchQuery={searchQuery}
    />

    <SettingsForm
      title="Daemon Runtime"
      fields={RUNTIME_FIELDS}
      config={config}
      onSaved={onChanged}
      searchQuery={searchQuery}
    />
  </SettingsLayout>
);
