import { useCallback, useState } from 'preact/hooks';
import { setBacklogRunArmed as updateBacklogRunArmed } from '../api';
import type { RoutineTemplate } from '../config/routineTemplates';
import type { BacklogTaskRecord, RepositoryConfig, RoutineTaskRecord, SwarmTask } from '../types';
import { configStore, useStore } from '../state';
import { pushToast, type ToastTone } from '../state/toastStore';
import { ConfirmDialog } from './ConfirmDialog';
import { STATUS_BUCKETS, statusMatchesBucket } from './tasks/statusLabels';
import { buildTrackedPrMap, normalizePrUrlKey } from './tasks/PrStatusBadge';
import { TaskOriginLabel, type TaskOriginLists } from './tasks/TaskOrigin';
import { ActiveRunsPanel } from './tasks/view/ActiveRunsPanel';
import { BacklogPanel } from './tasks/view/BacklogPanel';
import { linkedRunFor } from './tasks/view/derived';
import { ExecutionsPanel } from './tasks/view/ExecutionsPanel';
import { FinishedBacklogDrawer } from './tasks/FinishedBacklogDrawer';
import { OpenPrsPanel } from './tasks/view/OpenPrsPanel';
import { RoutinesPanel } from './tasks/view/RoutinesPanel';
import { TaskInspectorDrawer } from './tasks/view/TaskInspectorDrawer';
import { PullIssuesModal } from './tasks/view/PullIssuesModal';
import { TasksToolbar } from './tasks/view/TasksToolbar';
import { useTaskActions } from './tasks/view/useTaskActions';
import { useTaskInspection } from './tasks/view/useTaskInspection';
import { useTasksData } from './tasks/view/useTasksData';

export interface PendingTaskInspection {
  task?: SwarmTask;
  targetId?: string;
}

interface TasksViewProps {
  routeUrl?: string;
  pendingInspection?: PendingTaskInspection | null;
  onClearPendingInspection?: () => void;
  onRefresh?: () => void;
  onOpenComposer?: (initial?: {
    backlog?: BacklogTaskRecord;
    routine?: RoutineTaskRecord;
    routineTemplate?: RoutineTemplate;
    followUp?: SwarmTask;
  }) => void;
}

