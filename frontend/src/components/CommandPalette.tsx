import { useEffect, useRef, useState } from 'preact/hooks';
import { route } from 'preact-router';
import {
  clearAutonomyQuench,
  getBacklogTasks,
  getRoutines,
  getTasks,
  setAutonomyQuench,
} from '../api';
import { pushToast } from '../state/toastStore';
import type { BacklogTaskRecord, RoutineTaskRecord, SwarmTask } from '../types';
import { ModalDialog } from './ModalDialog';
import {
  faBell,
  faChartPie,
  faCheckToSlot,
  faCodeBranch,
  faKey,
  faNetworkWired,
  faPause,
  faPlay,
  faPlus,
  faPuzzlePiece,
  faRotate,
  faSearch,
  faServer,
  faSliders,
  faTerminal,
  type IconDefinition,
} from '@fortawesome/free-solid-svg-icons';
import { Icon } from './Icon';
import {
  DISPATCH_SAFETY_FIELDS,
  GIT_GITHUB_FIELDS,
  INSTANCE_FIELDS,
  SCHEDULING_FIELDS,
  SENTRY_GENERAL_FIELDS,
} from '../config/fields';
import { isActiveTaskStatus } from './tasks/badges';

type CommandCategory = 'Navigation' | 'Action' | 'Settings' | 'Tasks & Routines' | 'Execution';

interface CommandItem {
  id: string;
  title: string;
  category: CommandCategory;
  shortcut?: string;
  icon: IconDefinition;
  keywords?: string;
  action: () => void;
}

interface LiveTasks {
  routines: RoutineTaskRecord[];
  backlog: BacklogTaskRecord[];
}

const NO_LIVE_TASKS: LiveTasks = { routines: [], backlog: [] };

const LABEL_MAX = 72;
const EXECUTION_DEBOUNCE_MS = 175;
const EXECUTION_LIMIT = 8;

type ExecutionQuery = { taskNumber: number } | { q: string } | null;

const parseExecutionQuery = (raw: string): ExecutionQuery => {
  const text = raw.trim();
  const numbered = /^#0*(\d+)$/.exec(text);
  if (numbered) return { taskNumber: Number(numbered[1]) };
  const needle = text.startsWith('#') ? text.slice(1).trim() : text;
  return needle.length >= 2 ? { q: needle } : null;
};

const taskLabel = (taskNumber: number | undefined, title?: string, prompt?: string): string => {
  const raw = title?.trim() || prompt?.trim() || 'Untitled task';
  const oneLine = raw.replace(/\s+/g, ' ');
  const clipped = oneLine.length > LABEL_MAX ? `${oneLine.slice(0, LABEL_MAX - 1)}...` : oneLine;
  return taskNumber ? `#${taskNumber} ${clipped}` : clipped;
};

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onOpenDispatch: () => void;
  onOpenAuthModal?: () => void;
  onInspectTask?: (task: SwarmTask) => void;
  onFocusTask?: (id: string, tab: 'schedules' | 'executions') => void;
  coordinatorEnabled: boolean;
}

