import type { Logger } from '../logs/logger.js';
import type { ExecFileAsyncFn } from '../sentry/discovery.js';
import type { SwarmTask } from '../coordinator/queue.js';
import type { PrPolicy } from '../shared/contracts.js';
import { resolveTaskTitle } from '../shared/titles.js';
import { resolveGithubRepoSlug } from '../shared/github.js';
import { scrubCredentialEnv } from '../shared/childEnv.js';
import { hasAgylityFooter } from './prompt.js';
import { discardBranch, discardWorkingTree, prPolicySuppressionDetail } from './publish.js';
import { gitErrorText, redactGitSecrets } from './git.js';
import { strayWorkingTreePaths } from './workspace.js';
import type { TaskExecutionTelemetry } from './cascade.js';
import type { TaskExecutionResult } from './executor.js';

interface DeliverableDeps {
  execFile: ExecFileAsyncFn;
  log: Logger;
}

const ISSUE_DELIVERABLE_LIMIT = 50;
const ISSUE_DELIVERABLE_MAX_URLS = 10;

export const failureResult = (
  branchName: string | null,
  startMs: number,
  error: string,
  extras?: { output?: string; telemetry?: TaskExecutionTelemetry; resolvedTitle?: string }
): TaskExecutionResult => ({
  success: false,
  branchName,
  output: extras?.output ?? '',
  error,
  durationMs: Date.now() - startMs,
  ...(extras?.resolvedTitle !== undefined ? { resolvedTitle: extras.resolvedTitle } : {}),
  ...(extras?.telemetry ? telemetryFields(extras.telemetry) : {}),
});

export const telemetryFields = (
  telemetry: TaskExecutionTelemetry
): Pick<TaskExecutionResult, 'numTurns' | 'totalTokens' | 'thinkingTokens'> => ({
  numTurns: telemetry.numTurns,
  totalTokens: telemetry.totalTokens,
  thinkingTokens: telemetry.thinkingTokens,
});

/** The terminal result for a run with nothing to ship; a null branch clears the stored column. */
export const noChangesResult = (
  output: string,
  startMs: number,
  telemetry: TaskExecutionTelemetry
): TaskExecutionResult => ({
  success: true,
  noChanges: true,
  branchName: null,
  output,
  durationMs: Date.now() - startMs,
  ...telemetryFields(telemetry),
});

/**
 * Finds the GitHub issues this run filed, which are the deliverable of a zero-diff run.
 *
 * The listing is ground truth from the GitHub API: issues created at or after the run started that
 * carry the Agylity footer. A URL the agent merely mentions in prose is not evidence it created
 * anything, so prose is never scraped.
 */
const collectIssueDeliverables = async (
  task: SwarmTask,
  sinceMs: number,
  githubToken: string | undefined,
  deps: DeliverableDeps
): Promise<Array<{ url: string; title: string }>> => {
  const slug = await resolveGithubRepoSlug(
    { cloneUrl: task.cloneUrl, name: task.repositoryName, path: task.repositoryPath },
    deps.execFile
  );
  if (!slug) {
    deps.log.warn(
      'Cannot resolve a GitHub owner/repo slug for %s; no issue deliverable can be reported',
      task.id
    );
    return [];
  }

  let stdout = '';
  try {
    const listing = await deps.execFile(
      'gh',
      [
        'issue',
        'list',
        '--repo',
        slug,
        '--state',
        'all',
        '--limit',
        String(ISSUE_DELIVERABLE_LIMIT),
        '--json',
        'number,title,url,body,createdAt',
      ],
      {
        cwd: task.repositoryPath,
        timeout: 20000,
        env: { ...scrubCredentialEnv(process.env), GITHUB_TOKEN: githubToken ?? '' },
      }
    );
    stdout = listing.stdout;
  } catch (listErr: unknown) {
    deps.log.warn(
      'Could not query GitHub issues for %s: %s',
      slug,
      gitErrorText(listErr, [githubToken])
    );
    return [];
  }

  let parsed: unknown = [];
  try {
    parsed = stdout.trim() ? JSON.parse(stdout) : [];
  } catch (parseErr: unknown) {
    deps.log.warn(
      'Could not parse the GitHub issue listing for %s: %s',
      slug,
      parseErr instanceof Error ? parseErr.message : String(parseErr)
    );
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const created: Array<{ url: string; title: string; createdAt: number }> = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as { url?: unknown; title?: unknown; body?: unknown; createdAt?: unknown };
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    const body = typeof entry.body === 'string' ? entry.body : '';
    const createdAt = typeof entry.createdAt === 'string' ? Date.parse(entry.createdAt) : NaN;
    if (!url || !Number.isFinite(createdAt) || createdAt < sinceMs) continue;
    if (!hasAgylityFooter(body)) continue;
    if (created.some((existing) => existing.url === url)) continue;
    created.push({ url, title, createdAt });
  }

  created.sort((left, right) => left.createdAt - right.createdAt);

  return created
    .slice(0, ISSUE_DELIVERABLE_MAX_URLS)
    .map((entry) => ({ url: entry.url, title: entry.title }));
};

