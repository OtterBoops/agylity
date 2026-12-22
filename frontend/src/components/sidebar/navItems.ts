import {
  faBell,
  faBullhorn,
  faChartPie,
  faCheckToSlot,
  faCodeBranch,
  faGear,
  faList,
  faNetworkWired,
  faServer,
  faSliders,
  type IconDefinition,
} from '@fortawesome/free-solid-svg-icons';
import { resolveSettingsSection, type SettingsSectionId } from '../../utils/settingsHash';

export interface NavItem {
  href: string;
  label: string;
  icon: IconDefinition;
  badge?: string;
  /** Set for hash-routed items, where the router can only match the pathname. */
  active?: boolean;
  /** Present only on items that collapse in place while the coordinator is disabled. */
  revealed?: boolean;
}

export const RELEASES_LATEST_URL = 'https://github.com/OtterBoops/agylity/releases/latest';

export const buildNavItems = (currentPath: string, coordinatorEnabled: boolean) => {
  const monitorItems: NavItem[] = [
    {
      href: '/overview',
      label: 'Overview',
      icon: faChartPie,
      active: currentPath === '/' || currentPath === '/overview',
    },
    { href: '/tasks', label: 'Tasks', icon: faCheckToSlot, revealed: coordinatorEnabled },
    { href: '/alerts', label: 'Alerts', icon: faBell },
    { href: '/logs', label: 'Logs', icon: faList },
  ];

  const onSettings = currentPath.startsWith('/settings');
  const settingsSection = resolveSettingsSection();

  const sectionActive = (id: SettingsSectionId) => onSettings && settingsSection === id;
  const settingsItems: NavItem[] = [
    {
      href: '/settings/general',
      label: 'General',
      icon: faGear,
      active: sectionActive('general'),
    },
    {
      href: '/settings/notifications',
      label: 'Notifications',
      icon: faBullhorn,
      active: undefined,
    },
    {
      href: '/settings/advanced',
      label: 'Advanced',
      icon: faSliders,
      active: sectionActive('advanced'),
    },
  ];
  const coordinatorItems: NavItem[] = [
    {
      href: '/settings/coordinator',
      label: 'Coordinator',
      icon: faNetworkWired,
      active: sectionActive('coordinator'),
    },
    {
      href: '/settings/runners',
      label: 'Runners',
      icon: faServer,
      active: sectionActive('runners'),
    },
    {
      href: '/settings/repositories',
      label: 'Repositories',
      icon: faCodeBranch,
      active: sectionActive('repositories'),
    },
  ];

  return { monitorItems, settingsItems, coordinatorItems };
};