export const CommandPalette = ({
  isOpen,
  onClose,
  onRefresh,
  onOpenDispatch,
  onOpenAuthModal,
  onInspectTask,
  onFocusTask,
  coordinatorEnabled,
}: CommandPaletteProps) => {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [liveTasks, setLiveTasks] = useState<LiveTasks>(NO_LIVE_TASKS);
  const [executions, setExecutions] = useState<SwarmTask[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const liveRequested = useRef(false);
  const currentExecutionQuery = useRef('');

  const navigate = (path: string) => {
    route(path);
    onClose();
  };

  const navItem = (id: string, title: string, icon: IconDefinition, path: string): CommandItem => ({
    id,
    title,
    category: 'Navigation',
    icon,
    action: () => navigate(path),
  });

  const runQuench = (op: () => Promise<unknown>, okTitle: string, errTitle: string) => {
    onClose();
    void op()
      .then(() => {
        pushToast({ tone: 'success', title: okTitle });
        onRefresh();
      })
      .catch((err) =>
        pushToast({
          tone: 'error',
          title: errTitle,
          message: err instanceof Error ? err.message : undefined,
        })
      );
  };

  const settingsFieldCommands: CommandItem[] = (
    [
      ['general', [...INSTANCE_FIELDS, ...SENTRY_GENERAL_FIELDS]],
      ['coordinator', [...DISPATCH_SAFETY_FIELDS, ...SCHEDULING_FIELDS, ...GIT_GITHUB_FIELDS]],
    ] as Array<[string, typeof SENTRY_GENERAL_FIELDS]>
  ).flatMap(([section, fields]) =>
    fields.map((field) => ({
      id: `setting-${section}-${field.key}`,
      title: field.label,
      category: 'Settings' as const,
      icon: faSliders,
      keywords: `${field.key} ${field.hint ?? ''} ${section}`,
      action: () => {
        navigate(`/settings/${section}`);
        // The field only exists after the section renders, so scroll once it has.
        setTimeout(() => {
          const el = document.getElementById(`f-${field.key}`);
          el?.scrollIntoView({ block: 'center' });
          el?.focus();
        }, 150);
      },
    }))
  );

  const baseNavSpecs: Array<[string, string, IconDefinition, string]> = [
    ['nav-overview', 'Go to Overview & Quotas', faChartPie, '/overview'],
    ['nav-logs', 'Go to Live Logs', faTerminal, '/logs'],
    ['nav-settings-general', 'Go to General Settings', faSliders, '/settings/general'],
    ['nav-schedules', 'Go to Schedules & Queue', faCheckToSlot, '/tasks?tab=schedules'],
    ['nav-executions', 'Go to Execution History', faTerminal, '/tasks?tab=executions'],
    ['nav-notifications', 'Configure Notifications & Discord', faBell, '/settings/notifications'],
    ['nav-coordinator', 'Configure Task Coordinator', faNetworkWired, '/settings/coordinator'],
  ];

  const coordinatorNavSpecs: Array<[string, string, IconDefinition, string]> = [
    ['nav-tasks', 'Go to Tasks Queue & Runner Jobs', faCheckToSlot, '/tasks'],
    ['nav-repositories', 'Configure Target Repositories', faCodeBranch, '/settings/repositories'],
    ['nav-runners', 'Configure Runners & Auth', faServer, '/settings/runners'],
    ['nav-extensions', 'Manage Runner Skills & Rules', faPuzzlePiece, '/settings/extensions'],
  ];

  const commands: CommandItem[] = [
    ...baseNavSpecs.map(([id, title, icon, path]) => navItem(id, title, icon, path)),
    ...(coordinatorEnabled
      ? coordinatorNavSpecs.map(([id, title, icon, path]) => navItem(id, title, icon, path))
      : []),
    ...settingsFieldCommands,
    ...(onOpenAuthModal
      ? [
          {
            id: 'act-auth-token',
            title: 'Configure Control-Plane Auth Token',
            category: 'Action' as const,
            icon: faKey,
            action: () => {
              onClose();
              onOpenAuthModal();
            },
          },
        ]
      : []),
    {
      id: 'act-new-task',
      title: 'Create New Task...',
      category: 'Action',
      shortcut: 'Alt D',
      icon: faPlus,
      action: () => {
        onClose();
        onOpenDispatch();
      },
    },
    ...(coordinatorEnabled
      ? [
          ...[1, 2, 4].map((hours): CommandItem => ({
            id: `act-pause-autonomy-${hours}h`,
            title: `Pause autonomy (${hours} ${hours === 1 ? 'hour' : 'hours'})`,
            category: 'Action',
            icon: faPause,
            keywords: `quench freeze autonomous pause ${hours * 60}m`,
            action: () =>
              runQuench(
                () => setAutonomyQuench(hours * 60),
                `Autonomy paused for ${hours}h`,
                'Failed to pause autonomy'
              ),
          })),
          {
            id: 'act-resume-autonomy',
            title: 'Resume autonomy now',
            category: 'Action' as const,
            icon: faPlay,
            keywords: 'unquench clear pause resume autonomous',
            action: () =>
              runQuench(
                () => clearAutonomyQuench(),
                'Autonomy resumed',
                'Failed to resume autonomy'
              ),
          },
        ]
      : []),
    {
      id: 'act-refresh',
      title: 'Refresh Quotas & Sentry Probe Now',
      category: 'Action',
      shortcut: 'R',
      icon: faRotate,
      action: () => {
        onClose();
        onRefresh();
      },
    },
  ];

  // Routines and backlog rows land on the same schedules tab, keyed out by their own prefix.
  const linkedTaskCommands = (
    items: ReadonlyArray<{ id: string; taskNumber?: number; title?: string; prompt?: string }>,
    prefix: 'routine' | 'backlog'
  ): CommandItem[] =>
    items.map((item) => ({
      id: `${prefix}-${item.id}`,
      title: taskLabel(item.taskNumber, item.title, item.prompt),
      category: 'Tasks & Routines',
      icon: faCheckToSlot,
      action: () => {
        if (onFocusTask) {
          onFocusTask(item.id, 'schedules');
          onClose();
          return;
        }
        navigate(`/tasks?tab=schedules&id=${encodeURIComponent(item.id)}`);
      },
    }));

  const routineCommands = linkedTaskCommands(liveTasks.routines, 'routine');
  const backlogCommands = linkedTaskCommands(liveTasks.backlog, 'backlog');

  const staticTitles = new Set(commands.map((c) => c.title.toLowerCase()));
  const executionCommands: CommandItem[] = executions
    .map((task) => ({
      id: `execution-${task.id}`,
      title: taskLabel(task.taskNumber, task.title, task.prompt),
      category: 'Execution' as const,
      icon: faTerminal,
      task,
    }))
    .filter((row) => !staticTitles.has(row.title.toLowerCase()))
    .map(({ task, ...row }) => ({
      ...row,
      action: () => {
        if (onInspectTask) {
          onInspectTask(task);
          onClose();
          return;
        }
        const tab = isActiveTaskStatus(task.status) ? 'schedules' : 'executions';
        navigate(`/tasks?tab=${tab}&id=${encodeURIComponent(task.id)}`);
      },
    }));

  const q = query.trim().toLowerCase();
  const matchesLocal = (c: CommandItem) =>
    !q ||
    c.title.toLowerCase().includes(q) ||
    c.id.toLowerCase().includes(q) ||
    (c.keywords ?? '').toLowerCase().includes(q);
  const filtered = [
    ...commands.filter(matchesLocal),
    ...routineCommands.filter(matchesLocal),
    ...backlogCommands.filter(matchesLocal),
    ...executionCommands,
  ];

  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setSelectedIndex(0);
    setTimeout(() => inputRef.current?.focus(), 50);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !coordinatorEnabled) {
      liveRequested.current = false;
      setLiveTasks(NO_LIVE_TASKS);
      return;
    }
    if (liveRequested.current) return;
    liveRequested.current = true;
    let cancelled = false;
    Promise.all([getRoutines(), getBacklogTasks()])
      .then(([routines, backlog]) => {
        if (cancelled) return;
        setLiveTasks({ routines, backlog });
      })
      .catch(() => {
        // Offline control plane: static commands still work.
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, coordinatorEnabled]);

  useEffect(() => {
    if (!isOpen || !coordinatorEnabled) {
      currentExecutionQuery.current = '';
      setExecutions([]);
      return;
    }
    const parsed = parseExecutionQuery(query);
    const key = query.trim();
    currentExecutionQuery.current = key;
    if (!parsed) {
      setExecutions([]);
      return;
    }
    // Keep the previous rows on screen until the next page lands, so the list never blinks empty.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      getTasks({ ...parsed, limit: EXECUTION_LIMIT }, controller.signal)
        .then((page) => {
          if (controller.signal.aborted || currentExecutionQuery.current !== key) return;
          setExecutions(page?.tasks ?? []);
        })
        .catch(() => {
          // Aborted or offline: the previous rows stay readable.
        });
    }, EXECUTION_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [isOpen, coordinatorEnabled, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    setSelectedIndex((prev) => (prev < filtered.length ? prev : 0));
  }, [filtered.length]);

  useEffect(() => {
    if (!isOpen) return;
    const onWindowKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((prev) => (prev + 1) % Math.max(1, filtered.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((prev) => (prev - 1 + filtered.length) % Math.max(1, filtered.length));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (filtered[selectedIndex]) {
          filtered[selectedIndex].action();
        }
      }
    };
    window.addEventListener('keydown', onWindowKey);
    return () => window.removeEventListener('keydown', onWindowKey);
  }, [isOpen, filtered, selectedIndex]);

  useEffect(() => {
    if (!isOpen) return;
    const active = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-index="${selectedIndex}"]`
    );
    active?.scrollIntoView({ block: 'nearest' });
  }, [isOpen, selectedIndex]);

  const activeOptionId = filtered[selectedIndex]
    ? `command-palette-option-${filtered[selectedIndex].id}`
    : undefined;

  return (
    <ModalDialog
      isOpen={isOpen}
      onClose={onClose}
      id="command-palette-dialog"
      ariaLabel="Command palette"
      class="fixed inset-0 m-auto mt-20 flex w-full max-w-xl flex-col overflow-hidden overscroll-contain rounded-xl border border-pine-highlight bg-pine-surface p-0 text-pine-text backdrop:bg-black/60 backdrop:backdrop-blur-xs"
    >
      <div class="flex items-center gap-3 border-b border-pine-highlight px-4 py-3">
        <Icon icon={faSearch} class="size-4 text-pine-muted" />
        <input
          ref={inputRef}
          type="text"
          aria-label="Search commands or navigate views"
          aria-activedescendant={activeOptionId}
          autoComplete="off"
          data-1p-ignore="true"
          data-lpignore="true"
          class="flex-1 bg-transparent text-sm text-pine-text outline-none placeholder:text-pine-subtle"
          placeholder="Type a command or navigate views..."
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
        />
        <kbd class="rounded-sm border border-pine-highlight bg-pine-overlay px-1.5 py-0.5 font-mono text-xs text-pine-muted">
          Esc
        </kbd>
      </div>

      <div
        ref={listRef}
        role="listbox"
        aria-label="Commands"
        class="max-h-80 overflow-y-auto overscroll-contain p-2"
      >
        {filtered.length === 0 ? (
          <div class="px-4 py-8 text-center text-xs text-pine-muted">
            No commands matching &quot;{query}&quot;
          </div>
        ) : (
          filtered.map((cmd, idx) => {
            const isSelected = idx === selectedIndex;
            return (
              <button
                key={cmd.id}
                id={`command-palette-option-${cmd.id}`}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-palette-index={idx}
                onClick={() => cmd.action()}
                onMouseEnter={() => setSelectedIndex(idx)}
                class={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                  isSelected
                    ? 'bg-pine-iris/15 font-medium text-pine-iris'
                    : 'text-pine-text hover:bg-pine-overlay'
                }`}
              >
                <div class="flex min-w-0 items-center gap-3">
                  <div
                    class={`flex size-6 shrink-0 items-center justify-center rounded-md border ${
                      isSelected
                        ? 'border-pine-iris/40 bg-pine-iris/20 text-pine-iris'
                        : 'border-pine-highlight bg-pine-overlay text-pine-muted'
                    }`}
                  >
                    <Icon icon={cmd.icon} class="size-3" />
                  </div>
                  <span class="truncate">{cmd.title}</span>
                </div>

                <div class="flex shrink-0 items-center gap-2">
                  <span class="rounded-sm bg-pine-overlay/60 px-1.5 py-0.5 text-xs whitespace-nowrap text-pine-muted">
                    {cmd.category}
                  </span>
                  {cmd.shortcut && (
                    <kbd class="rounded-sm border border-pine-highlight bg-pine-overlay px-1.5 py-0.5 font-mono text-xs text-pine-muted">
                      {cmd.shortcut}
                    </kbd>
                  )}
                </div>
              </button>
            );
          })
        )}
        {!q && (
          <div class="mt-2 flex items-center gap-2 border-t border-pine-highlight/60 px-3 pt-3 pb-1 text-xs text-pine-subtle">
            <kbd class="rounded-sm border border-pine-highlight bg-pine-overlay px-1.5 py-0.5 font-mono text-xs text-pine-subtle">
              #
            </kbd>
            <span>Search executions by task number or title</span>
          </div>
        )}
      </div>

      <div class="flex items-center justify-between border-t border-pine-highlight bg-pine-overlay/30 px-3 py-2 text-xs text-pine-muted">
        <div class="flex items-center gap-3">
          <span>
            <kbd class="font-mono text-xs text-pine-subtle">↑↓</kbd> navigate
          </span>
          <span>
            <kbd class="font-mono text-xs text-pine-subtle">Enter</kbd> select
          </span>
          <span>
            <kbd class="font-mono text-xs text-pine-subtle">Esc</kbd> close
          </span>
        </div>
        <span>Agylity Command Palette</span>
      </div>
    </ModalDialog>
  );
};
