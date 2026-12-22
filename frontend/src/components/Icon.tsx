import type { IconDefinition } from '@fortawesome/free-solid-svg-icons';

interface IconProps {
  icon: IconDefinition;
  class?: string;
}

export const Icon = ({ icon, class: className = 'size-4' }: IconProps) => {
  const [width, height, , , svgPath] = icon.icon;
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      class={`inline-block shrink-0 fill-current ${className}`}
      aria-hidden="true"
    >
      <path d={svgPath as string} />
    </svg>
  );
};
