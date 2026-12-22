import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { faCloudArrowDown, faPlus } from '@fortawesome/free-solid-svg-icons';
import type {
  BacklogTaskRecord,
  RepositoryConfig,
  RoutineTaskRecord,
  SwarmRunnerRecord,
  SwarmTask,
} from '../types';
import {
  bulkUpdateBacklog,
  cancelTask,
  deleteBacklogTask,
  deleteRoutine,
  deleteTask,
  dispatchBacklogTask,
  getBacklogPage,
  getBacklogTask,
  getRoutines,
  getRunners,
  getTask,
  getTasks,
  retryTask,
  syncGithubBacklog,
  triggerRoutine,
  updateRoutine,
} from '../api';
import { BulkActionBar } from './BulkActionBar';
import { Icon } from './Icon';
import { configStore, useStore } from '../state';
import { pushErrorToast, pushToast, type ToastTone } from '../state/toastStore';
import { ACTIVE_TASK_STATUSES } from './tasks/badges';
import { ActiveRunCard } from './tasks/ActiveRunsBanner';
import { BacklogCard } from './tasks/BacklogCard';
import { ExecutionInspectorContent } from './tasks/ExecutionInspectorModal';
import { ExecutionTable } from './tasks/ExecutionTable';
import { FinishedBacklogDrawer } from './tasks/FinishedBacklogDrawer';
import { MobileTaskCard } from './tasks/MobileTaskCard';
import { STATUS_BUCKETS, statusMatchesBucket, type StatusBucketId } from './tasks/statusLabels';
import { SlideOverDrawer } from './SlideOverDrawer';
import { RoutineCard } from './tasks/RoutineCard';
import { runnerCoversRepo } from './tasks/runners';
import { TaskOriginLabel, type TaskOriginLists } from './tasks/TaskOrigin';

export interface PendingTaskInspection {
  task?: SwarmTask;
  targetId?: string;
}

interface TasksViewProps {
  routeUrl?: string;
  pendingInspection?: PendingTaskInspection | null;
  onClearPendingInspection?: () => void;
  onRefresh?: () => void;
  onOpenComposer?: (initial?: { backlog?: any; routine?: any }) => void;
}

/** Abort is destructive and one keypress away from the arrow keys, so it needs a second press. */
const ABORT_CONFIRM_WINDOW_MS = 3000;

const CARD_GRID = 'grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3';

const TASK_PAGE_SIZE = 100;
const MAX_VISIBLE_TASKS = 500;
const BULK_PAUSE_CHUNK = 200;
const HIGHLIGHT_MS = 2500;
const DESKTOP_TASKS_QUERY = '(min-width: 1024px)';

/** Mobile cards, active-run cards and desktop rows use different id prefixes; a deep link may land on any. */
const taskCardElement = (taskId: string): HTMLElement | null =>
  document.getElementById(`task-row-${taskId}`) ??
  document.getElementById(`task-row-card-${taskId}`) ??
  document.getElementById(`active-run-${taskId}`);

