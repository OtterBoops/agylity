import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultExecFileAsync, type ExecFileAsyncFn } from '../sentry/discovery.js';
import { logger, type Logger } from '../logs/logger.js';
import type { SwarmTask, TaskStatusPatch } from '../coordinator/queue.js';
import {
  modelSupportsEffort,
  resolveReasoningEffortForModel,
  type CascadeHop,
} from '../coordinator/models.js';
import { type PrPolicy } from '../shared/contracts.js';
import { resolveTaskTitle } from '../shared/titles.js';
import { sanitizeCloneUrlForDisplay } from '../shared/urls.js';
import { stripUntrustedAttribution } from './attribution.js';
import { ensureRepository, type RepositoryDeps } from './repository.js';
import { applyPrPolicy, discardBranch, openPullRequest, pushTaskBranch } from './publish.js';
import { commitWorkingTree, listUntracked, type CommitDeps } from './commit.js';
import { hasTelemetryValues, parseAgyTelemetry } from './cascade.js';
import type { TaskExecutionTelemetry as CascadeTelemetry } from './cascade.js';
export type TaskExecutionTelemetry = CascadeTelemetry;
export { isCapacityExhaustedOutput, parseAgyTelemetry, sumAgyTelemetry } from './cascade.js';
import {
  defaultKillProcessTree,
  spawnFromExecFileFn,
  type ExecDeps,
  type SpawnFn,
} from './exec.js';
export type { SpawnFn } from './exec.js';
import { buildPrompt } from './prompt.js';
import type { MaterializedExtensions } from './extensions.js';
import { gitErrorText, redactGitSecrets } from './git.js';
import { buildContinuationBranchName, normalizePrPolicy } from './policy.js';
import {
  assertOnBranch,
  inspectPartialWork,
  isUsableBranchRef,
  prepareBranch,
  renameBranch,
} from './workspace.js';
import { defaultResolveGithubIdentity, resolveGitIdentityEnv } from './identity.js';
import { runAgentWithCascade } from './agentRun.js';
import {
  failureResult,
  noChangesResult,
  settleIssueDeliverable,
  settleUnpublishedRun,
  telemetryFields,
} from './deliverables.js';

export interface TaskExecutorOptions {
  agyBinPath?: string;
  timeoutMs?: number;
  execFileFn?: ExecFileAsyncFn;
  spawnFn?: SpawnFn;
  killProcessTreeFn?: (pid: number) => Promise<void>;
  /** Test seam: stubs repository presence and bypasses work-tree root verification when supplied. */
  dirExistsFn?: (dirPath: string) => boolean;
  logger?: Logger;
  prPolicy?: PrPolicy;
  onStatusUpdate?: (patch: TaskStatusPatch & { message?: string }) => Promise<void> | void;
  /** Upstream capacity exhaustion fails over along this chain, which must carry the whole viable chain. */
  cascade?: CascadeHop[];
  mirrorCacheDir?: string;
  useMirrorCache?: boolean;
  resolveGithubIdentityFn?: (token: string) => Promise<{ name: string; email: string } | undefined>;
}

export interface TaskExecuteOptions {
  signal?: AbortSignal;
  onOutput?: (tail: string) => void;
  /** Leased from the coordinator for this task only; never read from the runner's own environment. */
  githubToken?: string;
  /** The coordinator's configured commit identity, when it has one: dashboard override, then its env. */
  gitIdentity?: { name?: string; email?: string };
  /** Whether to append the visible Agylity footer on GitHub PRs, issues, and comments (default true). */
  githubFooterEnabled?: boolean;
  /** Materialized coordinator-managed skills/rules directory and metadata for this run. */
  extensions?: MaterializedExtensions;
}

