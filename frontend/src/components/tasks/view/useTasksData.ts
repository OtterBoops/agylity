import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type {
  BacklogTaskRecord,
  RoutineTaskRecord,
  SwarmRunnerRecord,
  SwarmTask,
} from '../../../types';
import { getBacklogPage, getRoutines, getRunners, getTasks } from '../../../api';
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

type ShowNotification = (tone: ToastTone, title: string, message?: string) => void;

export const useTasksData = (showNotification: ShowNotification) => {
  const [tasks, setTasks] = useState<SwarmTask[]>([]);
  const [executionsInitialLoaded, setExecutionsInitialLoaded] = useState(false);
  const [bucket, setBucket] = useState<StatusBucketId>(initialStatusBucket);
  const [query, setQuery] = useState('');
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

  // One slot per fetch: a success must only ever clear its own failure.
  const [executionsError, setExecutionsError] = useState<string | null>(null);
  const [backlogError, setBacklogError] = useState<string | null>(null);
  const [routinesError, setRoutinesError] = useState<string | null>(null);
  const [runners, setRunners] = useState<SwarmRunnerRecord[]>([]);

  const loadedTasksLimit = useRef(TASK_PAGE_SIZE);
  const executionsRequest = useRef(0);
  const searchTermRef = useRef('');
  // Tracks in-flight routine toggle requests so 4s polls never flicker the switch back.
  const pendingRoutineToggles = useRef<Map<string, boolean>>(new Map());

  const searchTerm = query.trim();
  searchTermRef.current = searchTerm;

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

  return {
    tasks,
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
    routines,
    setRoutines,
    routinesInitialLoaded,
    routinesError,
    runners,
    pendingRoutineToggles,
    loadExecutions,
    loadBacklog,
    loadRoutines,
    desktopLayout,
  };
};
