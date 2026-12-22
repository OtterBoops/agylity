import { modelSupportsEffort } from '../shared/models.js';
import type { CascadeHop, TaskTier } from '../shared/contracts.js';
import type { PrPolicy } from '../shared/contracts.js';
import type { Logger } from '../logs/logger.js';
import type { ExecFileAsyncFn } from '../sentry/discovery.js';
import { buildGitAuthArgs, redactGitSecrets } from './git.js';
import { hardenGitArgs } from './commit.js';
import { scrubCredentialEnv } from '../shared/childEnv.js';
import { isDocumentationFile } from './policy.js';
import { AGYLITY_FOOTER_TAIL_RE, agylityFooter, buildPullRequestBody } from './prompt.js';

export interface PublishDeps {
  execFile: ExecFileAsyncFn;
  log: Logger;
}

const gitErrorText = (err: unknown): string => {
  const detail = err as { stderr?: string; message?: string } | undefined;
  return detail?.stderr?.trim() || detail?.message || String(err);
};

/** The PR policy gate's verdict: publish it, settle it quietly, or fail it with a reason. */
export type PrPolicyOutcome =
  | { kind: 'allow' }
  | { kind: 'suppress'; detail: string }
  | { kind: 'reject'; error: string; discarded: boolean };

export interface PullRequestResult {
  url?: string;
  error?: string;
}

/** Outcome of discarding a task branch: either removed or left behind with an explanation. */
export type DiscardBranchResult = { ok: true } | { ok: false; error: string };

export const discardBranch = async (
  cwd: string,
  baseBranch: string,
  branchName: string,
  deps: PublishDeps
): Promise<DiscardBranchResult> => {
  let checkoutError: string | undefined;
  try {
    await deps.execFile('git', hardenGitArgs(['checkout', baseBranch]), {
      cwd,
      timeout: 15000,
    });
  } catch (err: any) {
    checkoutError = redactGitSecrets(gitErrorText(err));
    deps.log.warn(
      'git checkout %s failed while discarding branch %s in %s: %s',
      baseBranch,
      branchName,
      cwd,
      checkoutError
    );
  }
  let deleteError: string | undefined;
  try {
    await deps.execFile('git', hardenGitArgs(['branch', '-D', branchName]), {
      cwd,
      timeout: 15000,
    });
  } catch (err: any) {
    deleteError = redactGitSecrets(gitErrorText(err));
    deps.log.warn(
      'git branch -D failed for branch %s while discarding it in %s: %s',
      branchName,
      cwd,
      deleteError
    );
  }

  if (checkoutError && deleteError) {
    return {
      ok: false,
      error: `Failed to discard branch ${branchName} (git checkout ${baseBranch}: ${checkoutError}; git branch -D: ${deleteError})`,
    };
  }
  if (deleteError) {
    return {
      ok: false,
      error: `Failed to discard branch ${branchName}: ${deleteError}`,
    };
  }
  if (checkoutError) {
    try {
      const { stdout } = await deps.execFile(
        'git',
        hardenGitArgs(['rev-parse', '--abbrev-ref', 'HEAD']),
        {
          cwd,
          timeout: 15000,
        }
      );
      if (stdout.trim() === branchName) {
        return {
          ok: false,
          error: `Failed to discard branch ${branchName}: HEAD is still on ${branchName} (${checkoutError})`,
        };
      }
    } catch {
      return {
        ok: false,
        error: `Failed to discard branch ${branchName}: ${checkoutError}`,
      };
    }
  }
  return { ok: true };
};

