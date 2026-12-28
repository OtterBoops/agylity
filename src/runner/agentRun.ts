import type { Logger } from '../logs/logger.js';
import type { SwarmTask } from '../coordinator/queue.js';
import {
  modelSupportsEffort,
  normalizeCascade,
  resolveReasoningEffortForModel,
  type CascadeHop,
} from '../coordinator/models.js';
import { AgyStreamFormatter } from './agyStream.js';
import {
  AGY_USAGE_ERROR_MAX_BYTES,
  FLAG_REJECTION_RE,
  buildCapacityContinuationPrompt,
  capacityFailureSurface,
  isCapacityExhaustedOutput,
  parseAgyTelemetry,
  scanAgyStdout,
  sumAgyTelemetry,
  type TaskExecutionTelemetry,
} from './cascade.js';
import { combineOutput, runStreamedCommand, type ExecDeps } from './exec.js';
import { redactGitSecrets } from './git.js';

/** A failed attempt carries the agent's own last words, which the caller surfaces. */
interface AttemptError extends Error {
  agyText?: string;
}

interface AgentRunDeps {
  agyBinPath: string;
  timeoutMs: number;
  log: Logger;
  cascade?: CascadeHop[] | undefined;
  execDeps: ExecDeps;
  inspectPartialWork: (
    cwd: string,
    baseRef: string
  ) => Promise<{ dirty: boolean; statusShort: string; diffStat: string }>;
}

// Stream-json is the only way the pane sees progress mid-run; a binary that rejects the flag
// still gets its attempt, in text mode.
const runAgy = async (
  args: readonly string[],
  options: {
    cwd: string;
    timeoutMs: number;
    signal?: AbortSignal | undefined;
    onOutput?: ((tail: string) => void) | undefined;
    redactTokens?: readonly (string | undefined)[] | undefined;
    env?: NodeJS.ProcessEnv;
  },
  deps: AgentRunDeps
): Promise<{ stdout: string; stderr: string; text: string }> => {
  const formatter = new AgyStreamFormatter();
  try {
    const streamed = await runStreamedCommand(
      deps.agyBinPath,
      [...args, '--output-format', 'stream-json'],
      { ...options, streamFormatter: formatter },
      deps.execDeps
    );
    return { ...streamed, text: formatter.text };
  } catch (err: any) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr : '';
    const stdout = typeof err?.stdout === 'string' ? err.stdout : '';
    const rejectedFlag =
      !options.signal?.aborted &&
      !scanAgyStdout(stdout).sawStreamEvent &&
      stderr.length <= AGY_USAGE_ERROR_MAX_BYTES &&
      FLAG_REJECTION_RE.test(stderr);
    if (!rejectedFlag) {
      if (err && typeof err === 'object') (err as AttemptError).agyText = formatter.text;
      throw err;
    }
    deps.log.warn('agy rejected --output-format stream-json; retrying this attempt in text mode');
    const streamed = await runStreamedCommand(deps.agyBinPath, args, options, deps.execDeps);
    return { ...streamed, text: '' };
  }
};

const pickNextCandidateHop = (
  task: SwarmTask,
  failedModel: string,
  attempted: Set<string>,
  cascade: CascadeHop[] | undefined
): CascadeHop | undefined => {
  const chain = normalizeCascade(
    task.cascade?.length ? task.cascade : (cascade ?? []),
    failedModel
  );
  const failedIndex = chain.findIndex((hop) => hop.model === failedModel);
  const ordered =
    failedIndex === -1 ? chain : [...chain.slice(failedIndex + 1), ...chain.slice(0, failedIndex)];
  return ordered.find((hop) => hop.model !== failedModel && !attempted.has(hop.model));
};

/**
 * Runs the agent, failing over along the cascade while upstream reports capacity exhaustion.
 *
 * Only capacity exhaustion fails over: every other error ends the run on the attempt that
 * produced it, because a second model would burn quota on the same broken task.
 */
