import {
  clampPollTimeoutMs,
  MAX_POLL_TIMEOUT_MS,
  type CoordinatorCore,
} from './coordinatorSupport.js';
import {
  isGithubRemoteTask,
  resolveReasoningEffortForModel,
  type CascadeHop,
  type RunnerLeaseBlockReason,
} from './models.js';
import type { RunnerSystemInfo, SwarmTask } from './queue.js';

export interface RunnerPollRequest {
  runnerId: string;
  runnerName?: string;
  labels?: string[];
  repositories?: string[];
  systemInfo?: RunnerSystemInfo;
  timeoutMs?: number;
  /** False when the coordinator holds no GitHub PAT: GitHub remotes are then not claimable. */
  leaseGithubTasks?: boolean;
  /** Called for every task withheld by that guard, so the caller can say why nothing was leased. */
  onLeaseBlocked?: (task: SwarmTask, reason: RunnerLeaseBlockReason) => void;
}

export const pollForTask = async (
  core: CoordinatorCore,
  pollReq: RunnerPollRequest,
  abortSignal?: AbortSignal
): Promise<SwarmTask | null> => {
  const tryClaim = (skipIdleHeartbeat = false): SwarmTask | null => {
    const claimed = core.queue.claimNext({
      runnerId: pollReq.runnerId,
      runnerName: pollReq.runnerName,
      labels: pollReq.labels,
      repositories: pollReq.repositories,
      systemInfo: pollReq.systemInfo,
      skipIdleHeartbeat,
      eligibilityCheck: (candidate) => {
        if (pollReq.leaseGithubTasks === false && isGithubRemoteTask(candidate)) {
          core.log.debug(
            'Runner %s cannot lease task %s: coordinator holds no GitHub token',
            pollReq.runnerId,
            candidate.id
          );
          pollReq.onLeaseBlocked?.(candidate, 'missing_github_token');
          return { allowed: false };
        }
        const evaluate = (model?: string) =>
          core.evaluateEligibility({
            model,
            scheduleMode: candidate.scheduleMode,
            allowOverage: candidate.allowOverage,
          });
        const primary = evaluate(candidate.model);
        const allowedHops: CascadeHop[] = [];
        const seenModels = new Set<string>();
        const consider = (hop: CascadeHop): void => {
          const evaluation = evaluate(hop.model);
          if (!evaluation.allowed) return;
          if (seenModels.has(evaluation.resolvedModel)) return;
          seenModels.add(evaluation.resolvedModel);
          allowedHops.push({
            model: evaluation.resolvedModel,
            effort: resolveReasoningEffortForModel(evaluation.resolvedModel, hop.effort),
          });
        };
        consider({ model: candidate.model, effort: candidate.effort });
        // A blocked primary hop must not park a task whose later hops are dispatchable.
        for (const hop of candidate.cascade) {
          if (hop.model === candidate.model) continue;
          consider(hop);
        }
        if (
          allowedHops.length === 0 &&
          !candidate.expiresAt &&
          primary.code === 'QUOTA_BURN_CONDITIONS_NOT_MET'
        ) {
          const key = `${candidate.id}:${primary.reason ?? ''}`;
          if (!core.state.wedgedQueuedClaims.has(key)) {
            core.state.wedgedQueuedClaims.add(key);
            core.log.warn(
              'Task %s is queued with no expiry and cannot be released: %s',
              candidate.id,
              primary.reason ?? 'pre-reset conditions not met'
            );
          }
        }
        return {
          allowed: allowedHops.length > 0,
          resolvedModel: allowedHops[0]?.model ?? primary.resolvedModel,
          cascade: allowedHops,
        };
      },
    });
    if (claimed) {
      core.log.debug(
        'Runner %s leased task %s "%s" (%s, pool=%s)',
        pollReq.runnerId,
        claimed.id,
        claimed.title,
        claimed.repositoryName,
        claimed.poolGroup
      );
    }
    return claimed;
  };

  // A claim nobody reads strands the task until its lease expires, so a hung-up client gets nothing.
  const clientGone = (): boolean => abortSignal?.aborted === true;
  if (clientGone()) return null;

  const immediate = tryClaim();
  if (immediate) {
    core.burnKick.fire(immediate);
    return immediate;
  }

  const timeoutMs = clampPollTimeoutMs(pollReq.timeoutMs);
  if (timeoutMs <= 0 || abortSignal?.aborted) {
    return null;
  }

  return new Promise<SwarmTask | null>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      core.bus.off('task:available', onAvailable);
      abortSignal?.removeEventListener('abort', onAbort);
    };

    const onAvailable = () => {
      if (clientGone()) {
        cleanup();
        resolve(null);
        return;
      }
      const claimed = tryClaim(true);
      if (claimed) {
        cleanup();
        core.burnKick.fire(claimed);
        resolve(claimed);
      }
    };

    const onAbort = () => {
      cleanup();
      resolve(null);
    };

    core.bus.on('task:available', onAvailable);
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    // CodeQL's resource-exhaustion sanitizer needs a relational bound in this function; Math.* passes taint through.
    timer = setTimeout(
      () => {
        cleanup();
        resolve(null);
      },
      timeoutMs < MAX_POLL_TIMEOUT_MS ? timeoutMs : MAX_POLL_TIMEOUT_MS
    );
  });
};
