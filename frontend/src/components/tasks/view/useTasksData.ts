import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type {
  BacklogTaskRecord,
  RoutineTaskRecord,
  SwarmRunnerRecord,
  SwarmTask,
  TrackedPrRecord,
} from '../../../types';
import {
  getBacklogPage,
  getRoutines,
  getRunners,
  getTasks,
  getTrackedPrs,
  refreshTrackedPrs,
} from '../../../api';
import type { ToastTone } from '../../../state/toastStore';
import type { StatusBucketId } from '../statusLabels';
import {
  bucketStatusParam,
  DESKTOP_TASKS_QUERY,
  initialStatusBucket,
  MAX_VISIBLE_TASKS,
  TASK_PAGE_SIZE,
  taskFilterParams,
} from './constants';
import { activeRunsFrom } from './derived';

type ShowNotification = (tone: ToastTone, title: string, message?: string) => void;

const SEARCH_DEBOUNCE_MS = 250;
const ACTIVE_RUNS_STATUS_PARAM = 'queued,claimed,executing';

export const useTasksData = (showNotification: ShowNotification) => {
  const [tasks, setTasks] = useState<SwarmTask[]>([]);
  const [activeRuns, setActiveRuns] = useState<SwarmTask[]>([]);
  const [executionsInitialLoaded, setExecutionsInitialLoaded] = useState(false);
  const [bucket, setBucket] = useState<StatusBucketId>(initialStatusBucket);
  const [query, setQuery] = useState('');
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState('');
  const [totalTasks, setTotalTasks] = useState(0);
  const [bucketTotal, setBucketTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);

  const [routines, setRoutines] = useState<RoutineTaskRecord[]>([]);
  const [routinesInitialLoaded, setRoutinesInitialLoaded] = useState(false);
  const [desktopLayout, setDesktopLayout] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(DESKTOP_TASKS_QUERY).matches
      : true
  );

  const [backlogTasks, setBacklogTasks] = useState<BacklogTaskRecord[]>([]);
  const [backlogInitialLoaded, setBacklogInitialLoaded] = useState(false);
  const [finishedCount, setFinishedCount] = useState(0);
  const [backlogRunArmed, setBacklogRunArmed] = useState(false);

  // One slot per fetch: a success must only ever clear its own failure.
  const [executionsError, setExecutionsError] = useState<string | null>(null);
  const [backlogError, setBacklogError] = useState<string | null>(null);
  const [routinesError, setRoutinesError] = useState<string | null>(null);
  const [runners, setRunners] = useState<SwarmRunnerRecord[]>([]);
  const [trackedPrs, setTrackedPrs] = useState<TrackedPrRecord[]>([]);
  const [openTrackedPrs, setOpenTrackedPrs] = useState<TrackedPrRecord[]>([]);
  const [refreshingTrackedPrs, setRefreshingTrackedPrs] = useState(false);

  const loadedTasksLimit = useRef(TASK_PAGE_SIZE);
  const executionsRequest = useRef(0);
  const searchTermRef = useRef('');
  const bucketRef = useRef<StatusBucketId>(bucket);
  // Tracks in-flight routine toggle requests so 4s polls never flicker the switch back.
  const pendingRoutineToggles = useRef<Map<string, boolean>>(new Map());

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === '') {
      setDebouncedSearchTerm('');
      return;
    }
    const timer = setTimeout(() => setDebouncedSearchTerm(trimmed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const searchTerm = debouncedSearchTerm;
  searchTermRef.current = searchTerm;
  bucketRef.current = bucket;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(DESKTOP_TASKS_QUERY);
    const sync = () => setDesktopLayout(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  const loadExecutions = useCallback(() => {
    const request = ++executionsRequest.current;
    const limit = Math.min(MAX_VISIBLE_TASKS, Math.max(TASK_PAGE_SIZE, loadedTasksLimit.current));
    const currentSearch = searchTermRef.current;
    const filters = taskFilterParams(currentSearch);
    const status = bucketStatusParam(bucketRef.current);
    const page = getTasks({ ...filters, limit, offset: 0 });
    // The rows stay unfiltered by status so Active Runs and backlog linking see every status; the
    // server count query supplies the filtered total for the bucket header. When a search term is
    // active, fetch unfiltered active runs separately so the Active Runs banner and backlog stay intact.
    const counted = status
      ? getTasks({ ...filters, status, limit: 1, offset: 0 })
      : Promise.resolve(null);
    const active = currentSearch
      ? getTasks({ status: ACTIVE_RUNS_STATUS_PARAM, limit: 200, offset: 0 }).catch(() => null)
      : Promise.resolve(null);
    Promise.all([page, counted, active])
      .then(([res, countRes, activeRes]) => {
        if (request !== executionsRequest.current) return;
        loadedTasksLimit.current = Math.min(
          MAX_VISIBLE_TASKS,
          Math.max(TASK_PAGE_SIZE, res.tasks.length)
        );
        setTasks(res.tasks);
        if (!currentSearch) {
          setActiveRuns(activeRunsFrom(res.tasks));
        } else if (activeRes) {
          setActiveRuns(activeRunsFrom(activeRes.tasks));
        }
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
  }, []);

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
      setBacklogRunArmed(page.runArmed);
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

  const loadTrackedPrs = useCallback(async () => {
    try {
      const [all, open] = await Promise.all([
        getTrackedPrs({ limit: 200 }),
        getTrackedPrs({ state: 'open', limit: 200 }),
      ]);
      setTrackedPrs(all);
      setOpenTrackedPrs(open);
    } catch {
      // Keep last known PR states when a background poll fails.
    }
  }, []);

  const handleRefreshTrackedPrs = useCallback(async () => {
    if (refreshingTrackedPrs) return;
    setRefreshingTrackedPrs(true);
    try {
      const result = await refreshTrackedPrs();
      setOpenTrackedPrs(result.prs);
      await loadTrackedPrs();
      if (result.failedRepos.length > 0) {
        showNotification(
          'error',
          'PR refresh partially failed',
          `Failed for: ${result.failedRepos.join(', ')}`
        );
      } else {
        showNotification(
          'success',
          'Tracked PRs refreshed',
          `Polled ${result.polled} open PR${result.polled === 1 ? '' : 's'}${result.healed > 0 ? `, healed ${result.healed}` : ''}.`
        );
      }
    } catch (err: any) {
      showNotification(
        'error',
        'Failed to refresh tracked PRs',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setRefreshingTrackedPrs(false);
    }
  }, [loadTrackedPrs, refreshingTrackedPrs, showNotification]);

  useEffect(() => {
    const refreshAll = () => {
      // A background tab has nobody reading it: skip the tick rather than refetch four endpoints.
      if (document.hidden) return;
      loadExecutions();
      void loadBacklog();
      void loadRoutines();
      void loadRunners();
      void loadTrackedPrs();
    };
    refreshAll();
    const timer = setInterval(refreshAll, 4000);
    document.addEventListener('visibilitychange', refreshAll);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshAll);
    };
  }, [loadExecutions, loadBacklog, loadRoutines, loadRunners, loadTrackedPrs]);

  const appliedSearchTerm = useRef(searchTerm);
  const appliedBucket = useRef(bucket);
  useEffect(() => {
    if (appliedSearchTerm.current === searchTerm && appliedBucket.current === bucket) return;
    appliedSearchTerm.current = searchTerm;
    appliedBucket.current = bucket;
    loadedTasksLimit.current = TASK_PAGE_SIZE;
    loadExecutions();
  }, [searchTerm, bucket, loadExecutions]);

  return {
    tasks,
    activeRuns,
    executionsInitialLoaded,
    executionsError,
    bucket,
    setBucket,
    query,
    setQuery,
    searchTerm,
    totalTasks,
    bucketTotal,
    loadingMore,
    handleLoadMore,
    backlogTasks,
    backlogInitialLoaded,
    backlogError,
    finishedCount,
    setFinishedCount,
    backlogRunArmed,
    setBacklogRunArmed,
    routines,
    setRoutines,
    routinesInitialLoaded,
    routinesError,
    runners,
    trackedPrs,
    openTrackedPrs,
    refreshingTrackedPrs,
    handleRefreshTrackedPrs,
    pendingRoutineToggles,
    loadExecutions,
    loadBacklog,
    loadRoutines,
    desktopLayout,
  };
};