export const TasksView = ({
  routeUrl,
  pendingInspection,
  onClearPendingInspection,
  onRefresh,
  onOpenComposer,
}: TasksViewProps = {}) => {
  const config = useStore(configStore).config;
  const repos: RepositoryConfig[] = config.resolved?.repositories || [];
  const githubSyncConfigured = repos.length > 0;
  const routinesEnabled = config.resolved?.routinesEnabled !== false;
  const backlogAutoDispatch = Boolean(config.resolved?.backlogAutoDispatch);
  const [pullModalOpen, setPullModalOpen] = useState(false);
  const [backlogRunBusy, setBacklogRunBusy] = useState(false);

  const showNotification = useCallback((tone: ToastTone, title: string, message?: string) => {
    pushToast({ tone, title, message });
  }, []);

  const {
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
  } = useTasksData(showNotification);

  const visibleTasks = tasks.filter((task) => statusMatchesBucket(task.status, bucket));
  const trackedPrsByUrl = buildTrackedPrMap(trackedPrs);
  const allKnownTasks =
    activeRuns.length > 0
      ? [...activeRuns, ...tasks.filter((t) => !activeRuns.some((a) => a.id === t.id))]
      : tasks;

  const {
    selectedTask,
    setSelectedTask,
    highlightedId,
    focusOrigin,
    closeInspector,
    finishedDrawerOpen,
    setFinishedDrawerOpen,
    finishedFocusId,
    openFinishedDrawer,
  } = useTaskInspection({
    routeUrl,
    pendingInspection,
    onClearPendingInspection,
    onOpenComposer,
    tasks: allKnownTasks,
    backlogTasks,
    routines,
    executionsInitialLoaded,
    routinesInitialLoaded,
    backlogInitialLoaded,
    setBucket,
    showNotification,
  });

  const {
    selectedIds,
    toggleSelected,
    toggleAllVisible,
    actionLoading,
    pendingConfirm,
    clearPendingConfirm,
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
  } = useTaskActions({
    tasks: allKnownTasks,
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
  });

  const originLists: TaskOriginLists = {
    backlog: backlogInitialLoaded ? backlogTasks : null,
    routines: routinesInitialLoaded ? routines : null,
  };

  const renderOriginLink = (t: SwarmTask) => (
    <TaskOriginLabel task={t} lists={originLists} onOpen={focusOrigin} />
  );

  const repoLabel = (repositoryId: string): string =>
    repos.find((repo) => repo.id === repositoryId)?.name || repositoryId;

  const bucketLabel = STATUS_BUCKETS.find((entry) => entry.id === bucket)?.label ?? 'All';
  const activeFilterLabel = searchTerm ? `${bucketLabel} \u00b7 "${searchTerm}"` : bucketLabel;
  const clearFilters = () => {
    setBucket('all');
    setQuery('');
  };

  const runningBacklog = backlogTasks.filter(
    (item) => linkedRunFor(item, activeRuns) !== undefined
  );
  // A dispatched row with no run on screen is drifted state, so it stays in the grid.
  const shownBacklog = backlogTasks.filter((item) => linkedRunFor(item, activeRuns) === undefined);

  const backlogEmptyCopy =
    backlogTasks.length === 0
      ? "No backlog work items queued. Create one with 'New Task' or pull them with 'Pull Issues'."
      : runningBacklog.length > 0
        ? 'No backlog items waiting: active runs are shown above.'
        : 'No active backlog items.';

  const pendingBacklogCount = backlogTasks.filter((item) => item.status === 'pending').length;

  const handleToggleBacklogRun = async () => {
    setBacklogRunBusy(true);
    try {
      const next = !backlogRunArmed;
      const result = await updateBacklogRunArmed(next);
      setBacklogRunArmed(result.armed);
      showNotification(
        'success',
        result.armed
          ? result.spawnedCount > 0
            ? `Started backlog run (${result.spawnedCount} dispatched)`
            : 'Backlog run armed'
          : 'Backlog run stopped'
      );
      await loadBacklog();
      loadExecutions();
      onRefresh?.();
    } catch (err: any) {
      showNotification('error', `Could not update backlog run: ${err?.message || String(err)}`);
    } finally {
      setBacklogRunBusy(false);
    }
  };

  return (
    <div class="flex flex-col gap-5 pb-8 2xl:gap-7">
      <TasksToolbar
        githubSyncConfigured={githubSyncConfigured}
        syncingGithub={syncingGithub}
        backlogAutoDispatch={backlogAutoDispatch}
        backlogRunArmed={backlogRunArmed}
        backlogRunBusy={backlogRunBusy}
        pendingBacklogCount={pendingBacklogCount}
        onSyncGithub={() => setPullModalOpen(true)}
        onToggleBacklogRun={() => void handleToggleBacklogRun()}
        onNewTask={() => onOpenComposer?.({})}
      />

      <PullIssuesModal
        isOpen={pullModalOpen}
        syncing={syncingGithub}
        importingIssue={importingIssue}
        repositories={repos}
        onClose={() => setPullModalOpen(false)}
        onPull={(options) => void handleSyncGithub(options)}
        onImportIssue={handleImportIssue}
      />

      <div class="flex flex-col">
        <ActiveRunsPanel
          activeRuns={activeRuns}
          highlightedId={highlightedId}
          actionLoading={actionLoading}
          runners={runners}
          onOpen={setSelectedTask}
          requestAbort={requestAbort}
        />

        <OpenPrsPanel
          prs={openTrackedPrs}
          refreshing={refreshingTrackedPrs}
          repositoryLabel={repoLabel}
          onRefresh={() => void handleRefreshTrackedPrs()}
        />

        <BacklogPanel
          loaded={backlogInitialLoaded}
          error={backlogError}
          items={shownBacklog}
          emptyCopy={backlogEmptyCopy}
          finishedCount={finishedCount}
          highlightedId={highlightedId}
          actionId={backlogActionId}
          repositoryLabel={repoLabel}
          onOpenFinished={openFinishedDrawer}
          onDispatch={handleDispatchBacklog}
          onEdit={(item) => onOpenComposer?.({ backlog: item })}
          onAskDelete={requestDeleteBacklog}
        />

        {routinesEnabled && (
          <RoutinesPanel
            loaded={routinesInitialLoaded}
            error={routinesError}
            routines={routines}
            tasks={tasks}
            trackedPrs={trackedPrs}
            highlightedId={highlightedId}
            actionId={routineActionId}
            repositoryLabel={repoLabel}
            onOpenTask={setSelectedTask}
            onToggle={handleToggleRoutineItem}
            onTrigger={handleTriggerRoutineNow}
            onEdit={(routine) => onOpenComposer?.({ routine })}
            onUseTemplate={(routineTemplate) => onOpenComposer?.({ routineTemplate })}
            onAskDelete={requestDeleteRoutine}
          />
        )}

        <ExecutionsPanel
          visibleTasks={visibleTasks}
          trackedPrsByUrl={trackedPrsByUrl}
          loadedCount={tasks.length}
          executionsInitialLoaded={executionsInitialLoaded}
          bucketTotal={bucketTotal}
          totalTasks={totalTasks}
          executionsError={executionsError}
          loadingMore={loadingMore}
          onLoadMore={handleLoadMore}
          desktopLayout={desktopLayout}
          actionLoading={actionLoading}
          onOpen={setSelectedTask}
          requestAbort={requestAbort}
          onRetry={handleRetryTask}
          filter={{
            bucket,
            query,
            activeFilterLabel,
            onBucketChange: setBucket,
            onQueryChange: setQuery,
            onClear: clearFilters,
          }}
          bulk={{
            selectedIds,
            busy: bulkBusy,
            onToggleSelected: toggleSelected,
            onToggleAll: toggleAllVisible,
            onStopAndPause: () => void handleStopAndPause(),
            onRetryFailed: () => void handleRetryFailed(),
            onDelete: () => void handleDeleteSelected(),
            onClear: clearSelection,
          }}
        />
      </div>

      {selectedTask && (
        <TaskInspectorDrawer
          task={selectedTask}
          trackedPr={
            selectedTask.prUrl
              ? trackedPrsByUrl.get(normalizePrUrlKey(selectedTask.prUrl))
              : undefined
          }
          requestAbort={requestAbort}
          handleRetryTask={handleRetryTask}
          onFollowUp={(task) => {
            closeInspector();
            onOpenComposer?.({ followUp: task });
          }}
          requestDeleteTask={requestDeleteTask}
          actionLoading={actionLoading}
          runners={runners}
          renderOrigin={renderOriginLink}
          onClosed={closeInspector}
        />
      )}

      <ConfirmDialog
        isOpen={pendingConfirm !== null}
        title={
          pendingConfirm?.kind === 'abort-task'
            ? 'Abort active run?'
            : pendingConfirm?.kind === 'delete-routine'
              ? 'Delete routine?'
              : pendingConfirm?.kind === 'delete-backlog'
                ? 'Delete backlog item?'
                : 'Delete execution record?'
        }
        description={
          pendingConfirm?.kind === 'abort-task' ? (
            <>
              Cancel <span class="font-medium text-pine-text">{pendingConfirm.label}</span>. Any
              in-flight work on the runner will be stopped.
            </>
          ) : pendingConfirm ? (
            <>
              Permanently remove{' '}
              <span class="font-medium text-pine-text">{pendingConfirm.label}</span>.
            </>
          ) : null
        }
        confirmLabel={pendingConfirm?.kind === 'abort-task' ? 'Abort' : 'Delete'}
        onConfirm={confirmPendingAction}
        onCancel={clearPendingConfirm}
      />

      {finishedDrawerOpen && (
        <FinishedBacklogDrawer
          initialFocusId={finishedFocusId}
          repositoryLabel={repoLabel}
          onClose={() => {
            setFinishedDrawerOpen(false);
            void loadBacklog();
          }}
          onCountChange={(next) => setFinishedCount(next ?? 0)}
        />
      )}
    </div>
  );
};
