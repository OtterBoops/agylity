import { useEffect } from 'preact/hooks';
import { clearAllDrafts, configStore, dirtyKeys, saveDrafts } from '../../state/configStore';
import { useStore } from '../../state/store';
import { pushErrorToast, pushSuccessToast } from '../../state/toastStore';

export const UnsavedBar = () => {
  const { config, saving, error } = useStore(configStore);
  const count = dirtyKeys(config).length;

  useEffect(() => {
    if (count === 0) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [count]);

  if (count === 0) return null;

  const handleSave = async () => {
    try {
      await saveDrafts();
      pushSuccessToast('Settings saved', `Saved ${count} change${count === 1 ? '' : 's'}.`);
    } catch (err: unknown) {
      pushErrorToast(
        'Could not save settings',
        err instanceof Error ? err.message : 'Failed to save settings'
      );
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      class="sticky bottom-4 z-20 flex flex-col gap-2 rounded-xl border border-pine-gold/40 bg-pine-surface/95 px-4 py-3 shadow-xl backdrop-blur-md sm:flex-row sm:items-center sm:justify-between"
    >
      <div class="flex min-w-0 flex-col gap-0.5">
        <span class="text-sm font-semibold text-pine-gold">
          {count} unsaved change{count === 1 ? '' : 's'}
        </span>
        {error && (
          <span class="text-xs text-pine-love" role="alert">
            {error}
          </span>
        )}
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={clearAllDrafts}
          disabled={saving}
          class="cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-4 py-2 text-xs font-medium text-pine-subtle transition-colors hover:text-pine-text disabled:cursor-not-allowed disabled:opacity-40"
        >
          Discard
        </button>
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          aria-busy={saving}
          class="cursor-pointer rounded-lg bg-pine-iris px-4 py-2 text-xs font-semibold text-pine-base transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:bg-pine-overlay disabled:text-pine-subtle"
        >
          Save changes
        </button>
      </div>
    </div>
  );
};
