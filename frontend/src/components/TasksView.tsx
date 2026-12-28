import { useCallback, useState } from 'preact/hooks';
import { setAutonomyQuench } from '../api';
import type { BacklogTaskRecord, RepositoryConfig, RoutineTaskRecord, SwarmTask } from '../types';
import { configStore, useStore } from '../state';
import { pushToast, type ToastTone } from '../state/toastStore';
import { STATUS_BUCKETS, statusMatchesBucket } from './tasks/statusLabels';
import { buildTrackedPrMap, normalizePrUrlKey } from './tasks/PrStatusBadge';
import { TaskOriginLabel, type TaskOriginLists } from './tasks/TaskOrigin';
import { ActiveRunsPanel } from './tasks/view/ActiveRunsPanel';
import { BacklogPanel } from './tasks/view/BacklogPanel';
import { linkedRunFor } from './tasks/view/derived';
import { ExecutionsPanel } from './tasks/view/ExecutionsPanel';
import { OpenPrsPanel } from './tasks/view/OpenPrsPanel';
import { RoutinesPanel } from './tasks/view/RoutinesPanel';
import { TaskFinishedDrawer } from './tasks/view/TaskFinishedDrawer';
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
  const [pullModalOpen, setPullModalOpen] = useState(false);
  const [pausingAutonomy, setPausingAutonomy] = useState(false);

  const showNotification = useCallback((tone: ToastTone, title: string, message?: string) => {
    pushToast({ tone, title, message });
  }, []);

  const handlePauseAutonomy = useCallback(
    async (durationMinutes: number) => {
      setPausingAutonomy(true);
      try {
        await setAutonomyQuench(durationMinutes);
        const label =
          durationMinutes >= 60 && durationMinutes % 60 === 0
            ? `${durationMinutes / 60}h`
            : `${durationMinutes}m`;
        showNotification(
          'success',
          `Autonomy paused for ${label}`,
          'Manual dispatches still run immediately.'
        );
        onRefresh?.();
      } catch (err) {
        showNotification(
          'error',
          'Failed to pause autonomy',
          err instanceof Error ? err.message : undefined
        );
      } finally {
        setPausingAutonomy(false);
      }
    },
    [onRefresh, showNotification]
  );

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
    pendingAbortId,
    pendingDeleteTaskId,
    pendingDelete,
    setPendingDelete,
    bulkBusy,
    backlogActionId,
    routineActionId,
    syncingGithub,
    importingIssue,
    requestAbort,
    requestDeleteTask,
    handleRetryTask,
    handleDeleteSelected,
    handleRetryFailed,
    handleStopAndPause,
    clearSelection,
    handleSyncGithub,
    handleImportIssue,
    handleDispatchBacklog,
    handleDeleteBacklog,
    handleToggleRoutineItem,
    handleTriggerRoutineNow,
    handleDeleteRoutine,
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

  return (
    <div class="flex flex-col gap-5 pb-8 2xl:gap-7">
      <TasksToolbar
        githubSyncConfigured={githubSyncConfigured}
        syncingGithub={syncingGithub}
        pausingAutonomy={pausingAutonomy}
        onSyncGithub={() => setPullModalOpen(true)}
        onPauseAutonomy={(minutes) => void handlePauseAutonomy(minutes)}
        onNewTask={() => onOpenComposer?.({})}
      />

      <PullIssuesModal
        isOpen={pullModalOpen}
        syncing={syncingGithub}
        repositories={repos}
        onClose={() => setPullModalOpen(false)}
        onPull={(options) => void handleSyncGithub(options)}
      />

      <div class="flex flex-col">
        <ActiveRunsPanel
          activeRuns={activeRuns}
          highlightedId={highlightedId}
          actionLoading={actionLoading}
          pendingAbortId={pendingAbortId}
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
          repositories={repos}
          importingIssue={importingIssue}
          highlightedId={highlightedId}
          actionId={backlogActionId}
          pendingDelete={pendingDelete}
          repositoryLabel={repoLabel}
          onImportIssue={handleImportIssue}
          onOpenFinished={openFinishedDrawer}
          onDispatch={handleDispatchBacklog}
          onEdit={(item) => onOpenComposer?.({ backlog: item })}
          onAskDelete={setPendingDelete}
          onConfirmDelete={(id) => {
            setPendingDelete(null);
            void handleDeleteBacklog(id);
          }}
          onCancelDelete={() => setPendingDelete(null)}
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
            pendingDelete={pendingDelete}
            repositoryLabel={repoLabel}
            onOpenTask={setSelectedTask}
            onToggle={handleToggleRoutineItem}
            onTrigger={handleTriggerRoutineNow}
            onEdit={(routine) => onOpenComposer?.({ routine })}
            onAskDelete={setPendingDelete}
            onConfirmDelete={(id) => {
              setPendingDelete(null);
              void handleDeleteRoutine(id);
            }}
            onCancelDelete={() => setPendingDelete(null)}
            onRoutinesChanged={() => void loadRoutines()}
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
          pendingAbortId={pendingAbortId}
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
          pendingAbortId={pendingAbortId}
          pendingDeleteTaskId={pendingDeleteTaskId}
          actionLoading={actionLoading}
          runners={runners}
          renderOrigin={renderOriginLink}
          onClosed={closeInspector}
        />
      )}

      <TaskFinishedDrawer
        open={finishedDrawerOpen}
        initialFocusId={finishedFocusId}
        repositoryLabel={repoLabel}
        onClose={() => {
          setFinishedDrawerOpen(false);
          void loadBacklog();
        }}
        onCountChange={(next) => setFinishedCount(next ?? 0)}
      />
    </div>
  );
};
