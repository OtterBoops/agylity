import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { BacklogTaskRecord, RoutineTaskRecord, SwarmTask } from '../../../types';
import { getBacklogTask, getTask, getTasks } from '../../../api';
import type { ToastTone } from '../../../state/toastStore';
import { STATUS_BUCKETS, type StatusBucketId } from '../statusLabels';
import { clearSearchId, HIGHLIGHT_MS, taskCardElement } from './constants';
import { activeRunsFrom, linkedRunFor } from './derived';

interface TaskInspectionOptions {
  routeUrl?: string;
  pendingInspection?: { task?: SwarmTask; targetId?: string } | null;
  onClearPendingInspection?: () => void;
  onOpenComposer?: (initial?: { backlog?: BacklogTaskRecord; routine?: RoutineTaskRecord }) => void;
  tasks: SwarmTask[];
  backlogTasks: BacklogTaskRecord[];
  routines: RoutineTaskRecord[];
  executionsInitialLoaded: boolean;
  routinesInitialLoaded: boolean;
  backlogInitialLoaded: boolean;
  setBucket: (bucket: StatusBucketId) => void;
  showNotification: (tone: ToastTone, title: string, message?: string) => void;
}

export const useTaskInspection = ({
  routeUrl,
  pendingInspection,
  onClearPendingInspection,
  onOpenComposer,
  tasks,
  backlogTasks,
  routines,
  executionsInitialLoaded,
  routinesInitialLoaded,
  backlogInitialLoaded,
  setBucket,
  showNotification,
}: TaskInspectionOptions) => {
  const [selectedTask, setSelectedTask] = useState<SwarmTask | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [finishedDrawerOpen, setFinishedDrawerOpen] = useState(false);
  const [finishedFocusId, setFinishedFocusId] = useState<string | null>(null);

  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedTaskRef = useRef<SwarmTask | null>(null);
  const lastSearchRoute = useRef<string | undefined>(routeUrl);
  const handledSearchId = useRef<string | null>(null);

  selectedTaskRef.current = selectedTask;

  useEffect(
    () => () => {
      if (highlightTimer.current) {
        clearTimeout(highlightTimer.current);
        highlightTimer.current = null;
      }
    },
    []
  );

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
      } else if (tab === 'schedules' || tab === 'routines') {
        document.getElementById('routines-heading')?.scrollIntoView({ block: 'start' });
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
    const run = backlogItem ? linkedRunFor(backlogItem, activeRunsFrom(tasks)) : undefined;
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

    const numericId = /^\d+$/.test(searchId) ? Number(searchId) : null;
    const task = tasks.find(
      (t) =>
        t.id === searchId ||
        t.originId === searchId ||
        (numericId !== null && t.taskNumber === numericId)
    );
    if (task) {
      handledSearchId.current = searchId;
      setSelectedTask(task);
      clearSearchId(searchId);
      return;
    }

    const routine = routines.find(
      (r) => r.id === searchId || (numericId !== null && r.taskNumber === numericId)
    );
    if (routine) {
      handledSearchId.current = searchId;
      clearSearchId(searchId);
      onOpenComposer?.({ routine });
      return;
    }

    // A dispatched row hands its card to ACTIVE RUNS, so that run card is what the link names.
    const linkedBacklog = backlogTasks.find(
      (item) => item.id === searchId || (numericId !== null && item.taskNumber === numericId)
    );
    if (linkedBacklog) {
      handledSearchId.current = searchId;
      clearSearchId(searchId);
      const run = linkedRunFor(linkedBacklog, activeRunsFrom(tasks));
      if (run) {
        focusTaskCard(run.id);
      } else if (!focusTaskCard(linkedBacklog.id)) {
        onOpenComposer?.({ backlog: linkedBacklog });
      }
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
    let settled = false;
    // A row past the loaded page is still inspectable through /api/tasks/:id.
    const resolveRemoteTask = () => {
      void getTask(targetId)
        .then(({ task: fresh }) => {
          if (cancelled) return;
          settled = true;
          setSelectedTask(fresh);
          clearSearchId(targetId);
        })
        .catch((err: any) => {
          if (cancelled) return;
          // A finished row is not on screen by default: the finished drawer is the only place it renders.
          void getBacklogTask(targetId)
            .then((row) => {
              if (cancelled) return;
              settled = true;
              if (row.status === 'completed' || row.status === 'canceled') {
                setFinishedFocusId(targetId);
                setFinishedDrawerOpen(true);
                clearSearchId(targetId);
                return;
              }
              clearSearchId(targetId);
              onOpenComposer?.({ backlog: row });
            })
            .catch(() => {
              if (cancelled) return;
              settled = true;
              clearSearchId(targetId);
              showNotification(
                'error',
                err?.response?.status === 404
                  ? 'The requested task or schedule was deleted or not found.'
                  : `Could not load the requested task: ${err?.message || String(err)}`
              );
            });
        });
    };
    if (numericId !== null) {
      void getTasks({ taskNumber: numericId, limit: 1 })
        .then((page) => {
          if (cancelled) return;
          const match = page.tasks[0];
          if (match) {
            settled = true;
            setSelectedTask(match);
            clearSearchId(targetId);
            return;
          }
          resolveRemoteTask();
        })
        .catch(() => {
          if (cancelled) return;
          resolveRemoteTask();
        });
    } else {
      resolveRemoteTask();
    }
    return () => {
      cancelled = true;
      if (!settled && handledSearchId.current === targetId) {
        handledSearchId.current = null;
      }
    };
  }, [
    routeUrl,
    tasks,
    backlogTasks,
    routines,
    executionsInitialLoaded,
    routinesInitialLoaded,
    backlogInitialLoaded,
    focusTaskCard,
    onOpenComposer,
    showNotification,
  ]);

  const closeInspector = () => {
    handledSearchId.current = null;
    setSelectedTask(null);
    clearSearchId();
  };

  const focusOrigin = (originId: string) => {
    const origin = backlogTasks.find((item) => item.id === originId);
    const run = origin ? linkedRunFor(origin, activeRunsFrom(tasks)) : undefined;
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

  const openFinishedDrawer = () => {
    setFinishedFocusId(null);
    setFinishedDrawerOpen(true);
  };

  return {
    selectedTask,
    setSelectedTask,
    highlightedId,
    focusOrigin,
    closeInspector,
    finishedDrawerOpen,
    setFinishedDrawerOpen,
    finishedFocusId,
    openFinishedDrawer,
  };
};
