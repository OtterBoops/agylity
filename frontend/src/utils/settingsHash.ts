const SETTINGS_SECTIONS = [
  { id: 'general', label: 'General' },
  { id: 'coordinator', label: 'Coordinator' },
  { id: 'runners', label: 'Runners' },
  { id: 'repositories', label: 'Repositories' },
  { id: 'advanced', label: 'Advanced' },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

export const SECTION_BY_PATH: Record<string, SettingsSectionId> = {
  '/settings': 'general',
  '/settings/general': 'general',
  '/settings/coordinator': 'coordinator',
  '/settings/runners': 'runners',
  '/settings/repositories': 'repositories',
  '/settings/advanced': 'advanced',
};

export const readSettingsSection = (): SettingsSectionId | null => {
  const raw = (typeof window === 'undefined' ? '' : window.location.hash).replace(/^#/, '');
  return SETTINGS_SECTIONS.some((section) => section.id === raw)
    ? (raw as SettingsSectionId)
    : null;
};

// A hand-typed or bookmarked `/settings/<section>` carries no hash until the router rewrites it.
export const resolveSettingsSection = (): SettingsSectionId | null =>
  readSettingsSection() ??
  (typeof window === 'undefined' ? null : (SECTION_BY_PATH[window.location.pathname] ?? null));

export const settingsSectionLabel = (id: SettingsSectionId | null): string | null =>
  SETTINGS_SECTIONS.find((section) => section.id === id)?.label ?? null;