/** Settles a run on the issues it filed, which is the only deliverable a zero-diff run can carry. */
export const settleIssueDeliverable = async (
  task: SwarmTask,
  context: {
    sinceMs: number;
    githubToken: string | undefined;
    settleTitle: boolean;
    output: string;
    startMs: number;
    telemetry: TaskExecutionTelemetry;
    note?: string | undefined;
  },
  deps: DeliverableDeps
): Promise<TaskExecutionResult | null> => {
  const issues = await collectIssueDeliverables(task, context.sinceMs, context.githubToken, deps);
  if (issues.length === 0) return null;

  const issueUrls = issues.map((issue) => issue.url);
  const issueTitle =
    issues.length === 1
      ? (issues[0]?.title ?? '')
      : `${issues[0]?.title ?? ''} (+${issues.length - 1})`;
  deps.log.info(
    'Task %s produced no commits but filed %d GitHub issue(s); reporting them as the deliverable',
    task.id,
    issueUrls.length
  );
  return {
    success: true,
    branchName: null,
    issueUrls,
    resolvedTitle: context.settleTitle
      ? resolveTaskTitle(redactGitSecrets(issueTitle, [context.githubToken]), task.prompt)
      : undefined,
    output: [
      context.output,
      '',
      ...(context.note ? [context.note] : []),
      `[Deliverable] Filed GitHub issues: ${issueUrls.join(' ')}`,
    ]
      .join('\n')
      .trim(),
    durationMs: Date.now() - context.startMs,
    ...telemetryFields(context.telemetry),
  };
};

/**
 * Settles a run the PR policy forbids publishing: no commit is taken, the branch is discarded, and
 * an `issues_only` run still reports the issues it filed even when the agent left edits behind.
 */
export const settleUnpublishedRun = async (
  task: SwarmTask,
  context: {
    branchName: string;
    baseBranch: string;
    output: string;
    prPolicy: PrPolicy;
    telemetry: TaskExecutionTelemetry;
    startMs: number;
    githubToken: string | undefined;
    settleTitle: boolean;
  },
  deps: DeliverableDeps
): Promise<TaskExecutionResult> => {
  const cwd = task.repositoryPath;
  const stray = await strayWorkingTreePaths(cwd, deps);
  if (stray.length > 0) {
    deps.log.warn(
      'Agent left %d uncommitted path(s) on %s under the "%s" PR policy; discarding them instead of committing',
      stray.length,
      context.branchName,
      context.prPolicy
    );
    const cleanup = await discardWorkingTree(cwd, deps);
    if (!cleanup.ok) {
      return failureResult(context.branchName, context.startMs, cleanup.error, {
        output: context.output,
        telemetry: context.telemetry,
      });
    }
  }
  deps.log.info(
    'Autonomous PR policy is "%s": discarding branch %s for task %s without committing',
    context.prPolicy,
    context.branchName,
    task.id
  );
  const discard = await discardBranch(cwd, context.baseBranch, context.branchName, deps);
  if (!discard.ok) {
    return failureResult(context.branchName, context.startMs, discard.error, {
      output: context.output,
      telemetry: context.telemetry,
    });
  }

  if (context.prPolicy === 'issues_only') {
    const deliverable = await settleIssueDeliverable(
      task,
      {
        sinceMs: context.startMs,
        githubToken: context.githubToken,
        settleTitle: context.settleTitle,
        output: context.output,
        startMs: context.startMs,
        telemetry: context.telemetry,
        note:
          stray.length > 0
            ? `[Policy Guard] Discarded ${stray.length} uncommitted path(s) the agent left behind.`
            : undefined,
      },
      deps
    );
    if (deliverable) return deliverable;
  }

  return noChangesResult(
    `${context.output}\n\n${prPolicySuppressionDetail(context.prPolicy)}`,
    context.startMs,
    context.telemetry
  );
};
