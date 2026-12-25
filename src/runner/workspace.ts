import type { SwarmTask } from '../coordinator/queue.js';
import { countCommitsAhead, gitStatusPorcelain, hardenGitArgs, type CommitDeps } from './commit.js';
import { buildGitAuthArgs, gitErrorText } from './git.js';

const BRANCH_REF_FORBIDDEN = /[\s~^:?*\[\\\u0000-\u001f\u007f]/;

// Git's ref rules that matter before one is handed to clone/checkout/push: no leading '-', no control
// characters, no '..', no '@{', and nothing that leaves a dangling path segment.
export const isUsableBranchRef = (value: string): boolean =>
  value.length > 0 &&
  value.length <= 255 &&
  !value.startsWith('-') &&
  !value.startsWith('/') &&
  !value.startsWith('.') &&
  !BRANCH_REF_FORBIDDEN.test(value) &&
  !value.includes('..') &&
  !value.includes('@{') &&
  !value.includes('//') &&
  !value.endsWith('/') &&
  !value.endsWith('.') &&
  !value.endsWith('.lock');

/**
 * Returns the working copy to the base branch and cuts the task branch off it.
 *
 * `/repos/<id>` can be a real working copy, so uncommitted state is stashed, never discarded, and
 * the task branch is still created when the fast-forward fails, since an unreachable remote must
 * not cancel a run that could otherwise succeed.
 */
export const prepareBranch = async (
  task: SwarmTask,
  branchName: string,
  baseBranch: string,
  githubToken: string | undefined,
  deps: CommitDeps
): Promise<string> => {
  const cwd = task.repositoryPath;
  const dirtyOut = await gitStatusPorcelain(cwd, deps);
  if (dirtyOut !== '') {
    const { stdout: stashOut } = await deps.execFile(
      'git',
      hardenGitArgs(['stash', 'push', '--include-untracked', '-m', `agylity ${task.id}`]),
      { cwd, timeout: 30000 }
    );
    deps.log.warn(
      'Stashed uncommitted changes in %s before task %s as "%s"; the stash is never popped automatically',
      cwd,
      task.id,
      stashOut.trim() || `agylity ${task.id}`
    );
  }
  const continueBranch = task.continueBranch?.trim() || undefined;
  if (continueBranch) {
    const fetchArgs = hardenGitArgs([
      ...buildGitAuthArgs(task.cloneUrl, githubToken),
      'fetch',
      'origin',
      `+refs/heads/${continueBranch}:refs/remotes/origin/${continueBranch}`,
    ]);
    await deps.execFile('git', fetchArgs, { cwd, timeout: 30000 });
    await deps.execFile(
      'git',
      hardenGitArgs(['checkout', '-B', branchName, `origin/${continueBranch}`]),
      { cwd, timeout: 30000 }
    );
    const { stdout: baseShaOut } = await deps.execFile(
      'git',
      hardenGitArgs(['rev-parse', '--verify', 'HEAD^{commit}']),
      { cwd, timeout: 15000 }
    );
    const baseSha = baseShaOut.trim();
    if (!baseSha) {
      throw new Error(`Could not resolve continuation branch '${branchName}' to a commit`);
    }
    return baseSha;
  }

  await deps.execFile('git', hardenGitArgs(['checkout', baseBranch]), {
    cwd,
    timeout: 30000,
  });
  try {
    const gitPullArgs = hardenGitArgs([
      ...buildGitAuthArgs(task.cloneUrl, githubToken),
      'pull',
      '--ff-only',
    ]);
    await deps.execFile('git', gitPullArgs, { cwd, timeout: 30000 });
  } catch (pullErr: unknown) {
    deps.log.warn(
      'Fast-forward pull on %s failed before task %s (branching from local %s): %s',
      baseBranch,
      task.id,
      baseBranch,
      gitErrorText(pullErr, [githubToken])
    );
  }

  const { stdout: baseShaOut } = await deps.execFile(
    'git',
    hardenGitArgs(['rev-parse', '--verify', `${baseBranch}^{commit}`]),
    { cwd, timeout: 15000 }
  );
  const baseSha = baseShaOut.trim();
  if (!baseSha) {
    throw new Error(`Could not resolve base branch '${baseBranch}' to a commit`);
  }
  await deps.execFile('git', hardenGitArgs(['checkout', '-B', branchName, baseBranch]), {
    cwd,
    timeout: 30000,
  });
  return baseSha;
};

const currentBranchName = async (cwd: string, deps: CommitDeps): Promise<string> => {
  const { stdout } = await deps.execFile(
    'git',
    hardenGitArgs(['rev-parse', '--abbrev-ref', 'HEAD']),
    { cwd, timeout: 15000 }
  );
  return stdout.trim();
};

export const assertOnBranch = async (
  cwd: string,
  branchName: string,
  deps: CommitDeps
): Promise<void> => {
  const current = await currentBranchName(cwd, deps);
  if (current !== branchName) {
    throw new Error(
      `Branch isolation invariant violation: HEAD is on '${current || 'unknown'}' instead of '${branchName}'`
    );
  }
};

export const renameBranch = async (
  cwd: string,
  branchName: string,
  nextBranchName: string,
  deps: CommitDeps
): Promise<string> => {
  try {
    await deps.execFile('git', hardenGitArgs(['branch', '-m', branchName, nextBranchName]), {
      cwd,
      timeout: 15000,
    });
    return nextBranchName;
  } catch (renameErr: unknown) {
    let actualBranch = '';
    try {
      actualBranch = await currentBranchName(cwd, deps);
    } catch {}
    if (actualBranch === nextBranchName) return nextBranchName;
    deps.log.warn(
      'Could not rename %s to %s in %s; keeping the original branch: %s',
      branchName,
      nextBranchName,
      cwd,
      gitErrorText(renameErr)
    );
    return branchName;
  }
};

export const inspectPartialWork = async (
  cwd: string,
  baseBranch: string,
  deps: CommitDeps
): Promise<{ dirty: boolean; statusShort: string; diffStat: string }> => {
  let statusShort = '';
  let diffStat = '';
  let aheadOfBase = 0;

  try {
    statusShort = await gitStatusPorcelain(cwd, deps);
  } catch (err: any) {
    deps.log.debug(
      'Partial-work inspection: git status failed in %s: %s',
      cwd,
      err?.message ?? String(err)
    );
  }

  try {
    aheadOfBase = await countCommitsAhead(cwd, baseBranch, deps);
  } catch (err: any) {
    deps.log.debug(
      'Partial-work inspection: countCommitsAhead against %s failed in %s: %s',
      baseBranch,
      cwd,
      err?.message ?? String(err)
    );
  }

  const dirty = statusShort !== '' || aheadOfBase > 0;
  if (dirty) {
    try {
      const { stdout } = await deps.execFile('git', hardenGitArgs(['diff', '--stat']), {
        cwd,
        timeout: 15000,
      });
      diffStat = stdout.trim();
    } catch (err: any) {
      deps.log.debug(
        'Partial-work inspection: git diff --stat failed in %s: %s',
        cwd,
        err?.message ?? String(err)
      );
    }
  }

  return { dirty, statusShort, diffStat };
};

export const strayWorkingTreePaths = async (cwd: string, deps: CommitDeps): Promise<string[]> => {
  try {
    const status = await gitStatusPorcelain(cwd, deps);
    return status === '' ? [] : status.split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
