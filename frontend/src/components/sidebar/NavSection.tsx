import { Link } from 'preact-router/match';
import { Icon } from '../Icon';
import { NavCollapse } from './NavCollapse';
import type { NavItem } from './navItems';

interface NavSectionProps {
  title: string | null;
  items: NavItem[];
  collapsed?: boolean;
  animate: boolean;
  onLinkClick?: () => void;
  rootClass?: string;
}

export const NavSection = ({
  title,
  items,
  collapsed = false,
  animate,
  onLinkClick,
  rootClass = 'flex flex-col pt-3 first:pt-0',
}: NavSectionProps) => (
  <div class={rootClass}>
    <div class="relative flex h-5 items-center">
      {title ? (
        <>
          <span
            class={`text-xs font-bold tracking-widest text-pine-subtle uppercase transition-opacity duration-150 ${
              collapsed ? 'opacity-0' : 'opacity-100'
            }`}
          >
            {title}
          </span>
          <span
            class={`ml-2 h-px flex-1 bg-pine-highlight/30 transition-opacity duration-150 ${
              collapsed ? 'opacity-0' : 'opacity-100'
            }`}
          />
          <div
            class={`pointer-events-none absolute inset-x-0 h-px bg-pine-highlight/30 transition-opacity duration-150 ${
              collapsed ? 'opacity-100' : 'opacity-0'
            }`}
            title={title}
          />
        </>
      ) : (
        <div class="h-px w-full bg-pine-highlight/30" />
      )}
    </div>
    <div class="flex flex-col">
      {items.map((item) => {
        // Spacing rides the direct child of the list, so a collapsed wrapper leaves no gap.
        const link = (
          <Link
            key={item.href}
            href={item.href}
            onClick={onLinkClick}
            activeClassName={
              item.active === undefined ? 'bg-pine-iris/15 font-semibold !text-pine-iris' : ''
            }
            title={collapsed ? item.label : undefined}
            class={`group relative mt-0.5 flex cursor-pointer items-center gap-3 overflow-hidden rounded-xl px-3 py-2 text-left text-sm font-medium whitespace-nowrap transition-[width,background-color,color] duration-200 ease-out first:mt-0 ${
              collapsed ? 'w-14' : 'w-full'
            } ${
              item.active
                ? 'bg-pine-iris/15 font-semibold text-pine-iris'
                : 'text-pine-subtle hover:bg-pine-overlay/60 hover:text-pine-text'
            }`}
          >
            <div class="flex size-8 shrink-0 items-center justify-center rounded-lg border border-pine-highlight bg-pine-overlay/40 text-pine-subtle transition-colors group-hover:bg-pine-overlay group-hover:text-pine-text group-[.text-pine-iris]:border-pine-iris/30 group-[.text-pine-iris]:text-pine-iris">
              <Icon icon={item.icon} class="size-4" />
            </div>
            <span
              class={`shrink-0 whitespace-nowrap transition-opacity duration-150 group-[.text-pine-iris]:text-pine-iris ${
                collapsed ? 'opacity-0' : 'opacity-100'
              }`}
            >
              {item.label}
            </span>
            {item.badge && (
              <span
                class={`ml-auto rounded-sm border border-pine-highlight bg-pine-overlay px-1.5 py-0.5 text-xs font-semibold tracking-wider whitespace-nowrap text-pine-subtle uppercase transition-opacity duration-150 ${
                  collapsed ? 'opacity-0' : 'opacity-100'
                }`}
              >
                {item.badge}
              </span>
            )}
          </Link>
        );

        return item.revealed === undefined ? (
          link
        ) : (
          <NavCollapse key={item.href} revealed={item.revealed} animate={animate}>
            {link}
          </NavCollapse>
        );
      })}
    </div>
  </div>
);