const taskFilterParams = (raw: string): { q?: string; taskNumber?: number } => {
  const term = raw.trim().replace(/^#/, '');
  if (!term) return {};
  const taskNumber = /^\d+$/.test(term) ? Number(term) : 0;
  return taskNumber > 0 ? { taskNumber } : { q: term };
};

const SECTION = 'mt-6 flex flex-col first:mt-0';

const GITHUB_SYNC_UNCONFIGURED_HINT = 'No repository has GitHub issue sync configured.';

/** Drops `?id=` (and any consumed `?tab=` / `?status=`) once handled. */
const clearSearchId = (expectedId?: string): void => {
  try {
    const url = new URL(window.location.href);
    const current = url.searchParams.get('id');
    if (expectedId !== undefined && current !== expectedId) return;
    if (current === null && !url.searchParams.has('tab') && !url.searchParams.has('status')) return;
    url.searchParams.delete('id');
    url.searchParams.delete('tab');
    url.searchParams.delete('status');
    window.history.replaceState({}, '', url.toString());
  } catch {}
};

const SectionHeader = ({
  id,
  title,
  count,
  children,
}: {
  id: string;
  title: string;
  count: number;
  children?: ComponentChildren;
}) => (
  <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
    <h2 id={id} class="text-sm font-semibold text-pine-text">
      {title}
      <span class="ml-1 text-pine-muted">({count})</span>
    </h2>
    <div class="flex flex-wrap items-center gap-2">{children}</div>
  </div>
);

const EmptyCard = ({ children }: { children: ComponentChildren }) => (
  <div class="rounded-xl border border-pine-highlight bg-pine-surface p-6 text-center text-sm text-pine-subtle">
    {children}
  </div>
);

const initialStatusBucket = (): StatusBucketId => {
  try {
    const raw = new URLSearchParams(window.location.search).get('status');
    if (raw && STATUS_BUCKETS.some((entry) => entry.id === raw)) {
      return raw as StatusBucketId;
    }
  } catch {}
  return 'all';
};

const bucketStatusParam = (bucket: StatusBucketId): string | undefined => {
  const entry = STATUS_BUCKETS.find((candidate) => candidate.id === bucket);
  return entry?.statuses ? entry.statuses.join(',') : undefined;
};

export const TasksView = ({
  routeUrl,
  pendingInspection,
  onClearPendingInspection,
  onRefresh,
  onOpenComposer,
}: TasksViewProps = {}) => {
  const [tasks, setTasks] = useState<SwarmTask[]>([]);
  const [executionsInitialLoaded, setExecutionsInitialLoaded] = useState(false);
  const [bucket, setBucket] = useState<StatusBucketId>(initialStatusBucket);
  const [pendingDeleteTaskId, setPendingDeleteTaskId] = useState<string | null>(null);
  const [filterBarStuck, setFilterBarStuck] = useState(false);
  const [query, setQuery] = useState('');
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [pendingAbortId, setPendingAbortId] = useState<string | null>(null);
  const [selectedTask, setSelectedTask] = useState<SwarmTask | null>(null);
  const [actionLoading, setActionLoading] = useState<Set<string>>(new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [totalTasks, setTotalTasks] = useState(0);
  const [bucketTotal, setBucketTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);

  const [routines, setRoutines] = useState<RoutineTaskRecord[]>([]);
  const [routinesInitialLoaded, setRoutinesInitialLoaded] = useState(false);
  const [routineActionId, setRoutineActionId] = useState<string | null>(null);
  const [desktopLayout, setDesktopLayout] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(DESKTOP_TASKS_QUERY).matches
      : true
  );

  const [backlogTasks, setBacklogTasks] = useState<BacklogTaskRecord[]>([]);
  const [backlogInitialLoaded, setBacklogInitialLoaded] = useState(false);
  const [backlogActionId, setBacklogActionId] = useState<string | null>(null);
  const [bulkNote, setBulkNote] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [finishedCount, setFinishedCount] = useState(0);
  const [finishedDrawerOpen, setFinishedDrawerOpen] = useState(false);
  const [finishedFocusId, setFinishedFocusId] = useState<string | null>(null);

  // One slot per fetch: a success must only ever clear its own failure.
  const [executionsError, setExecutionsError] = useState<string | null>(null);
  const [backlogError, setBacklogError] = useState<string | null>(null);
  const [routinesError, setRoutinesError] = useState<string | null>(null);
  const [runners, setRunners] = useState<SwarmRunnerRecord[]>([]);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [syncingGithub, setSyncingGithub] = useState(false);

  const abortConfirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deleteConfirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filterSentinelRef = useRef<HTMLDivElement | null>(null);
  const filterBarRef = useRef<HTMLDivElement | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadedTasksLimit = useRef(TASK_PAGE_SIZE);
  const executionsRequest = useRef(0);
  const searchTermRef = useRef('');
  const selectedTaskRef = useRef<SwarmTask | null>(null);
  const lastSearchRoute = useRef<string | undefined>(routeUrl);
  // Tracks in-flight routine toggle requests so 4s polls never flicker the switch back.
  const pendingRoutineToggles = useRef<Map<string, boolean>>(new Map());

  const searchTerm = query.trim();
  searchTermRef.current = searchTerm;
  selectedTaskRef.current = selectedTask;
  const lastPruneSearch = useRef(searchTerm);
  const visibleTasks = tasks.filter((task) => statusMatchesBucket(task.status, bucket));

  const config = useStore(configStore).config;
  const repos: RepositoryConfig[] = config.resolved?.repositories || [];
  const githubSyncConfigured = repos.length > 0;
  const routinesEnabled = config.resolved?.routinesEnabled !== false;

  const showNotification = useCallback((tone: ToastTone, title: string, message?: string) => {
    pushToast({ tone, title, message });
  }, []);

  const markLoading = useCallback((taskId: string) => {
    setActionLoading((prev) => new Set(prev).add(taskId));
  }, []);

  const clearLoading = useCallback((taskId: string) => {
    setActionLoading((prev) => {
      const next = new Set(prev);
      next.delete(taskId);
      return next;
    });
  }, []);

  const focusTaskCard = useCallback((taskId: string): boolean => {
    const card = taskCardElement(taskId);
    if (!card) return false;
    card.scrollIntoView({ block: 'center' });
    setHighlightedId(taskId);
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => {
      highlightTimer.current = null;
      setHighlightedId(null);
    }, HIGHLIGHT_MS);
    return true;
  }, []);

  useEffect(
    () => () => {
      if (abortConfirmTimer.current) clearTimeout(abortConfirmTimer.current);
      if (deleteConfirmTimer.current) clearTimeout(deleteConfirmTimer.current);
      if (highlightTimer.current) {
        clearTimeout(highlightTimer.current);
        highlightTimer.current = null;
      }
    },
    []
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(DESKTOP_TASKS_QUERY);
    const sync = () => setDesktopLayout(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    const searchChanged = lastPruneSearch.current !== searchTerm;
    lastPruneSearch.current = searchTerm;
    const visibleIds = new Set(visibleTasks.map((task) => task.id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set<string>();
      for (const id of prev) {
        if (!searchChanged && visibleIds.has(id)) next.add(id);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [visibleTasks, bucket, searchTerm]);

  const loadExecutions = useCallback(() => {
    const request = ++executionsRequest.current;
    const limit = Math.min(MAX_VISIBLE_TASKS, Math.max(TASK_PAGE_SIZE, loadedTasksLimit.current));
    const filters = taskFilterParams(searchTermRef.current);
    const status = bucketStatusParam(bucket);
    const page = getTasks({ ...filters, limit, offset: 0 });
    // The rows stay unfiltered so Active Runs and backlog linking see every status; the server
    // count query supplies the filtered total for the bucket header.
    const counted = status
      ? getTasks({ ...filters, status, limit: 1, offset: 0 })
      : Promise.resolve(null);
    Promise.all([page, counted])
      .then(([res, countRes]) => {
        if (request !== executionsRequest.current) return;
        loadedTasksLimit.current = Math.min(
          MAX_VISIBLE_TASKS,
          Math.max(TASK_PAGE_SIZE, res.tasks.length)
        );
        setTasks(res.tasks);
        setTotalTasks(res.total);
        setBucketTotal(countRes ? countRes.total : res.total);
        setExecutionsError(null);
        setExecutionsInitialLoaded(true);
      })
      .catch((err) => {
        if (request !== executionsRequest.current) return;
        console.error('[agylity] could not load executions', err);
        setExecutionsError(err?.message || String(err));
        setExecutionsInitialLoaded(true);
      });
  }, [bucket]);

  const handleLoadMore = async () => {
    if (loadingMore) return;
    const remaining = MAX_VISIBLE_TASKS - tasks.length;
    if (remaining <= 0) return;
    setLoadingMore(true);
    const request = executionsRequest.current;
    const offset = tasks.length;
    try {
      const res = await getTasks({
        ...taskFilterParams(searchTermRef.current),
        limit: Math.min(TASK_PAGE_SIZE, remaining),
        offset,
      });
      if (request !== executionsRequest.current) return;
      loadedTasksLimit.current = Math.min(
        MAX_VISIBLE_TASKS,
        Math.max(TASK_PAGE_SIZE, offset + res.tasks.length)
      );
      setTasks((prev) => {
        const seen = new Set(prev.map((task) => task.id));
        return [...prev, ...res.tasks.filter((task) => !seen.has(task.id))];
      });
      setTotalTasks(res.total);
    } catch (err: any) {
      showNotification('error', `Could not load more executions: ${err?.message || String(err)}`);
    } finally {
      setLoadingMore(false);
    }
  };

  // Only the active scope is polled: a long finished history would otherwise ride every tick and
  // push the sections below it down the page.
  const loadBacklog = useCallback(async () => {
    try {
      const page = await getBacklogPage({ scope: 'active', limit: 500 });
      setBacklogTasks(page.tasks);
      if (page.finishedCount !== null) setFinishedCount(page.finishedCount);
      setBacklogError(null);
    } catch (err: any) {
      console.error('[agylity] could not load backlog', err);
      setBacklogError(err?.message || String(err));
    } finally {
      setBacklogInitialLoaded(true);
    }
  }, []);

  const loadRoutines = useCallback(async () => {
    try {
      const next = await getRoutines();
      const pending = pendingRoutineToggles.current;
      setRoutines(
        pending.size === 0
          ? next
          : next.map((r) => (pending.has(r.id) ? { ...r, enabled: pending.get(r.id)! } : r))
      );
      setRoutinesError(null);
    } catch (err: any) {
      console.error('[agylity] could not load routines', err);
      setRoutinesError(err?.message || String(err));
    } finally {
      setRoutinesInitialLoaded(true);
    }
  }, []);

  const loadRunners = useCallback(async () => {
    try {
      const response = await getRunners();
      setRunners(response.runners);
    } catch {
      // Keep the last known fleet: a failed poll is not an empty one.
    }
  }, []);

  useEffect(() => {
    const refreshAll = () => {
      // A background tab has nobody reading it: skip the tick rather than refetch four endpoints.
      if (document.hidden) return;
      loadExecutions();
      void loadBacklog();
      void loadRoutines();
      void loadRunners();
    };
    refreshAll();
    const timer = setInterval(refreshAll, 4000);
    document.addEventListener('visibilitychange', refreshAll);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshAll);
    };
  }, [loadExecutions, loadBacklog, loadRoutines, loadRunners]);

  const appliedSearchTerm = useRef(searchTerm);
  const appliedBucket = useRef(bucket);
  useEffect(() => {
    if (appliedSearchTerm.current === searchTerm && appliedBucket.current === bucket) return;
    appliedSearchTerm.current = searchTerm;
    setBucket(bucket);
    loadedTasksLimit.current = TASK_PAGE_SIZE;
    loadExecutions();
  }, [searchTerm, bucket, loadExecutions]);

  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      const tab = url.searchParams.get('tab');
      const status = url.searchParams.get('status');
      if (!tab && !status) return;
      if (status && STATUS_BUCKETS.some((entry) => entry.id === status)) {
        setBucket(status as StatusBucketId);
      }
      if (tab === 'executions') {
        document.getElementById('executions-heading')?.scrollIntoView({ block: 'start' });
      }
      url.searchParams.delete('tab');
      url.searchParams.delete('status');
      window.history.replaceState({}, '', url.toString());
    } catch {}
  }, [routeUrl]);

  useEffect(() => {
    if (!pendingInspection) return;
    if (pendingInspection.task) {
      setSelectedTask(pendingInspection.task);
      onClearPendingInspection?.();
      return;
    }
    const targetId = pendingInspection.targetId;
    if (!targetId) {
      onClearPendingInspection?.();
      return;
    }
    if (!executionsInitialLoaded || !routinesInitialLoaded || !backlogInitialLoaded) return;
    const routine = routines.find((item) => item.id === targetId);
    const backlogItem = backlogTasks.find((item) => item.id === targetId);
    const run = backlogItem ? linkedRunFor(backlogItem) : undefined;
    const scrollTargetId = run?.id ?? targetId;
    onClearPendingInspection?.();
    if (run) {
      setSelectedTask(run);
    } else if (routine) {
      onOpenComposer?.({ routine });
    } else if (backlogItem) {
      onOpenComposer?.({ backlog: backlogItem });
    }
    if (focusTaskCard(scrollTargetId)) return;
    if (!run && !routine && !backlogItem) {
      void getBacklogTask(targetId)
        .then((row) => {
          if (row.status === 'completed' || row.status === 'canceled') {
            setFinishedFocusId(targetId);
            setFinishedDrawerOpen(true);
          }
        })
        .catch(() => {});
    }
  }, [
    pendingInspection,
    onClearPendingInspection,
    onOpenComposer,
    executionsInitialLoaded,
    routinesInitialLoaded,
    backlogInitialLoaded,
    routines,
    backlogTasks,
    tasks,
    focusTaskCard,
  ]);

  // ?id= is applied once per navigation. Waiting for every initial list to settle keeps the
  // outcome independent of which fetch resolves first when the task list loads after mount.
  const handledSearchId = useRef<string | null>(null);
  useEffect(() => {
    if (lastSearchRoute.current !== routeUrl) {
      lastSearchRoute.current = routeUrl;
      handledSearchId.current = null;
    }
    let searchId: string | null = null;
    try {
      searchId = new URLSearchParams(window.location.search).get('id');
    } catch {
      searchId = null;
    }
    if (!searchId) {
      handledSearchId.current = null;
      return;
    }
    if (handledSearchId.current === searchId) return;
    if (!executionsInitialLoaded || !routinesInitialLoaded || !backlogInitialLoaded) return;

    const task = tasks.find((t) => t.id === searchId || t.originId === searchId);
    if (task) {
      handledSearchId.current = searchId;
      setSelectedTask(task);
      clearSearchId(searchId);
      return;
    }

    // A dispatched row hands its card to ACTIVE RUNS, so that run card is what the link names.
    const linkedBacklog = backlogTasks.find((item) => item.id === searchId);
    const run = linkedBacklog ? linkedRunFor(linkedBacklog) : undefined;
    if (run) {
      handledSearchId.current = searchId;
      clearSearchId(searchId);
      focusTaskCard(run.id);
      return;
    }

    if (focusTaskCard(searchId)) {
      handledSearchId.current = searchId;
      clearSearchId(searchId);
      return;
    }

    handledSearchId.current = searchId;
    const targetId = searchId;
    let cancelled = false;
    // A row past the loaded page is still inspectable through /api/tasks/:id.
    void getTask(targetId)
      .then(({ task: fresh }) => {
        if (cancelled) return;
        setSelectedTask(fresh);
        clearSearchId(targetId);
      })
      .catch((err: any) => {
        if (cancelled) return;
        // A finished row is not on screen by default: the finished drawer is the only place it renders.
        void getBacklogTask(targetId)
          .then((row) => {
            if (cancelled) return;
            if (row.status === 'completed' || row.status === 'canceled') {
              setFinishedFocusId(targetId);
              setFinishedDrawerOpen(true);
              clearSearchId(targetId);
              return;
            }
            clearSearchId(targetId);
            showNotification('error', 'The requested task or schedule was deleted or not found.');
          })
          .catch(() => {
            if (cancelled) return;
            clearSearchId(targetId);
            showNotification(
              'error',
              err?.response?.status === 404
                ? 'The requested task or schedule was deleted or not found.'
                : `Could not load the requested task: ${err?.message || String(err)}`
            );
          });
      });
    return () => {
      cancelled = true;
    };
  }, [
    routeUrl,
    tasks,
    backlogTasks,
    executionsInitialLoaded,
    routinesInitialLoaded,
    backlogInitialLoaded,
    focusTaskCard,
    showNotification,
  ]);

  const closeInspector = () => {
    handledSearchId.current = null;
    setSelectedTask(null);
    clearSearchId();
  };

  const focusOrigin = (originId: string) => {
    const origin = backlogTasks.find((item) => item.id === originId);
    const run = origin ? linkedRunFor(origin) : undefined;
    focusTaskCard(run?.id ?? originId);
  };

  // The poll replaces every task object; without re-pinning, an open inspector freezes at open.
  // A selected row past the loaded page is refreshed directly, and cleared once the run is gone.
  useEffect(() => {
    const current = selectedTaskRef.current;
    if (!current || !executionsInitialLoaded) return;
    const fresh = tasks.find((task) => task.id === current.id);
    if (fresh) {
      setSelectedTask((prev) => {
        if (!prev || prev.id !== fresh.id) return prev;
        const nextOutput = fresh.output ?? prev.output;
        if (prev.updatedAt === fresh.updatedAt && prev.output === nextOutput) return prev;
        return { ...prev, ...fresh, output: nextOutput };
      });
      return;
    }
    let cancelled = false;
    void getTask(current.id)
      .then(({ task: next }) => {
        if (cancelled) return;
        setSelectedTask((prev) => {
          if (!prev || prev.id !== next.id) return prev;
          const nextOutput = next.output ?? prev.output;
          if (prev.updatedAt === next.updatedAt && prev.output === nextOutput) return prev;
          return { ...prev, ...next, output: nextOutput };
        });
      })
      .catch((err: any) => {
        if (cancelled) return;
        if (err?.response?.status === 404) {
          setSelectedTask((prev) => (prev?.id === current.id ? null : prev));
          clearSearchId(current.id);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [tasks, executionsInitialLoaded]);

  useEffect(() => {
    const update = () => {
      const sentinel = filterSentinelRef.current;
      const bar = filterBarRef.current;
      if (!sentinel || !bar) return;
      setFilterBarStuck(
        bar.getBoundingClientRect().top > sentinel.getBoundingClientRect().bottom + 1
      );
    };
    window.addEventListener('scroll', update, { passive: true, capture: true });
    return () => window.removeEventListener('scroll', update, { capture: true });
  }, []);

  const handleDeleteTask = async (taskId: string) => {
    markLoading(taskId);
    try {
      await deleteTask(taskId);
      setSelectedIds((prev) => {
        if (!prev.has(taskId)) return prev;
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
      if (selectedTask?.id === taskId) closeInspector();
      loadExecutions();
      onRefresh?.();
    } catch (err: any) {
      showNotification('error', `Failed to delete run: ${err?.message || String(err)}`);
    } finally {
      clearLoading(taskId);
    }
  };

  const requestDeleteTask = (taskId: string) => {
    if (pendingDeleteTaskId === taskId) {
      if (deleteConfirmTimer.current) clearTimeout(deleteConfirmTimer.current);
      setPendingDeleteTaskId(null);
      void handleDeleteTask(taskId);
      return;
    }
    setPendingDeleteTaskId(taskId);
    if (deleteConfirmTimer.current) clearTimeout(deleteConfirmTimer.current);
    deleteConfirmTimer.current = setTimeout(
      () => setPendingDeleteTaskId(null),
      ABORT_CONFIRM_WINDOW_MS
    );
  };

  const handleDeleteSelected = async () => {
    const targets = visibleTasks.filter((task) => selectedIds.has(task.id));
    if (targets.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    setBulkNote(null);
    let deleted = 0;
    let skipped = 0;
    for (const task of targets) {
      if (ACTIVE_TASK_STATUSES.has(task.status)) {
        skipped++;
        continue;
      }
      try {
        await deleteTask(task.id);
        deleted++;
      } catch {
        skipped++;
      }
    }
    setBulkBusy(false);
    setSelectedIds(new Set());
    loadExecutions();
    onRefresh?.();
    showNotification(
      'success',
      skipped > 0
        ? `Deleted ${deleted} run${deleted === 1 ? '' : 's'} (${skipped} active skipped).`
        : `Deleted ${deleted} run${deleted === 1 ? '' : 's'}.`
    );
  };

  const handleCancelTask = async (taskId: string) => {
    markLoading(taskId);
    try {
      await cancelTask(taskId);
      loadExecutions();
      onRefresh?.();
      closeInspector();
      const number = tasks.find((t) => t.id === taskId)?.taskNumber;
      showNotification('success', number ? `Task #${number} cancelled` : 'Task cancelled');
    } catch (err: any) {
      showNotification('error', `Cancel failed: ${err?.message || String(err)}`);
    } finally {
      clearLoading(taskId);
    }
  };

  const requestAbort = (taskId: string) => {
    const task =
      tasks.find((candidate) => candidate.id === taskId) ??
      (selectedTask?.id === taskId ? selectedTask : undefined);
    if (!task || !ACTIVE_TASK_STATUSES.has(task.status)) return;
    if (abortConfirmTimer.current) clearTimeout(abortConfirmTimer.current);
    if (pendingAbortId === taskId) {
      setPendingAbortId(null);
      void handleCancelTask(taskId);
      return;
    }
    setPendingAbortId(taskId);
    abortConfirmTimer.current = setTimeout(() => setPendingAbortId(null), ABORT_CONFIRM_WINDOW_MS);
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllVisible = () => {
    const ids = visibleTasks.map((task) => task.id);
    setSelectedIds((prev) => (ids.every((id) => prev.has(id)) ? new Set() : new Set(ids)));
  };

  const handleRetryFailed = async () => {
    const targets = visibleTasks.filter(
      (task) => selectedIds.has(task.id) && (task.status === 'failed' || task.status === 'aborted')
    );
    if (targets.length === 0) return;
    setBulkBusy(true);
    let ok = 0;
    let refused = 0;
    let gone = 0;
    const queue = [...targets];
    const worker = async () => {
      for (;;) {
        const next = queue.shift();
        if (!next) return;
        try {
          await retryTask(next.id);
          ok += 1;
        } catch (err: any) {
          const status = err?.response?.status;
          if (status === 404) gone += 1;
          else refused += 1;
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    setBulkNote(`${ok} retried · ${refused} refused · ${gone} gone`);
    setBulkBusy(false);
    setSelectedIds(new Set());
    loadExecutions();
    onRefresh?.();
  };

  // Stop pauses only backlog-tier origins, then aborts each live run independently. A backlog run
  // is left active when its origin could not be paused, or the evaluator re-queues it on the next probe.
  const handleStopAndPause = async () => {
    const live = visibleTasks.filter(
      (task) => selectedIds.has(task.id) && ACTIVE_TASK_STATUSES.has(task.status)
    );
    if (live.length === 0) return;
    setBulkBusy(true);
    const backlogRuns = live.filter((task) => task.tier === 'backlog' && task.originId);
    const originIds = Array.from(new Set(backlogRuns.map((task) => task.originId as string)));
    const pausedOrigins = new Set<string>();
    const failedOrigins = new Set<string>();
    let pauseError: string | null = null;
    for (let index = 0; index < originIds.length; index += BULK_PAUSE_CHUNK) {
      const chunk = originIds.slice(index, index + BULK_PAUSE_CHUNK);
      try {
        const res = await bulkUpdateBacklog(chunk, 'pause');
        for (const item of res.items) pausedOrigins.add(item.id);
        for (const id of res.skipped) failedOrigins.add(id);
        for (const id of chunk) {
          if (!pausedOrigins.has(id) && !failedOrigins.has(id)) failedOrigins.add(id);
        }
        if (res.skipped.length > 0 || res.updated !== chunk.length) {
          pauseError ??= `${res.skipped.length} backlog item(s) could not be paused (${res.updated}/${chunk.length} paused)`;
        }
      } catch (err: any) {
        for (const id of chunk) failedOrigins.add(id);
        pauseError ??= err?.message || String(err);
      }
    }
    const abortable = live.filter(
      (task) => task.tier !== 'backlog' || !task.originId || pausedOrigins.has(task.originId)
    );
    let aborted = 0;
    for (const task of abortable) {
      try {
        await cancelTask(task.id);
        aborted += 1;
      } catch {}
    }
    const paused = pausedOrigins.size;
    setBulkNote(`${aborted} aborted · ${paused} backlog paused`);
    if (pauseError) {
      pushErrorToast(
        failedOrigins.size > 0
          ? 'Some backlog origins could not be paused; their runs were left active'
          : 'Could not pause backlog origins',
        pauseError
      );
    }
    setBulkBusy(false);
    setSelectedIds(new Set());
    loadExecutions();
    await loadBacklog();
    onRefresh?.();
  };

  const handleRetryTask = async (taskId: string) => {
    markLoading(taskId);
    try {
      await retryTask(taskId);
      loadExecutions();
      onRefresh?.();
      closeInspector();
      showNotification('success', `Task re-queued`);
    } catch (err: any) {
      showNotification('error', `Retry failed: ${err?.message || String(err)}`);
    } finally {
      clearLoading(taskId);
    }
  };

  const handleSyncGithub = async () => {
    setSyncingGithub(true);
    try {
      const res = await syncGithubBacklog();
      await loadBacklog();
      const canceled = res.canceledCount ? `, ${res.canceledCount} closed upstream` : '';
      if (res.success) {
        pushToast({
          tone: 'success',
          title: `GitHub sync imported ${res.importedCount} issue(s)`,
          message: `Label '${res.label}'${canceled}`,
        });
      } else {
        const failureLines = res.failures?.length
          ? res.failures.map((failure) => `${failure.repositoryId}: ${failure.reason}`)
          : res.failedRepos?.length
            ? [`Failed: ${res.failedRepos.join(', ')}`]
            : [];
        pushErrorToast(
          `GitHub sync failed (${res.importedCount} imported${canceled})`,
          failureLines.join('\n') || `Label '${res.label}'`
        );
      }
    } catch (err: any) {
      pushErrorToast('GitHub sync failed', err?.message || String(err));
    } finally {
      setSyncingGithub(false);
    }
  };

  const handleDispatchBacklog = async (item: BacklogTaskRecord) => {
    setBacklogActionId(item.id);
    try {
      const res = await dispatchBacklogTask(item.id);
      await loadBacklog();
      loadExecutions();
      if (!res.success || !res.taskId) {
        showNotification(
          'error',
          res.error || `Dispatch refused for backlog task #${item.taskNumber}`
        );
        return;
      }
      showNotification('success', `Dispatched backlog task #${item.taskNumber} to queue`);
    } catch (err: any) {
      showNotification('error', `Failed to dispatch backlog task: ${err?.message || String(err)}`);
    } finally {
      setBacklogActionId(null);
    }
  };

  const handleDeleteBacklog = async (id: string) => {
    setBacklogActionId(id);
    try {
      await deleteBacklogTask(id);
      clearSearchId(id);
      await loadBacklog();
      showNotification('success', `Deleted backlog task`);
    } catch (err: any) {
      showNotification('error', `Delete failed: ${err?.message || String(err)}`);
    } finally {
      setBacklogActionId(null);
    }
  };

  const handleToggleRoutineItem = async (routine: RoutineTaskRecord) => {
    if (pendingRoutineToggles.current.has(routine.id)) return;
    const nextEnabled = !routine.enabled;
    pendingRoutineToggles.current.set(routine.id, nextEnabled);
    setRoutines((prev) =>
      prev.map((r) => (r.id === routine.id ? { ...r, enabled: nextEnabled } : r))
    );
    try {
      const updated = await updateRoutine(routine.id, { enabled: nextEnabled });
      pendingRoutineToggles.current.delete(routine.id);
      setRoutines((prev) => prev.map((r) => (r.id === routine.id ? updated : r)));
    } catch (err: any) {
      pendingRoutineToggles.current.delete(routine.id);
      setRoutines((prev) =>
        prev.map((r) => (r.id === routine.id ? { ...r, enabled: routine.enabled } : r))
      );
      showNotification('error', `Failed to toggle routine: ${err?.message || String(err)}`);
    }
  };

  const handleTriggerRoutineNow = async (routine: RoutineTaskRecord) => {
    setRoutineActionId(routine.id);
    try {
      const res = await triggerRoutine(routine.id);
      await loadRoutines();
      loadExecutions();
      if (!res.success || !res.taskId) {
        showNotification('error', res.error || `Trigger refused for routine "${routine.title}"`);
        return;
      }
      showNotification('success', `Triggered routine "${routine.title}"`);
    } catch (err: any) {
      showNotification('error', `Failed to trigger routine: ${err?.message || String(err)}`);
    } finally {
      setRoutineActionId(null);
    }
  };

  const handleDeleteRoutine = async (id: string) => {
    setRoutineActionId(id);
    try {
      await deleteRoutine(id);
      clearSearchId(id);
      await loadRoutines();
      showNotification('success', `Deleted routine`);
    } catch (err: any) {
      showNotification('error', `Delete failed: ${err?.message || String(err)}`);
    } finally {
      setRoutineActionId(null);
    }
  };

  const originLists: TaskOriginLists = {
    backlog: backlogInitialLoaded ? backlogTasks : null,
    routines: routinesInitialLoaded ? routines : null,
  };

  const renderOriginLink = (t: SwarmTask) => (
    <TaskOriginLabel task={t} lists={originLists} onOpen={focusOrigin} />
  );

  const repoLabel = (repositoryId: string): string =>
    repos.find((repo) => repo.id === repositoryId)?.name || repositoryId;

  const latestRoutineRun = (routine: RoutineTaskRecord): SwarmTask | undefined =>
    (routine.lastTaskId ? tasks.find((t) => t.id === routine.lastTaskId) : undefined) ??
    tasks.find((t) => t.originId === routine.id && t.tier === 'routine');

  const bucketLabel = STATUS_BUCKETS.find((entry) => entry.id === bucket)?.label ?? 'All';
  const activeFilterLabel = searchTerm ? `${bucketLabel} \u00b7 "${searchTerm}"` : bucketLabel;
  const cappedTasks = tasks.length >= MAX_VISIBLE_TASKS && tasks.length < totalTasks;
  const hasMoreTasks = tasks.length < totalTasks && !cappedTasks;
  const clearFilters = () => {
    setBucket('all');
    setQuery('');
  };

  const activeRuns = tasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status));

  // A dispatched row whose run is already on screen would render twice, so the run card owns it.
  const linkedRunFor = (item: BacklogTaskRecord): SwarmTask | undefined =>
    item.status === 'dispatched'
      ? activeRuns.find((run) => run.originId === item.id || run.id === item.swarmTaskId)
      : undefined;
  const runningBacklog = backlogTasks.filter((item) => linkedRunFor(item) !== undefined);
  // A dispatched row with no run on screen is drifted state, so it stays in the grid.
  const shownBacklog = backlogTasks.filter((item) => linkedRunFor(item) === undefined);

  const backlogEmptyCopy =
    backlogTasks.length === 0
      ? "No backlog work items queued. Create one with 'New Task' or pull them with 'Pull Issues'."
      : runningBacklog.length > 0
        ? 'No backlog items waiting: active runs are shown above.'
        : 'No active backlog items.';

  return (
    <div class="flex flex-col gap-5 pb-8 2xl:gap-7">
      <div class="flex flex-wrap items-center gap-2 border-b border-pine-highlight pb-4">
        <button
          type="button"
          onClick={handleSyncGithub}
          disabled={!githubSyncConfigured || syncingGithub}
          class="flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-pine-highlight bg-pine-overlay px-3.5 text-xs font-semibold text-pine-text transition-colors hover:bg-pine-highlight focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:text-sm"
          title={
            githubSyncConfigured
              ? 'Pull open GitHub issues labelled for the backlog'
              : GITHUB_SYNC_UNCONFIGURED_HINT
          }
        >
          <Icon
            icon={faCloudArrowDown}
            class={`size-3.5 ${syncingGithub ? 'animate-pulse' : ''}`}
          />
          <span>{syncingGithub ? 'Pulling...' : 'Pull Issues'}</span>
        </button>
        <button
          type="button"
          onClick={() => onOpenComposer?.({})}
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

      <div class="flex flex-col">
        <section aria-labelledby="active-runs-heading" class={SECTION}>
          <SectionHeader id="active-runs-heading" title="Active Runs" count={activeRuns.length} />

          {activeRuns.length === 0 ? (
            <EmptyCard>
              No tasks queued or executing. Use the &apos;New Task&apos; button above to start a
              run.
            </EmptyCard>
          ) : (
            <div class={CARD_GRID}>
              {activeRuns.map((run) => (
                <ActiveRunCard
                  key={run.id}
                  run={run}
                  highlighted={highlightedId === run.id}
                  busy={actionLoading.has(run.id)}
                  abortArmed={pendingAbortId === run.id}
                  noRunnerOnline={!runnerCoversRepo(runners, run.repositoryId)}
                  onOpen={setSelectedTask}
                  onAbort={requestAbort}
                />
              ))}
            </div>
          )}
        </section>

        <section aria-labelledby="backlog-heading" class={SECTION}>
          <SectionHeader id="backlog-heading" title="Backlog" count={shownBacklog.length}>
            {finishedCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setFinishedFocusId(null);
                  setFinishedDrawerOpen(true);
                }}
                class="min-h-11 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-2.5 text-xs font-semibold whitespace-nowrap text-pine-subtle transition-colors hover:bg-pine-highlight hover:text-pine-text focus-visible:ring-2 focus-visible:ring-pine-iris focus-visible:outline-hidden sm:min-h-8"
              >
                Finished ({finishedCount > 99 ? '99+' : finishedCount})
              </button>
            )}
          </SectionHeader>

          {!backlogInitialLoaded ? (
            <EmptyCard>Loading backlog tasks...</EmptyCard>
          ) : shownBacklog.length === 0 ? (
            <EmptyCard>
              {backlogError ? `Could not load backlog: ${backlogError}` : backlogEmptyCopy}
            </EmptyCard>
          ) : (
            <div id="backlog-grid" class={CARD_GRID}>
              {shownBacklog.map((item) => (
                <BacklogCard
                  key={item.id}
                  item={item}
                  repositoryLabel={repoLabel(item.repositoryId)}
                  highlighted={highlightedId === item.id}
                  busy={backlogActionId === item.id}
                  confirmingDelete={pendingDelete === item.id}
                  onDispatch={() => handleDispatchBacklog(item)}
                  onEdit={() => onOpenComposer?.({ backlog: item })}
                  onAskDelete={() => setPendingDelete(item.id)}
                  onConfirmDelete={() => {
                    setPendingDelete(null);
                    void handleDeleteBacklog(item.id);
                  }}
                  onCancelDelete={() => setPendingDelete(null)}
                />
              ))}
            </div>
          )}
        </section>

        {routinesEnabled && (
          <section aria-labelledby="routines-heading" class={SECTION}>
            <SectionHeader id="routines-heading" title="Routines" count={routines.length} />

            {!routinesInitialLoaded ? (
              <EmptyCard>Loading routine templates...</EmptyCard>
            ) : routines.length === 0 ? (
              <EmptyCard>
                {routinesError
                  ? `Could not load routines: ${routinesError}`
                  : "No routines configured. Create one with 'New Task' to burn quota before weekly resets."}
              </EmptyCard>
            ) : (
              <div class={CARD_GRID}>
                {routines.map((routine) => (
                  <RoutineCard
                    key={routine.id}
                    routine={routine}
                    repositoryLabels={(routine.repositoryIds?.length
                      ? routine.repositoryIds
                      : [routine.repositoryId]
                    ).map(repoLabel)}
                    lastTask={latestRoutineRun(routine)}
                    highlighted={highlightedId === routine.id}
                    busy={routineActionId === routine.id}
                    confirmingDelete={pendingDelete === routine.id}
                    onOpenTask={setSelectedTask}
                    onToggle={() => handleToggleRoutineItem(routine)}
                    onTrigger={() => handleTriggerRoutineNow(routine)}
                    onEdit={() => onOpenComposer?.({ routine })}
                    onAskDelete={() => setPendingDelete(routine.id)}
                    onConfirmDelete={() => {
                      setPendingDelete(null);
                      void handleDeleteRoutine(routine.id);
                    }}
                    onCancelDelete={() => setPendingDelete(null)}
                  />
                ))}
              </div>
            )}
          </section>
        )}

        <section aria-labelledby="executions-heading" class={SECTION}>
          <SectionHeader
            id="executions-heading"
            title="Execution History"
            count={executionsInitialLoaded ? bucketTotal : tasks.length}
          >
            {(hasMoreTasks || cappedTasks) && (
              <span class="font-mono text-xs text-pine-subtle tabular-nums">
                {cappedTasks
                  ? `showing ${tasks.length} of ${totalTasks}`
                  : `showing ${visibleTasks.length}`}
              </span>
            )}
          </SectionHeader>

          <div class="flex flex-col">
            <div ref={filterSentinelRef} aria-hidden="true" class="h-0" />
            <div
              ref={filterBarRef}
              class="sticky z-10 mb-2 flex flex-wrap items-center gap-2 bg-pine-base py-2 max-md:top-13 md:-top-6 2xl:-top-8"
            >
              <div
                role="group"
                aria-label="Filter executions by status"
                class="flex max-w-full flex-wrap gap-1 rounded-lg border border-pine-highlight bg-pine-surface p-1"
              >
                {STATUS_BUCKETS.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    aria-pressed={bucket === entry.id}
                    onClick={() => setBucket(entry.id)}
                    class={`cursor-pointer rounded-md px-3 py-1 text-xs font-semibold whitespace-nowrap uppercase transition-colors ${
                      bucket === entry.id
                        ? 'bg-pine-iris text-pine-base'
                        : 'text-pine-subtle hover:bg-pine-overlay/60 hover:text-pine-text'
                    }`}
                  >
                    {entry.label}
                  </button>
                ))}
              </div>

              <input
                id="task-filter-input"
                type="search"
                value={query}
                onInput={(event) => setQuery(event.currentTarget.value)}
                placeholder="Filter by title, repo, model or #"
                aria-label="Filter executions"
                class="h-9 w-full min-w-0 rounded-lg border border-pine-highlight bg-pine-surface px-3 text-xs text-pine-text placeholder:text-pine-muted focus-visible:border-pine-iris focus-visible:ring-1 focus-visible:ring-pine-iris focus-visible:outline-hidden sm:w-auto sm:max-w-xs sm:flex-1"
              />

              {(() => {
                const selectedTasks = visibleTasks.filter((task) => selectedIds.has(task.id));
                const hasActiveSelected = selectedTasks.some((task) =>
                  ACTIVE_TASK_STATUSES.has(task.status)
                );
                const hasFailedSelected = selectedTasks.some(
                  (task) => task.status === 'failed' || task.status === 'aborted'
                );
                const hasDeletableSelected = selectedTasks.some(
                  (task) => !ACTIVE_TASK_STATUSES.has(task.status)
                );
                return (
                  <BulkActionBar
                    selectedCount={selectedTasks.length}
                    busy={bulkBusy}
                    note={bulkNote}
                    onStopAndPause={hasActiveSelected ? handleStopAndPause : undefined}
                    onRetryFailed={hasFailedSelected ? handleRetryFailed : undefined}
                    onDelete={hasDeletableSelected ? handleDeleteSelected : undefined}
                    onClear={() => {
                      setBulkNote(null);
                      setSelectedIds(new Set());
                    }}
                  />
                );
              })()}
              {filterBarStuck && (
                <div
                  aria-hidden="true"
                  class="pointer-events-none absolute inset-x-0 -bottom-2 h-2 bg-linear-to-b from-black/25 to-transparent"
                />
              )}
            </div>

            {desktopLayout ? (
              <div class="hidden lg:block">
                <ExecutionTable
                  tasks={visibleTasks}
                  loadError={executionsError}
                  activeTaskId={activeTaskId}
                  onActiveTaskId={setActiveTaskId}
                  onOpen={setSelectedTask}
                  onAbort={requestAbort}
                  activeFilterLabel={activeFilterLabel}
                  onClearFilters={clearFilters}
                  pendingAbortId={pendingAbortId}
                  selectable
                  selectedIds={selectedIds}
                  onToggleSelected={toggleSelected}
                  onToggleAll={toggleAllVisible}
                  allSelected={
                    visibleTasks.length > 0 &&
                    visibleTasks.every((task) => selectedIds.has(task.id))
                  }
                />
              </div>
            ) : (
              <div class="flex flex-col gap-2 lg:hidden">
                {visibleTasks.map((task) => (
                  <MobileTaskCard
                    key={task.id}
                    task={task}
                    busy={actionLoading.has(task.id)}
                    abortArmed={pendingAbortId === task.id}
                    onOpen={setSelectedTask}
                    onAbort={requestAbort}
                    onRetry={handleRetryTask}
                    selectable
                    selectedIds={selectedIds}
                    onToggleSelected={toggleSelected}
                  />
                ))}

                {visibleTasks.length === 0 && (
                  <div class="rounded-xl border border-pine-highlight bg-pine-surface p-6 text-center text-xs text-pine-subtle">
                    <p>
                      {executionsError
                        ? `Could not load executions: ${executionsError}`
                        : `No executions match ${activeFilterLabel}.`}
                    </p>
                    {!executionsError && (
                      <button
                        type="button"
                        onClick={clearFilters}
                        class="mt-2 min-h-11 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 text-xs font-semibold text-pine-text hover:bg-pine-highlight"
                      >
                        Clear filters
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {hasMoreTasks && (
              <button
                type="button"
                onClick={() => void handleLoadMore()}
                disabled={loadingMore}
                class="min-h-11 cursor-pointer rounded-lg border border-pine-highlight bg-pine-overlay px-3 py-2 text-sm text-pine-text enabled:hover:bg-pine-highlight disabled:opacity-50"
              >
                {loadingMore ? 'Loading...' : `Load more (${tasks.length} of ${totalTasks})`}
              </button>
            )}
          </div>
        </section>
      </div>

      {selectedTask && (
        <SlideOverDrawer
          token={selectedTask.id}
          label="Execution"
          ariaLabel={
            selectedTask.title || `Task #${selectedTask.taskNumber ?? 0} execution details`
          }
          width="inspector"
          onClosed={closeInspector}
        >
          <ExecutionInspectorContent
            task={selectedTask}
            onAbort={requestAbort}
            abortArmed={pendingAbortId === selectedTask.id}
            onRetry={handleRetryTask}
            onDelete={requestDeleteTask}
            deleteArmed={pendingDeleteTaskId === selectedTask.id}
            actionLoading={actionLoading.has(selectedTask.id)}
            noRunnerOnline={!runnerCoversRepo(runners, selectedTask.repositoryId)}
            renderOrigin={renderOriginLink}
          />
        </SlideOverDrawer>
      )}

      {finishedDrawerOpen && (
        <FinishedBacklogDrawer
          onClose={() => {
            setFinishedDrawerOpen(false);
            void loadBacklog();
          }}
          initialFocusId={finishedFocusId}
          repositoryLabel={repoLabel}
          onCountChange={(next) => setFinishedCount(next ?? 0)}
        />
      )}
    </div>
  );
};
