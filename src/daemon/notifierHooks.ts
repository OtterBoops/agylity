import type { ConfigStore } from '../config/store.js';
import type { Coordinator } from '../coordinator/index.js';
import { isTerminalTaskStatus } from '../coordinator/models.js';
import type { NotifierOptions } from '../notify/types.js';
import type { QuotaClient as IQuotaClient, QuotaSnapshot } from '../sentry/models.js';
import { resolveTaskTitle } from '../shared/titles.js';

export const buildNotifierHooks = (
  configStore: ConfigStore,
  quotaClient: IQuotaClient,
  coordinator: Coordinator
): NotifierOptions => {
  const retryInFlight = new Set<string>();

  return {
    onQuotaRequested: async (): Promise<QuotaSnapshot[]> => {
      return await quotaClient.fetchQuota();
    },
    onStatusRequested: () => {
      const forecast = coordinator.getDispatchForecast();
      const runners = coordinator.listRunners();
      const runnersTotal = runners.length;
      const runnersOnline = runners.filter((r) => r.enabled && r.status !== 'offline').length;
      const runnerNames = new Map(runners.map((r) => [r.runnerId, r.name]));
      const activeRuns = coordinator.queue.listActiveTasks().map((task) => ({
        id: task.id,
        title: task.title,
        poolGroup: task.poolGroup,
        startedAt: task.claimedAt ?? task.createdAt,
        runnerName: task.runnerId ? (runnerNames.get(task.runnerId) ?? null) : null,
      }));
      return { forecast, activeRuns, runnersOnline, runnersTotal };
    },
    onBacklogListRequested: (limit = 10) => {
      return coordinator.queue.listBacklogTasks({ status: 'pending', limit });
    },
    onBacklogAddRequested: (req) => {
      try {
        const title = resolveTaskTitle(req.title, req.prompt);
        const item = coordinator.queue.createBacklogTask({
          repositoryId: req.repositoryId,
          title,
          prompt: req.prompt,
        });
        return { success: true, item };
      } catch (err: any) {
        return { success: false, error: err?.message ?? String(err) };
      }
    },
    onTaskAbortRequested: async (taskId) => {
      const res = await coordinator.cancelTask(taskId);
      if (!res) return { success: false, taskId, error: 'Task not found' };
      if (!res.applied) {
        return {
          success: false,
          taskId,
          status: res.task.status,
          error: `Task is already ${res.task.status}`,
        };
      }
      return { success: true, taskId, status: res.task.status };
    },
    onTaskRetryRequested: async (taskId) => {
      const existing = coordinator.queue.getTask(taskId);
      if (!existing) return { success: false, taskId, error: 'Task not found' };
      if (!isTerminalTaskStatus(existing.status)) {
        return {
          success: false,
          taskId,
          status: existing.status,
          error: `Task is still ${existing.status}; only a finished task can be retried`,
        };
      }
      if (retryInFlight.has(taskId)) {
        return {
          success: false,
          taskId,
          status: existing.status,
          error: 'Task retry is already in progress',
        };
      }
      retryInFlight.add(taskId);
      let res;
      try {
        res = await coordinator.retryTask(existing);
      } finally {
        retryInFlight.delete(taskId);
      }
      return {
        success: res.success,
        taskId: res.taskId ?? taskId,
        status: res.status,
        error: res.error,
      };
    },
    onOwnerDiscovered: (ownerId: string): void => {
      const currentConfig = configStore.resolveConfig();
      if (!currentConfig.discordOwnerUserId) {
        configStore.setOverride('discordOwnerUserId', ownerId);
      }
    },
    onDispatchRequested: async (req) => {
      const startedAt = Date.now();
      const disp = await coordinator.dispatch({
        repositoryId: req.repositoryId,
        repositoryName: req.repositoryName,
        repositoryPath: req.repositoryPath,
        cloneUrl: req.cloneUrl,
        prompt: req.prompt,
        requestedBy: req.requestedBy,
        requestedByUserId: req.requestedByUserId,
        cascade: req.cascade,
        requiredLabels: req.requiredLabels,
        allowOverage: req.allowOverage,
        pushBranch: req.pushBranch,
      });
      return {
        success: disp.success,
        taskId: disp.taskId,
        branchName: disp.branchName,
        output: disp.output,
        error: disp.error,
        status: disp.status,
        scheduleMode: disp.scheduleMode,
        code: disp.code,
        durationMs: disp.durationMs ?? Date.now() - startedAt,
      };
    },
    onContinueRequested: async (req) => {
      const startedAt = Date.now();
      const disp = await coordinator.dispatchContinuation({
        taskId: req.taskId,
        branchName: req.branchName,
        prompt: req.prompt,
        requestedBy: req.requestedBy,
        requestedByUserId: req.requestedByUserId,
        cascade: req.cascade,
        repositoryName: req.repositoryName,
        repositoryId: req.repositoryId,
      });
      return {
        success: disp.success,
        taskId: disp.taskId,
        branchName: disp.branchName,
        output: disp.output,
        error: disp.error,
        status: disp.status,
        scheduleMode: disp.scheduleMode,
        code: disp.code,
        durationMs: disp.durationMs ?? Date.now() - startedAt,
      };
    },
  };
};
