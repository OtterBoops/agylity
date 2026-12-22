import type { ConfigStore } from '../config/store.js';
import type { Coordinator } from '../coordinator/index.js';
import type { NotifierOptions } from '../notify/types.js';
import type { QuotaClient as IQuotaClient, QuotaSnapshot } from '../sentry/models.js';

export const buildNotifierHooks = (
  configStore: ConfigStore,
  quotaClient: IQuotaClient,
  coordinator: Coordinator
): NotifierOptions => ({
  onQuotaRequested: async (): Promise<QuotaSnapshot[]> => {
    return await quotaClient.fetchQuota();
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
});
