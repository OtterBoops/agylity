import { useEffect } from 'preact/hooks';
import { clearAllDrafts, configStore, dirtyKeys, saveDrafts } from '../../state/configStore';
import { useStore } from '../../state/store';
import { pushErrorToast, pushSuccessToast } from '../../state/toastStore';
import { Button } from '../Button';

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
        <Button tone="neutral" variant="soft" size="sm" onClick={clearAllDrafts} disabled={saving}>
          Discard
        </Button>
        <Button
          tone="iris"
          variant="solid"
          size="sm"
          onClick={() => void handleSave()}
          loading={saving}
        >
          Save changes
        </Button>
      </div>
    </div>
  );
};