/** Drops what the agent left in the working tree, so a run that may not publish leaves no edits behind. */
export const discardWorkingTree = async (
  cwd: string,
  deps: PublishDeps
): Promise<DiscardBranchResult> => {
  let resetError: string | undefined;
  try {
    await deps.execFile('git', hardenGitArgs(['reset', '--hard']), { cwd, timeout: 15000 });
  } catch (err: any) {
    resetError = redactGitSecrets(gitErrorText(err));
    deps.log.warn(
      'git reset --hard failed while discarding the working tree in %s: %s',
      cwd,
      resetError
    );
  }
  let cleanError: string | undefined;
  try {
    await deps.execFile('git', hardenGitArgs(['clean', '-ffd']), { cwd, timeout: 15000 });
  } catch (err: any) {
    cleanError = redactGitSecrets(gitErrorText(err));
    deps.log.warn(
      'git clean -ffd failed while discarding untracked files in %s: %s',
      cwd,
      cleanError
    );
  }
  if (resetError && cleanError) {
    return {
      ok: false,
      error: `Failed to discard the working tree in ${cwd} (git reset --hard: ${resetError}; git clean -ffd: ${cleanError})`,
    };
  }
  if (resetError) {
    return { ok: false, error: `Failed to discard the working tree in ${cwd}: ${resetError}` };
  }
  if (cleanError) {
    return { ok: false, error: `Failed to discard the working tree in ${cwd}: ${cleanError}` };
  }
  return { ok: true };
};

/** The sentence a suppressed run reports, shared with the executor's policy short-circuit. */
export const prPolicySuppressionDetail = (policy: PrPolicy): string =>
  policy === 'issues_only'
    ? "[Policy Guard] Autonomous PR suppressed: PR policy is 'issues_only' (no code changes or PRs allowed; report findings as GitHub Issues)."
    : "[Policy Guard] Autonomous PR suppressed: PR policy is 'none'.";

export const pushTaskBranch = async (
  input: {
    repositoryPath: string;
    cloneUrl?: string;
    branchName: string;
    githubToken?: string;
  },
  deps: PublishDeps
): Promise<string | null> => {
  try {
    await deps.execFile(
      'git',
      hardenGitArgs([
        ...buildGitAuthArgs(input.cloneUrl, input.githubToken),
        'push',
        '-u',
        'origin',
        input.branchName,
      ]),
      { cwd: input.repositoryPath, timeout: 60000 }
    );
    deps.log.info('Pushed %s to origin', input.branchName);
    return null;
  } catch (gitPushErr: any) {
    const pushErrMsg = redactGitSecrets(gitErrorText(gitPushErr), [input.githubToken]);
    deps.log.error('Git push failed on %s: %s', input.branchName, pushErrMsg);
    return input.githubToken
      ? `Git push to origin/${input.branchName} failed: ${pushErrMsg}`
      : `Git push to origin/${input.branchName} failed: ${pushErrMsg} (the coordinator leased no GitHub token for this task)`;
  }
};

export const openPullRequest = async (
  input: {
    repositoryPath: string;
    branchName: string;
    baseBranch: string;
    hop: CascadeHop;
    githubToken?: string;
    title: string;
    capturedOutput: string;
    tier: TaskTier;
    issueNumber?: number;
    prompt: string;
  },
  deps: PublishDeps
): Promise<PullRequestResult> => {
  try {
    // A failover hop is the model that actually wrote the branch, so the footer names that one.
    const effortNote = modelSupportsEffort(input.hop.model)
      ? ` (${input.hop.effort} reasoning)`
      : '';
    // First, so the footer check still sees the prompt's own tail.
    const closes = input.issueNumber ? `Closes #${input.issueNumber}\n\n` : '';
    const rawBody = `${closes}${buildPullRequestBody(
      { tier: input.tier, prompt: input.prompt },
      input.title,
      input.capturedOutput
    )}`;
    // Avoid stacking a second Agylity footer when the source prompt/output already ends with one.
    const prBody = AGYLITY_FOOTER_TAIL_RE.test(rawBody)
      ? rawBody
      : [rawBody, '', '---', agylityFooter(input.tier, input.hop.model, effortNote)].join('\n');

    // A routine is a recurring autonomous run, so its PR waits for review instead of merging.
    const draft = input.tier === 'routine' ? ['--draft'] : [];

    const { stdout: prOut } = await deps.execFile(
      'gh',
      [
        'pr',
        'create',
        ...draft,
        '--base',
        input.baseBranch,
        '--head',
        input.branchName,
        '--title',
        input.title,
        '--body',
        prBody,
      ],
      {
        cwd: input.repositoryPath,
        timeout: 30000,
        env: { ...scrubCredentialEnv(process.env), GITHUB_TOKEN: input.githubToken ?? '' },
      }
    );
    const match = prOut.match(/https:\/\/github\.com\/[^\s]+/);
    if (!match) {
      deps.log.warn(
        'gh pr create on %s reported no pull request URL: %s',
        input.branchName,
        prOut.trim().slice(0, 200)
      );
      return { error: `gh pr create printed no pull request URL for ${input.branchName}` };
    }
    deps.log.info('Created pull request for %s: %s', input.branchName, match[0]);
    return { url: match[0].trim() };
  } catch (prErr: any) {
    const prErrMsg = redactGitSecrets(gitErrorText(prErr), [input.githubToken]);
    deps.log.warn('Auto PR creation failed for %s: %s', input.branchName, prErrMsg);
    return { error: prErrMsg };
  }
};

