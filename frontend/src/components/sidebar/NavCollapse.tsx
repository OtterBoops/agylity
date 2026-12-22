import type { ComponentChildren } from 'preact';

export const NavCollapse = ({
  revealed,
  animate,
  children,
}: {
  revealed: boolean;
  animate: boolean;
  children: ComponentChildren;
}) => (
  <div
    class={`grid ${
      animate
        ? 'transition-[grid-template-rows,opacity] duration-200 motion-reduce:transition-none'
        : ''
    } ${revealed ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}
    inert={!revealed}
    aria-hidden={!revealed}
  >
    <div class="overflow-hidden">{children}</div>
  </div>
);
