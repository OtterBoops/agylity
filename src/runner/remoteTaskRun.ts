import type { Logger } from '../logs/logger.js';
import type { SwarmTask } from '../coordinator/queue.js';
import type { TaskExecutor, TaskExecutionResult } from './executor.js';
import type { MaterializedExtensions } from './extensions.js';
import { gitErrorText } from './git.js';
import { reportTaskHeartbeat, reportTaskStatus } from './remoteTransport.js';

const HEARTBEAT_INTERVAL_MS = 10000;
const STATUS_REPORT_ATTEMPTS = 2;

export interface RemoteTaskRunContext {
  runnerId: string;
  runnerName: string;
  baseUrl: string;
  headers: Record<string, string>;
  isStale: () => boolean;
  isRunAborted: () => boolean;
  log: Logger;
  executor: TaskExecutor;
  githubToken?: string;
  gitIdentity?: { name?: string; email?: string };
  githubFooterEnabled?: boolean;
  extensions?: MaterializedExtensions;
}

export class RemoteTaskRun {
  private taskAbortController: AbortController | null = null;
  private currentExecutingTaskId: string | null = null;

  public get executingTaskId(): string | null {
    return this.currentExecutingTaskId;
  }

  public abort(): void {
    this.taskAbortController?.abort();
  }

  public async run(task: SwarmTask, context: RemoteTaskRunContext): Promise<SwarmTask> {
    const { baseUrl, headers, runnerId, runnerName, isStale, isRunAborted, log, executor } =
      context;
    const taskAbort = new AbortController();
    this.taskAbortController = taskAbort;
    let outputTail = '';
    // Marked busy before the claim is announced: the idle gate and the status callback both key off
    // this id, and an update must never run between the executing report and the executor starting.
    this.currentExecutingTaskId = task.id;

    const clearTask = (): void => {
      if (this.currentExecutingTaskId === task.id) this.currentExecutingTaskId = null;
      if (this.taskAbortController === taskAbort) this.taskAbortController = null;
    };

    const acceptedClaim = await reportTaskStatus(
      baseUrl,
      headers,
      task.id,
      {
        status: 'executing',
        runnerId,
        message: `Runner ${runnerName} (${runnerId}) executing task on ${task.repositoryName}`,
      },
      log
    );
    if (!acceptedClaim) {
      clearTask();
      return task;
    }
    if (isStale()) {
      clearTask();
      return task;
    }

    let heartbeatInFlight = false;
    const heartbeatTimer = setInterval(() => {
      if (isStale()) return;
      // A slow beat must not stack up behind itself and multiply failure reports.
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      void reportTaskHeartbeat(baseUrl, headers, runnerId, task.id, outputTail, log)
        .then((leaseOk) => {
          if (!leaseOk) taskAbort.abort();
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();

    const executionStartMs = Date.now();
    let result: TaskExecutionResult;
    try {
      result = await executor.execute(task, {
        signal: taskAbort.signal,
        onOutput: (tail) => {
          outputTail = tail;
        },
        // Held in memory for this task only: the lease is never written to runner.json or a log.
        githubToken: context.githubToken,
        gitIdentity: context.gitIdentity,
        githubFooterEnabled: context.githubFooterEnabled,
        extensions: context.extensions,
      });
    } catch (execErr: unknown) {
      const message = gitErrorText(execErr, [context.githubToken]);
      result = {
        success: false,
        output: '',
        error: `Task execution failed: ${message}`,
        durationMs: Date.now() - executionStartMs,
      };
    } finally {
      clearInterval(heartbeatTimer);
      clearTask();
    }

    await reportTaskStatus(
      baseUrl,
      headers,
      task.id,
      {
        status: result.noChanges ? 'no_changes' : result.success ? 'completed' : 'failed',
        runnerId,
        // `branchName` may be null: the coordinator clears the column for a discarded branch.
        branchName: result.branchName,
        prUrl: result.prUrl,
        issueUrls: result.issueUrls,
        title: result.resolvedTitle,
        output: result.output,
        error: result.error,
        durationMs: result.durationMs,
        numTurns: result.numTurns,
        totalTokens: result.totalTokens,
        thinkingTokens: result.thinkingTokens,
      },
      log,
      { attempts: STATUS_REPORT_ATTEMPTS, isAborted: isRunAborted }
    );

    return task;
  }
}