export const runAgentWithCascade = async (
  task: SwarmTask,
  context: {
    cwd: string;
    branchName: string;
    baseRef: string;
    prompt: string;
    policySuffix: string;
    attributionSuffix: string;
    extensionsSuffix?: string | undefined;
    extensionsDir?: string | undefined;
    primaryHop: CascadeHop;
    signal?: AbortSignal | undefined;
    onOutput?: ((tail: string) => void) | undefined;
    githubToken?: string | undefined;
    gitIdentityEnv: Record<string, string>;
  },
  deps: AgentRunDeps
): Promise<{
  output: string;
  lastStdout: string;
  telemetry: TaskExecutionTelemetry;
  failure: unknown;
  /** The hop whose attempt produced `output`, which a failover can move off the primary. */
  executedHop: CascadeHop;
}> => {
  const { cwd, branchName, baseRef, prompt, policySuffix, attributionSuffix } = context;
  const attemptTelemetry: TaskExecutionTelemetry[] = [];
  const attemptedModels = new Set<string>([context.primaryHop.model]);
  let attemptHop = context.primaryHop;
  let attemptPrompt = prompt;
  // The hop that actually ran, with the effort its model reports rather than the configured one.
  let executedHop: CascadeHop = context.primaryHop;
  let output = '';
  let lastStdout = '';
  let failure: unknown = null;

  for (;;) {
    const attemptModel = attemptHop.model;
    const attemptEffort = resolveReasoningEffortForModel(attemptHop.model, attemptHop.effort);
    executedHop = { model: attemptModel, effort: attemptEffort };
    // A model with no effort variants rejects `--effort`, so the flag is absent, not defaulted.
    const supportsEffort = modelSupportsEffort(attemptModel);
    // Unprivileged containers reject agy's nested Linux namespace sandbox with EPERM on fork/exec.
    const agyArgs: string[] = [
      '-p',
      attemptPrompt,
      '--dangerously-skip-permissions',
      '--settings',
      '{"enableTerminalSandbox":false}',
      '--model',
      attemptModel,
      ...(supportsEffort ? ['--effort', attemptEffort] : []),
    ];

    deps.log.info(
      'Executing agy task %s in %s on branch %s (model=%s, effort=%s)',
      task.id,
      cwd,
      branchName,
      attemptModel,
      supportsEffort ? attemptEffort : 'none'
    );

    try {
      const streamed = await runAgy(
        agyArgs,
        {
          cwd,
          timeoutMs: deps.timeoutMs,
          signal: context.signal,
          onOutput: context.onOutput,
          redactTokens: [context.githubToken],
          // The lease is the only credential the child sees; the empty fallback keeps a stale
          // GITHUB_TOKEN inherited from the runner environment out of the agent's reach.
          // Provide a deterministic git identity so `agy` never hits "Author identity unknown"
          // inside a container and improvises a third-party `@users.noreply.github.com` email.
          env: {
            ...context.gitIdentityEnv,
            ...(context.extensionsDir ? { AGYLITY_EXTENSIONS_DIR: context.extensionsDir } : {}),
            GITHUB_TOKEN: context.githubToken ?? '',
          },
        },
        deps
      );
      lastStdout = streamed.stdout;
      output = combineOutput(streamed.text || streamed.stdout, streamed.stderr);
      attemptTelemetry.push(parseAgyTelemetry(lastStdout));
      failure = null;
      break;
    } catch (agyErr: any) {
      lastStdout = agyErr?.stdout || '';
      const attemptOutput = redactGitSecrets(
        combineOutput(agyErr?.agyText || agyErr?.stdout, agyErr?.stderr),
        [context.githubToken]
      );
      output = attemptOutput;
      attemptTelemetry.push(parseAgyTelemetry(lastStdout));
      failure = agyErr;

      const failureText = capacityFailureSurface(agyErr);
      if (context.signal?.aborted || !isCapacityExhaustedOutput(failureText)) break;

      const nextHop = pickNextCandidateHop(task, attemptHop.model, attemptedModels, deps.cascade);
      if (!nextHop) {
        deps.log.warn(
          'Model %s exhausted capacity and no untried hop remains for task %s',
          attemptHop.model,
          task.id
        );
        break;
      }

      attemptedModels.add(nextHop.model);
      const partial = await deps.inspectPartialWork(cwd, baseRef);
      deps.log.warn(
        'Model %s (effort=%s) hit capacity exhaustion; falling back to %s (effort=%s, %s) for task %s',
        attemptHop.model,
        attemptEffort,
        nextHop.model,
        nextHop.effort,
        partial.dirty ? 'continuation handoff' : 'clean retry',
        task.id
      );

      // The policy, attribution, and extensions suffixes are part of the brief, so a handoff prompt keeps them.
      attemptPrompt = partial.dirty
        ? `${buildCapacityContinuationPrompt({
            failedModel: attemptHop.model,
            statusShort: partial.statusShort,
            diffStat: partial.diffStat,
            tail: attemptOutput,
            originalPrompt: task.prompt,
          })}${policySuffix}${attributionSuffix}${context.extensionsSuffix ?? ''}`
        : prompt;
      attemptHop = nextHop;
    }
  }

  return {
    output,
    lastStdout,
    telemetry: sumAgyTelemetry(attemptTelemetry),
    failure,
    executedHop,
  };
};
