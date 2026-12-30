import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { BacklogTaskRecord, RoutineTaskRecord, SwarmTask } from '../../../types';
import {
  bulkUpdateBacklog,
  cancelTask,
  deleteBacklogTask,
  deleteRoutine,
  deleteTask,
  dispatchBacklogTask,
  importBacklogIssue,
  retryTask,
  syncGithubBacklog,
  type GithubSyncOptions,
  triggerRoutine,
  updateRoutine,
} from '../../../api';
import { pushErrorToast, pushToast, type ToastTone } from '../../../state/toastStore';
import { ACTIVE_TASK_STATUSES } from '../badges';
import type { StatusBucketId } from '../statusLabels';
import { BULK_PAUSE_CHUNK, clearSearchId } from './constants';
import { pruneSelection } from './selection';

export type PendingTaskConfirm =
  | { kind: 'abort-task'; id: string; label: string }
  | { kind: 'delete-task'; id: string; label: string }
  | { kind: 'delete-backlog'; id: string; label: string }
  | { kind: 'delete-routine'; id: string; label: string };

interface TaskActionsOptions {
  tasks: SwarmTask[];
  visibleTasks: SwarmTask[];
  searchTerm: string;
  bucket: StatusBucketId;
  selectedTask: SwarmTask | null;
  closeInspector: () => void;
  setRoutines: (update: (routines: RoutineTaskRecord[]) => RoutineTaskRecord[]) => void;
  pendingRoutineToggles: { current: Map<string, boolean> };
  loadExecutions: () => void;
  loadBacklog: () => Promise<void>;
  loadRoutines: () => Promise<void>;
  onRefresh?: () => void;
  showNotification: (tone: ToastTone, title: string, message?: string) => void;
}

export const useTaskActions = ({
  tasks,
  visibleTasks,
  searchTerm,
  bucket,
  selectedTask,
  closeInspector,
  setRoutines,
  pendingRoutineToggles,
  loadExecutions,
  loadBacklog,
  loadRoutines,
  onRefresh,
  showNotification,
}: TaskActionsOptions) => {
  const [actionLoading, setActionLoading] = useState<Set<string>>(new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingTaskConfirm | null>(null);
  const [syncingGithub, setSyncingGithub] = useState(false);
  const [importingIssue, setImportingIssue] = useState(false);
  const [backlogActionId, setBacklogActionId] = useState<string | null>(null);
  const [routineActionId, setRoutineActionId] = useState<string | null>(null);

  const lastPruneSearch = useRef(searchTerm);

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

  useEffect(() => {
    const searchChanged = lastPruneSearch.current !== searchTerm;
    lastPruneSearch.current = searchTerm;
    const visibleIds = new Set(visibleTasks.map((task) => task.id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      if (searchChanged) return new Set();
      const next = pruneSelection(prev, visibleIds);
      return next.size === prev.size ? prev : next;
    });
  }, [visibleTasks, bucket, searchTerm]);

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

  const taskLabelFor = (taskId: string): string => {
    const task =
      tasks.find((candidate) => candidate.id === taskId) ??
      (selectedTask?.id === taskId ? selectedTask : undefined);
    if (!task) return 'this run';
    const num = task.taskNumber ? `#${task.taskNumber}` : '';
    const title = (task.title ?? '').trim();
    return num && title ? `${num} (${title})` : num || title || 'this run';
  };

  const requestDeleteTask = (taskId: string) =>
    setPendingConfirm({ kind: 'delete-task', id: taskId, label: taskLabelFor(taskId) });

  const handleDeleteSelected = async () => {
    const targets = visibleTasks.filter((task) => selectedIds.has(task.id));
    if (targets.length === 0 || bulkBusy) return;
    setBulkBusy(true);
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
    setPendingConfirm({ kind: 'abort-task', id: taskId, label: taskLabelFor(taskId) });
  };

  const requestDeleteBacklog = (item: BacklogTaskRecord) =>
    setPendingConfirm({ kind: 'delete-backlog', id: item.id, label: item.title });

  const requestDeleteRoutine = (routine: RoutineTaskRecord) =>
    setPendingConfirm({ kind: 'delete-routine', id: routine.id, label: routine.title });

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

  const clearSelection = () => {
    setSelectedIds(new Set());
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
    setBulkBusy(false);
    setSelectedIds(new Set());
    loadExecutions();
    onRefresh?.();
    const skippedDetails = [
      refused > 0 ? `${refused} refused` : null,
      gone > 0 ? `${gone} gone` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    showNotification(
      ok === 0 && (refused > 0 || gone > 0) ? 'error' : 'success',
      `Retried ${ok} run${ok === 1 ? '' : 's'}`,
      skippedDetails || undefined
    );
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
    if (pauseError) {
      pushErrorToast(
        failedOrigins.size > 0
          ? 'Some backlog origins could not be paused; their runs were left active'
          : 'Could not pause backlog origins',
        pauseError
      );
    } else {
      showNotification(
        'success',
        `Aborted ${aborted} run${aborted === 1 ? '' : 's'}`,
        paused > 0 ? `${paused} backlog item${paused === 1 ? '' : 's'} paused` : undefined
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

  const handleSyncGithub = async (options?: GithubSyncOptions) => {
    setSyncingGithub(true);
    try {
      const res = await syncGithubBacklog(options);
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

  const handleImportIssue = async (repositoryId: string, issueNumber: number): Promise<boolean> => {
    setImportingIssue(true);
    try {
      const res = await importBacklogIssue(repositoryId, issueNumber);
      await loadBacklog();
      if (res.alreadyExists) {
        pushToast({
          tone: 'success',
          title: `Issue #${issueNumber} is already in the backlog`,
          message: `Existing item is ${res.item.status}.`,
        });
        return true;
      }
      pushToast({
        tone: 'success',
        title: `Imported issue #${issueNumber}`,
        message: res.item.title,
      });
      return true;
    } catch (err: any) {
      pushErrorToast(`Failed to import issue #${issueNumber}`, err?.message || String(err));
      return false;
    } finally {
      setImportingIssue(false);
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

  const confirmPendingAction = () => {
    if (!pendingConfirm) return;
    const action = pendingConfirm;
    setPendingConfirm(null);
    if (action.kind === 'abort-task') void handleCancelTask(action.id);
    else if (action.kind === 'delete-task') void handleDeleteTask(action.id);
    else if (action.kind === 'delete-backlog') void handleDeleteBacklog(action.id);
    else void handleDeleteRoutine(action.id);
  };

  return {
    selectedIds,
    toggleSelected,
    toggleAllVisible,
    actionLoading,
    pendingConfirm,
    clearPendingConfirm: () => setPendingConfirm(null),
    confirmPendingAction,
    bulkBusy,
    backlogActionId,
    routineActionId,
    syncingGithub,
    importingIssue,
    requestAbort,
    requestDeleteTask,
    requestDeleteBacklog,
    requestDeleteRoutine,
    handleRetryTask,
    handleDeleteSelected,
    handleRetryFailed,
    handleStopAndPause,
    clearSelection,
    handleSyncGithub,
    handleImportIssue,
    handleDispatchBacklog,
    handleToggleRoutineItem,
    handleTriggerRoutineNow,
  };
};