/**
 * Applies the PR policy to a finished branch. Every tier is policed — a human dispatch is a request
 * for this work, not permission to bypass the configured policy.
 *
 * `none`/`issues_only` reach the executor's short-circuit before a commit exists, so this gate only
 * ever sees `all` and `docs_only`; it still answers the other two rather than allowing them.
 */
export const applyPrPolicy = async (
  input: {
    repositoryPath: string;
    branchName: string;
    baseBranch: string;
    baseSha?: string;
    prPolicy: PrPolicy;
    githubToken?: string;
    taskId: string;
  },
  deps: PublishDeps
): Promise<PrPolicyOutcome> => {
  const suppress = async (detail: string): Promise<PrPolicyOutcome> => {
    const discard = await discardBranch(
      input.repositoryPath,
      input.baseBranch,
      input.branchName,
      deps
    );
    if (!discard.ok) {
      return { kind: 'reject', error: discard.error, discarded: false };
    }
    return { kind: 'suppress', detail };
  };
  const reject = async (reason: string): Promise<PrPolicyOutcome> => {
    const discard = await discardBranch(
      input.repositoryPath,
      input.baseBranch,
      input.branchName,
      deps
    );
    if (!discard.ok) {
      return { kind: 'reject', error: `${reason}\n${discard.error}`, discarded: false };
    }
    return { kind: 'reject', error: `${reason} The branch was discarded.`, discarded: true };
  };

  if (input.prPolicy === 'none' || input.prPolicy === 'issues_only') {
    deps.log.info(
      'Autonomous PR policy is "%s": suppressing branch push and PR creation for task %s on %s',
      input.prPolicy,
      input.taskId,
      input.branchName
    );
    return suppress(prPolicySuppressionDetail(input.prPolicy));
  }

  if (input.prPolicy !== 'docs_only') return { kind: 'allow' };

  let nonDocFiles: string[] = [];
  const baseRef = input.baseSha ?? input.baseBranch;
  try {
    const { stdout: diffOut } = await deps.execFile(
      'git',
      hardenGitArgs(['diff', '--name-only', '--no-renames', '-z', `${baseRef}..HEAD`]),
      { cwd: input.repositoryPath, timeout: 15000 }
    );
    nonDocFiles = diffOut
      .split(/[\0\r\n]+/)
      .map((file) => file.trim())
      .filter(Boolean)
      .filter((file) => !isDocumentationFile(file));
  } catch (diffErr: any) {
    const diffError = redactGitSecrets(gitErrorText(diffErr), [input.githubToken]);
    deps.log.warn(
      'Failed to inspect commit diff for bot policy check on %s: %s',
      input.branchName,
      diffError
    );
    // An uninspectable diff cannot prove the branch is docs-only, so the gate stays shut.
    return reject(
      `[Policy Guard] Run rejected: PR policy is 'docs_only' and the commit diff could not be inspected (${diffError}).`
    );
  }

  if (nonDocFiles.length === 0) return { kind: 'allow' };

  deps.log.info(
    'Autonomous PR policy "docs_only" blocked PR for task %s on %s (non-doc files modified: %s)',
    input.taskId,
    input.branchName,
    nonDocFiles.join(', ')
  );
  return reject(
    `[Policy Guard] Run rejected: PR policy is 'docs_only', so only documentation changes ship; code changes must be submitted as GitHub Issues.\nNon-doc files modified: ${nonDocFiles.join(', ')}`
  );
};
