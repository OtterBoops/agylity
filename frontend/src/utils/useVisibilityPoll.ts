import { useEffect, useRef } from 'preact/hooks';

interface UseVisibilityPollOptions {
  enabled?: boolean;
  immediate?: boolean;
  deps?: readonly unknown[];
}

// Skips ticks while the tab is hidden and refreshes once on return to foreground.
export const useVisibilityPoll = (
  callback: (isCancelled: () => boolean) => void,
  intervalMs: number,
  options: UseVisibilityPollOptions = {}
): void => {
  const { enabled = true, immediate = true, deps = [] } = options;
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const isCancelled = () => cancelled;
    const run = () => {
      if (document.hidden) return;
      callbackRef.current(isCancelled);
    };
    if (immediate) run();
    const timer = setInterval(run, intervalMs);
    document.addEventListener('visibilitychange', run);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', run);
    };
  }, [enabled, immediate, intervalMs, ...deps]);
};
