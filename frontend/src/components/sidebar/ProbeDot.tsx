export const ProbeDot = ({ color }: { color: string }) => (
  <span class="relative flex size-2 shrink-0">
    <span
      class={`absolute inline-flex size-full rounded-full opacity-75 motion-reduce:animate-none ${color}`}
    />
    <span class={`relative inline-flex size-2 rounded-full ${color}`} />
  </span>
);
