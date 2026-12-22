export const ProbeDot = ({ color, size = 'size-2' }: { color: string; size?: string }) => (
  <span class={`relative flex ${size} shrink-0`}>
    <span
      class={`absolute inline-flex size-full rounded-full opacity-75 motion-reduce:animate-none ${color}`}
    />
    <span class={`relative inline-flex ${size} rounded-full ${color}`} />
  </span>
);