export interface TaskExecutionResult {
  success: boolean;
  noChanges?: boolean;
  /** `null` reports that a branch was discarded, which clears the column rather than leaving it. */
  branchName?: string | null;
  prUrl?: string;
  /** GitHub issues filed by the run, which are the deliverable when the branch stayed empty. */
  issueUrls?: string[];
  /** The title the deliverable earned, which the coordinator settles onto the row. */
  resolvedTitle?: string;
  output: string;
  error?: string;
  durationMs: number;
  numTurns?: number;
  totalTokens?: number;
  thinkingTokens?: number;
}

// GitHub allows 256; a PR title carries the issue subject, which the 72-char task-title budget truncates.
const PR_TITLE_MAX_LENGTH = 200;

export class TaskExecutor {
  private readonly agyBinPath: string;
  private readonly timeoutMs: number;
  private readonly execFileFn: ExecFileAsyncFn;
  private readonly spawnFn: SpawnFn;
  private readonly killProcessTreeFn: (pid: number) => Promise<void>;
  private readonly dirExistsFn: (dirPath: string) => boolean;
  private readonly skipWorkTreeCheck: boolean;
  private readonly log: Logger;
  private readonly prPolicy: PrPolicy;
  private readonly cascade?: CascadeHop[];
  private readonly mirrorCacheDir: string;
  private readonly useMirrorCache: boolean;
  private readonly resolveGithubIdentityFn: (
    token: string
  ) => Promise<{ name: string; email: string } | undefined>;
  private readonly githubIdentityCache = new Map<string, { name: string; email: string }>();
  private readonly onStatusUpdate?: (
    patch: TaskStatusPatch & { message?: string }
  ) => Promise<void> | void;

  constructor(options: TaskExecutorOptions = {}) {
    this.agyBinPath = options.agyBinPath || 'agy';
    this.timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    this.execFileFn = options.execFileFn ?? defaultExecFileAsync;
    this.spawnFn =
      options.spawnFn ?? (options.execFileFn ? spawnFromExecFileFn(options.execFileFn) : nodeSpawn);
    this.killProcessTreeFn = options.killProcessTreeFn ?? defaultKillProcessTree;
    this.dirExistsFn = options.dirExistsFn ?? existsSync;
    this.skipWorkTreeCheck = options.dirExistsFn !== undefined;
    this.log = options.logger ?? logger.child('runner');
    // Resolved config reaches the executor through options; reading the raw env here would ignore a
    // dashboard override and let an unvalidated value through.
    this.prPolicy = normalizePrPolicy(options.prPolicy) ?? 'all';
    this.cascade = options.cascade;
    this.mirrorCacheDir = options.mirrorCacheDir ?? path.join(os.tmpdir(), 'agylity-repo-mirrors');
    this.useMirrorCache = options.useMirrorCache !== false;
    this.resolveGithubIdentityFn = options.resolveGithubIdentityFn ?? defaultResolveGithubIdentity;
    this.onStatusUpdate = options.onStatusUpdate;
  }

  private execDeps(): ExecDeps {
    return { spawn: this.spawnFn, log: this.log, killProcessTree: this.killProcessTreeFn };
  }

  private repositoryDeps(): RepositoryDeps {
    return {
      execFile: this.execFileFn,
      log: this.log,
      dirExists: this.dirExistsFn,
      skipWorkTreeCheck: this.skipWorkTreeCheck,
      mirrorCacheDir: this.mirrorCacheDir,
      useMirrorCache: this.useMirrorCache,
    };
  }

  private gitDeps(): CommitDeps {
    return { execFile: this.execFileFn, log: this.log };
  }

