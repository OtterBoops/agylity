import { useEffect, useRef, useState } from 'preact/hooks';
import { faCloudArrowDown, faPause, faPlus } from '@fortawesome/free-solid-svg-icons';
import { Icon } from '../../Icon';
import { GITHUB_SYNC_UNCONFIGURED_HINT } from './constants';

const PAUSE_PRESETS: Array<{ label: string; minutes: number }> = [
  { label: '30 minutes', minutes: 30 },
  { label: '1 hour', minutes: 60 },
  { label: '2 hours', minutes: 120 },
  { label: '4 hours', minutes: 240 },
  { label: '8 hours', minutes: 480 },
];

interface TasksToolbarProps {
  githubSyncConfigured: boolean;
  syncingGithub: boolean;
  pausingAutonomy?: boolean;
  onSyncGithub: () => void;
  onPauseAutonomy?: (durationMinutes: number) => void;
  onNewTask: () => void;
}

export const TasksToolbar = ({
  githubSyncConfigured,
  syncingGithub,
  pausingAutonomy = false,
  onSyncGithub,
  onPauseAutonomy,
  onNewTask,
}: TasksToolbarProps) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  return (
    <div class="relative z-20 flex flex-wrap items-center gap-2 border-b border-pine-highlight pb-4">
      <button
        type="button"
        onClick={onSyncGithub}
        disabled={!githubSyncConfigured || syncingGithub}
        class="flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3.5 text-xs font-semibold text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:text-sm"
        title={
          githubSyncConfigured
            ? 'Pull open GitHub issues labelled for the backlog'
            : GITHUB_SYNC_UNCONFIGURED_HINT
        }
      >
        <Icon icon={faCloudArrowDown} class={`size-3.5 ${syncingGithub ? 'animate-pulse' : ''}`} />
        <span>{syncingGithub ? 'Pulling...' : 'Pull Issues'}</span>
      </button>
      {onPauseAutonomy && (
        <div ref={menuRef} class="relative">
          <button
            type="button"
            onClick={() => setMenuOpen((open) => !open)}
            disabled={pausingAutonomy}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            class="flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3.5 text-xs font-semibold text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:text-sm"
            title="Pause autonomous backlog and routine scheduling for a set duration"
          >
            <Icon icon={faPause} class="size-3.5" />
            <span>{pausingAutonomy ? 'Pausing...' : 'Pause autonomy'}</span>
          </button>
          {menuOpen && (
            <div
              role="menu"
              aria-label="Pause autonomy duration"
              class="absolute left-0 z-20 mt-1.5 min-w-40 overflow-hidden rounded-lg border border-pine-highlight bg-pine-surface py-1 shadow-lg"
            >
              {PAUSE_PRESETS.map((preset) => (
                <button
                  key={preset.minutes}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onPauseAutonomy(preset.minutes);
                  }}
                  class="flex w-full cursor-pointer items-center px-3 py-2 text-left text-xs font-medium text-pine-text transition-colors hover:bg-pine-overlay focus-visible:bg-pine-overlay focus-visible:outline-hidden"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <button
        type="button"
        onClick={onNewTask}
        class="flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-pine-iris px-3.5 text-xs font-semibold text-pine-base transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden sm:min-h-9 sm:text-sm"
        title="Create a run, backlog item or routine"
      >
        <Icon icon={faPlus} class="size-3.5" />
        <span>New Task</span>
      </button>
      {!githubSyncConfigured && (
        <span class="order-first w-full text-xs text-pine-subtle sm:w-auto">
          {GITHUB_SYNC_UNCONFIGURED_HINT}
        </span>
      )}
    </div>
  );
};
