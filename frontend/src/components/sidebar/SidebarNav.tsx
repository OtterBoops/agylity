import { NavCollapse } from './NavCollapse';
import { NavSection } from './NavSection';
import type { NavItem } from './navItems';

interface SidebarNavProps {
  monitorItems: NavItem[];
  settingsItems: NavItem[];
  coordinatorItems: NavItem[];
  coordinatorEnabled: boolean;
  animateCoordinatorNav: boolean;
  collapsed?: boolean;
  onLinkClick?: () => void;
}

export const SidebarNav = ({
  monitorItems,
  settingsItems,
  coordinatorItems,
  coordinatorEnabled,
  animateCoordinatorNav,
  collapsed,
  onLinkClick,
}: SidebarNavProps) => (
  <nav class="flex flex-col">
    <NavSection
      title="Monitor"
      items={monitorItems}
      collapsed={collapsed}
      animate={animateCoordinatorNav}
      onLinkClick={onLinkClick}
    />
    <NavSection
      title="Settings"
      items={settingsItems}
      collapsed={collapsed}
      animate={animateCoordinatorNav}
      onLinkClick={onLinkClick}
    />
    <NavCollapse revealed={coordinatorEnabled} animate={animateCoordinatorNav}>
      <NavSection
        title="Coordinator"
        items={coordinatorItems}
        collapsed={collapsed}
        animate={animateCoordinatorNav}
        onLinkClick={onLinkClick}
        rootClass="flex flex-col pt-3"
      />
    </NavCollapse>
  </nav>
);