  public async execute(
    task: SwarmTask,
    options: TaskExecuteOptions = {}
  ): Promise<TaskExecutionResult> {
    const startMs = Date.now();
    // Scoped to this call so nothing can leak the lease into a later task on the same executor.
    const githubToken = options.githubToken?.trim() || undefined;
    const continueBranch = task.continueBranch?.trim() || undefined;
    const branchName =
      continueBranch ||
      task.branchName ||
      buildContinuationBranchName(task.id, resolveTaskTitle(task.title, task.prompt));

    // A stored branch name can arrive from a runner report, so it has to be a usable ref before any
    // clone, checkout or push spends a run on it.
    if (options.signal?.aborted) {
      return failureResult(branchName, startMs, 'Task aborted before start');
    }
    const unusableBranch = !isUsableBranchRef(branchName);
    if (branchName === 'main' || branchName === 'master' || unusableBranch) {
      return failureResult(
        branchName,
        startMs,
        unusableBranch
          ? `Branch isolation invariant violation: '${branchName}' is not a usable git branch name`
          : 'Branch isolation invariant violation: refusing to execute directly on main/master'
      );
    }

    // A human-typed title on a human tier outranks the deliverable; a routine's own name is kept on
    // `origin_title`, so its runs always settle from what they produced.
    const hasExplicitTitleOverride =
      task.tier !== 'routine' &&
      Boolean(task.title?.trim()) &&
      task.title.trim() !== resolveTaskTitle(undefined, task.prompt);
    let resolvedTitle: string | undefined;

    const { error: repositoryError } = await ensureRepository(
      {
        repositoryPath: task.repositoryPath,
        cloneUrl: task.cloneUrl,
        githubToken,
        onCloning: async (cloneUrl) => {
          await this.onStatusUpdate?.({
            status: 'executing',
            branchName,
            message: `Cloning repository from ${sanitizeCloneUrlForDisplay(cloneUrl)} into ${task.repositoryPath}`,
          });
        },
      },
      this.repositoryDeps()
    );
    if (repositoryError) return failureResult(branchName, startMs, repositoryError);

    const cwd = task.repositoryPath;
    const baseBranch = (task.defaultBranch || 'main').trim() || 'main';
    let capturedOutput = '';
    let capturedTelemetryRaw = '';
    let telemetry: TaskExecutionTelemetry = {};

    try {
      await this.onStatusUpdate?.({
        status: 'executing',
        branchName,
        message: continueBranch
          ? `Checking out existing branch ${branchName} and launching agy (${task.model})`
          : `Checking out isolated branch ${branchName} (from ${baseBranch}) and launching agy (${task.model})`,
      });

      const baseSha = await prepareBranch(
        task,
        branchName,
        baseBranch,
        githubToken,
        this.gitDeps()
      );

      const primaryHop: CascadeHop = {
        model: task.model,
        effort: resolveReasoningEffortForModel(task.model, task.effort),
      };
      const effectivePrPolicy: PrPolicy = normalizePrPolicy(task.prPolicy) ?? this.prPolicy;
      const githubFooterEnabled = options.githubFooterEnabled ?? true;
      const { prompt, policySuffix, attributionSuffix, extensionsSuffix } = buildPrompt(
        task,
        effectivePrPolicy,
        modelSupportsEffort(task.model) ? primaryHop.effort : undefined,
        githubFooterEnabled,
        options.extensions
      );

      const { env: gitIdentityEnv, owned: ownedIdentity } = await resolveGitIdentityEnv({
        githubToken,
        fallbackName: task.requestedBy,
        leaseIdentity: options.gitIdentity,
        hostIdentity: {
          name: process.env.GIT_AUTHOR_NAME?.trim(),
          email: process.env.GIT_AUTHOR_EMAIL?.trim(),
        },
        resolveGithubIdentity: this.resolveGithubIdentityFn,
        cache: this.githubIdentityCache,
      });

      const agent = await runAgentWithCascade(
        task,
        {
          cwd,
          branchName,
          baseRef: baseSha,
          prompt,
          policySuffix,
          attributionSuffix,
          extensionsSuffix,
          extensionsDir: options.extensions?.dir,
          primaryHop,
          signal: options.signal,
          onOutput: options.onOutput,
          githubToken,
          gitIdentityEnv,
        },
        {
          agyBinPath: this.agyBinPath,
          timeoutMs: this.timeoutMs,
          log: this.log,
          cascade: this.cascade,
          execDeps: this.execDeps(),
          inspectPartialWork: (workCwd, baseRef) =>
            inspectPartialWork(workCwd, baseRef, this.gitDeps()),
        }
      );
      capturedOutput = redactGitSecrets(agent.output, [githubToken]);
      capturedTelemetryRaw = agent.lastStdout;
      telemetry = agent.telemetry;
      if (agent.failure) {
        throw agent.failure instanceof Error ? agent.failure : new Error(String(agent.failure));
      }

      // These policies never publish code, so committing first would leave a branch to discard and could
      // bury the issues an issues_only run filed behind a stray edit.
      if (effectivePrPolicy === 'issues_only' || effectivePrPolicy === 'none') {
        return await settleUnpublishedRun(
          task,
          {
            branchName,
            baseBranch,
            output: capturedOutput,
            prPolicy: effectivePrPolicy,
            telemetry,
            startMs,
            githubToken,
            settleTitle: !hasExplicitTitleOverride,
          },
          this.gitDeps()
        );
      }

      await assertOnBranch(cwd, branchName, this.gitDeps());
      // Read the agent's own untracked files before committing, so a discarded download cannot slip in.
      const agentUntracked = await listUntracked(cwd, this.gitDeps());

      const commit = await commitWorkingTree(
        {
          repositoryPath: task.repositoryPath,
          title: task.title,
          prompt: task.prompt,
          branchName,
          baseBranch: baseSha,
          gitIdentityEnv,
          untrackedPaths: agentUntracked,
        },
        this.gitDeps()
      );
      if (commit.commitError) {
        return {
          success: false,
          branchName,
          output: capturedOutput,
          error: redactGitSecrets(
            `Failed to commit the working tree on ${branchName}: ${commit.commitError}`,
            [githubToken]
          ),
          durationMs: Date.now() - startMs,
          ...telemetryFields(telemetry),
        };
      }
      if (!commit.commitsProduced) {
        const discard = await discardBranch(cwd, baseBranch, branchName, this.gitDeps());
        if (!discard.ok) {
          return {
            success: false,
            branchName,
            output: capturedOutput,
            error: discard.error,
            durationMs: Date.now() - startMs,
            ...telemetryFields(telemetry),
          };
        }
        const deliverable = await settleIssueDeliverable(
          task,
          {
            sinceMs: startMs,
            githubToken,
            settleTitle: !hasExplicitTitleOverride,
            output: capturedOutput,
            startMs,
            telemetry,
          },
          this.gitDeps()
        );
        if (deliverable) return deliverable;
        this.log.info(
          'Zero diff produced for task %s; cleaned up local branch %s',
          task.id,
          branchName
        );
        return noChangesResult(capturedOutput, startMs, telemetry);
      }

      const gate = await applyPrPolicy(
        {
          repositoryPath: task.repositoryPath,
          branchName,
          baseBranch,
          baseSha,
          prPolicy: effectivePrPolicy,
          githubToken,
          taskId: task.id,
        },
        this.gitDeps()
      );
      if (gate.kind === 'suppress') {
        return noChangesResult(`${capturedOutput}\n\n${gate.detail}`, startMs, telemetry);
      }
      if (gate.kind === 'reject') {
        return {
          success: false,
          branchName: gate.discarded ? null : branchName,
          output: capturedOutput,
          error: gate.error,
          durationMs: Date.now() - startMs,
          ...telemetryFields(telemetry),
        };
      }

      // The work that actually shipped names the task; only a human-typed title outranks it.
      const deliverableTitle = commit.deliverableTitle
        ? redactGitSecrets(commit.deliverableTitle, [githubToken])
        : undefined;
      if (!hasExplicitTitleOverride && deliverableTitle) {
        resolvedTitle = resolveTaskTitle(deliverableTitle, task.prompt);
      }

      let finalBranchName = branchName;
      if (!continueBranch && !hasExplicitTitleOverride && resolvedTitle) {
        const nextBranchName = buildContinuationBranchName(task.id, resolvedTitle);
        if (nextBranchName !== branchName) {
          finalBranchName = await renameBranch(cwd, branchName, nextBranchName, this.gitDeps());
        }
      }

      let prUrl: string | undefined;
      if (task.pushBranch) {
        await assertOnBranch(cwd, finalBranchName, this.gitDeps());
        // Nothing unowned reaches the remote: the guard runs before the leased token can push.
        await stripUntrustedAttribution(cwd, baseSha, ownedIdentity, this.gitDeps());
        const pushError = await pushTaskBranch(
          {
            repositoryPath: task.repositoryPath,
            cloneUrl: task.cloneUrl,
            branchName: finalBranchName,
            githubToken,
          },
          this.gitDeps()
        );
        if (pushError) {
          return {
            success: false,
            branchName: finalBranchName,
            resolvedTitle,
            output: capturedOutput,
            error: pushError,
            durationMs: Date.now() - startMs,
            ...telemetryFields(telemetry),
          };
        }

        if (task.existingPrUrl) {
          prUrl = task.existingPrUrl;
          this.log.info(
            'Skipping PR creation for %s; reusing existing PR %s',
            finalBranchName,
            prUrl
          );
        } else if (task.autoCreatePr) {
          // GitHub PR titles accept up to 256 chars, so keep full commit subjects (e.g. with issue
          // references at the tail) instead of clipping them to the 72-char dashboard row budget.
          const prTitleSource = hasExplicitTitleOverride
            ? task.title
            : (deliverableTitle ?? resolvedTitle ?? task.title);
          const prTitle = resolveTaskTitle(prTitleSource, task.prompt, PR_TITLE_MAX_LENGTH);
          const pr = await openPullRequest(
            {
              repositoryPath: task.repositoryPath,
              branchName: finalBranchName,
              baseBranch,
              hop: agent.executedHop,
              githubToken,
              title: prTitle,
              capturedOutput,
              tier: task.tier || 'immediate',
              issueNumber: task.originIssueNumber,
              prompt: task.prompt,
              githubFooterEnabled,
            },
            this.gitDeps()
          );
          if (pr.error) {
            return {
              success: false,
              branchName: finalBranchName,
              resolvedTitle,
              output: capturedOutput,
              error: `Pushed ${finalBranchName} but could not open a pull request: ${pr.error}`,
              durationMs: Date.now() - startMs,
              ...telemetryFields(telemetry),
            };
          }
          prUrl = pr.url;
        }
      }

      return {
        success: true,
        branchName: finalBranchName,
        prUrl,
        resolvedTitle,
        output: capturedOutput,
        durationMs: Date.now() - startMs,
        ...telemetryFields(telemetry),
      };
    } catch (err: any) {
      const durationMs = Date.now() - startMs;
      // Git stderr can carry a remote URL with an embedded credential, so it is redacted before any sink.
      const errMessage = gitErrorText(err, [githubToken]);
      this.log.error('Task %s execution failed: %s', task.id, errMessage);
      if (err?.stdout || err?.stderr) {
        const extra = redactGitSecrets(
          [err.stdout?.trim(), err.stderr?.trim()].filter(Boolean).join('\n'),
          [githubToken]
        );
        if (extra && !capturedOutput.includes(extra)) {
          capturedOutput = capturedOutput ? `${capturedOutput}\n\n${extra}` : extra;
        }
      }
      const failureTelemetry = hasTelemetryValues(telemetry)
        ? telemetry
        : parseAgyTelemetry(capturedTelemetryRaw || err?.stdout);
      const failureOutput = redactGitSecrets(capturedOutput || String(err?.stdout ?? '').trim(), [
        githubToken,
      ]);
      return {
        success: false,
        branchName,
        output: failureOutput,
        error: errMessage,
        durationMs,
        ...telemetryFields(failureTelemetry),
      };
    }
  }
}
