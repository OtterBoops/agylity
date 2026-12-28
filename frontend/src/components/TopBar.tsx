import { useEffect, useRef, useState } from 'preact/hooks';
import { faPause, faRotate, faSearch } from '@fortawesome/free-solid-svg-icons';
import { Button } from './Button';
import { Icon } from './Icon';

const PAUSE_PRESETS: Array<{ label: string; minutes: number }> = [
  { label: '30 minutes', minutes: 30 },
  { label: '1 hour', minutes: 60 },
  { label: '2 hours', minutes: 120 },
  { label: '4 hours', minutes: 240 },
  { label: '8 hours', minutes: 480 },
];

interface TopBarProps {
  title: string;
  isRefreshing: boolean;
  refreshCooldown: number;
  pausingAutonomy?: boolean;
  onRefresh: () => void;
  onPauseAutonomy?: (durationMinutes: number) => void;
  onOpenCommandPalette?: () => void;
}

export const TopBar = ({
  title,
  isRefreshing,
  refreshCooldown,
  pausingAutonomy = false,
  onRefresh,
  onPauseAutonomy,
  onOpenCommandPalette,
}: TopBarProps) => {
  const [pauseMenuOpen, setPauseMenuOpen] = useState(false);
  const pauseMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!pauseMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (pauseMenuRef.current && !pauseMenuRef.current.contains(event.target as Node)) {
        setPauseMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPauseMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [pauseMenuOpen]);

  return (
    // Equal shares (min-w-0 flex-1) keep the title truncating instead of shifting the search bar.
    <div class="flex h-10 items-center gap-2 sm:gap-3">
      <div class="flex min-w-0 items-center sm:flex-1">
        <h1 class="truncate text-lg font-semibold tracking-tight text-pine-text sm:text-xl">
          {title}
        </h1>
      </div>

      <div class="flex shrink-0 items-center sm:mx-auto sm:max-w-md sm:min-w-0 sm:flex-1">
        {onOpenCommandPalette && (
          <button
            type="button"
            onClick={onOpenCommandPalette}
            class="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-pine-highlight bg-pine-surface text-xs text-pine-subtle transition-colors hover:border-pine-iris hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden sm:w-full sm:justify-start sm:gap-2 sm:px-3 sm:text-sm"
            title="Search commands and navigate views (Ctrl+K)"
            aria-label="Search commands, views, tasks (Ctrl+K)"
          >
            <Icon icon={faSearch} class="size-3.5 shrink-0 text-pine-iris" />
            <span class="hidden min-w-0 flex-1 truncate text-left sm:inline">
              Search commands, views, tasks...
            </span>
            <kbd class="hidden shrink-0 rounded-sm border border-pine-highlight bg-pine-overlay px-1.5 py-0.5 font-mono text-xs text-pine-subtle sm:inline-block">
              Ctrl K
            </kbd>
          </button>
        )}
      </div>

      <div class="flex shrink-0 items-center justify-end gap-1.5 sm:min-w-0 sm:flex-1 sm:gap-2">
        {onPauseAutonomy && (
          <div ref={pauseMenuRef} class="relative">
            <Button
              variant="surface"
              size="md"
              icon={faPause}
              loading={pausingAutonomy}
              onClick={() => setPauseMenuOpen((open) => !open)}
              aria-expanded={pauseMenuOpen}
              aria-haspopup="menu"
              title="Pause autonomous backlog and routine scheduling for a set duration"
            >
              <span class="hidden lg:inline">
                {pausingAutonomy ? 'Pausing...' : 'Pause autonomy'}
              </span>
            </Button>
            {pauseMenuOpen && (
              <div
                role="menu"
                aria-label="Pause autonomy duration"
                class="absolute right-0 z-30 mt-1.5 min-w-40 overflow-hidden rounded-lg border border-pine-highlight bg-pine-surface py-1 shadow-lg"
              >
                {PAUSE_PRESETS.map((preset) => (
                  <button
                    key={preset.minutes}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setPauseMenuOpen(false);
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
        <Button
          variant="surface"
          size="icon"
          icon={faRotate}
          loading={isRefreshing}
          onClick={onRefresh}
          disabled={refreshCooldown > 0}
          title="Poll latest quota snapshots"
          aria-label="Poll latest quota snapshots"
        />
      </div>
    </div>
  );
};
