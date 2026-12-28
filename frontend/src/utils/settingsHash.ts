const SETTINGS_SECTIONS = [
  { id: 'general', label: 'General' },
  { id: 'coordinator', label: 'Coordinator' },
  { id: 'runners', label: 'Runners' },
  { id: 'repositories', label: 'Repositories' },
  { id: 'extensions', label: 'Skills & Rules' },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

export const SECTION_BY_PATH: Record<string, SettingsSectionId> = {
  '/settings': 'general',
  '/settings/general': 'general',
  '/settings/coordinator': 'coordinator',
  '/settings/runners': 'runners',
  '/settings/repositories': 'repositories',
  '/settings/extensions': 'extensions',
};

export const resolveSettingsSection = (): SettingsSectionId | null =>
  typeof window === 'undefined' ? null : (SECTION_BY_PATH[window.location.pathname] ?? null);

export const settingsSectionLabel = (id: SettingsSectionId | null): string | null =>
  SETTINGS_SECTIONS.find((section) => section.id === id)?.label ?? null;
