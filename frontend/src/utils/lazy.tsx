import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';

export function lazyView<P extends object>(
  loader: () => Promise<ComponentType<P>>
): ComponentType<P & { path?: string }> {
  let cached: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;

  const load = (): Promise<ComponentType<P>> => {
    if (!pending) {
      pending = loader().then(
        (component) => {
          cached = component;
          return component;
        },
        (err) => {
          pending = null;
          throw err;
        }
      );
    }
    return pending;
  };

  return function LazyView(props: P & { path?: string }) {
    const [Component, setComponent] = useState<ComponentType<P> | null>(() => cached);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
      if (Component) return;
      let active = true;
      void load()
        .then((loaded) => {
          if (active) setComponent(() => loaded);
        })
        .catch(() => {
          if (active) setFailed(true);
        });
      return () => {
        active = false;
      };
    }, [Component]);

    if (Component) return <Component {...props} />;
    if (failed) {
      return (
        <div class="flex items-center justify-center py-12 font-mono text-xs text-pine-love">
          Failed to load view. Reload the page to retry.
        </div>
      );
    }
    return (
      <div class="flex items-center justify-center py-12 font-mono text-xs text-pine-muted">
        Loading...
      </div>
    );
  };
}
