import ky from 'ky';
import type { WebServerOptions } from './types.js';
import { defaultExecFileAsync } from '../sentry/discovery.js';
import { scrubCredentialEnv } from '../shared/childEnv.js';
import type { IssueRelationRef, IssueRelations } from '../shared/relationships.js';

export const describeError = (err: unknown): string => {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
};

export interface GithubIssue {
  number: number;
  title: string;
  body?: string;
  html_url?: string;
  url?: string;
  state?: string;
  pull_request?: unknown;
}

export interface GithubIssueListing {
  issues: GithubIssue[];
  truncated: boolean;
}

const GITHUB_ISSUE_PAGES = 5;
const GITHUB_ISSUE_PAGE_SIZE = 100;
const GH_CLI_ISSUE_LIMIT = 500;

export type GithubIssueFetchResult =
  ({ ok: true } & GithubIssueListing) | { ok: false; reason: string };

export type GithubSingleIssueFetchResult =
  { ok: true; issue: GithubIssue } | { ok: false; reason: string; notFound?: boolean };

export const fetchGithubRestIssue = async (
  repoSlug: string,
  issueNumber: number,
  ghToken: string
): Promise<GithubIssue> =>
  ky
    .get(`https://api.github.com/repos/${repoSlug}/issues/${issueNumber}`, {
      headers: {
        Authorization: `Bearer ${ghToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Agylity-Backlog-Sync',
      },
      timeout: 15000,
      retry: 0,
    })
    .json<GithubIssue>();

const fetchGhCliIssue = async (
  repoSlug: string,
  issueNumber: number,
  execFileAsync: typeof defaultExecFileAsync = defaultExecFileAsync,
  ghToken?: string
): Promise<GithubIssue> => {
  const { stdout } = await execFileAsync(
    'gh',
    ['api', `/repos/${repoSlug}/issues/${issueNumber}`],
    {
      timeout: 20000,
      env: { ...scrubCredentialEnv(process.env), GITHUB_TOKEN: ghToken ?? '' },
    }
  );
  return JSON.parse(stdout) as GithubIssue;
};

const isNotFoundMessage = (message: string): boolean => /\b404\b|not found/i.test(message);

export const getGithubIssue = async (
  repoSlug: string,
  issueNumber: number,
  ghToken: string | undefined,
  logger?: WebServerOptions['logger'],
  execFileAsync: typeof defaultExecFileAsync = defaultExecFileAsync
): Promise<GithubSingleIssueFetchResult> => {
  let restError: string | undefined;
  let restNotFound = false;

  if (ghToken) {
    try {
      return { ok: true, issue: await fetchGithubRestIssue(repoSlug, issueNumber, ghToken) };
    } catch (err: any) {
      restNotFound = err?.response?.status === 404;
      restError = restNotFound
        ? `Issue #${issueNumber} not found in ${repoSlug}`
        : describeError(err);
      logger?.warn?.(
        'GitHub REST issue read failed for %s#%d, falling back to gh CLI: %s',
        repoSlug,
        issueNumber,
        restError
      );
    }

    try {
      return {
        ok: true,
        issue: await fetchGhCliIssue(repoSlug, issueNumber, execFileAsync, ghToken),
      };
    } catch (err) {
      const cliMessage = describeError(err);
      const notFound = restNotFound || isNotFoundMessage(cliMessage);
      const reason = restNotFound
        ? restError
        : `GitHub REST API failed (${restError}) and the gh CLI failed (${cliMessage})`;
      logger?.warn?.('GitHub issue read failed for %s#%d: %s', repoSlug, issueNumber, reason);
      return { ok: false, reason, notFound };
    }
  }

  try {
    return {
      ok: true,
      issue: await fetchGhCliIssue(repoSlug, issueNumber, execFileAsync, ghToken),
    };
  } catch (err) {
    const cliMessage = describeError(err);
    const notFound = isNotFoundMessage(cliMessage);
    const reason = notFound
      ? `Issue #${issueNumber} not found in ${repoSlug}`
      : `no GitHub token is configured on the coordinator and the gh CLI is unavailable (${cliMessage})`;
    logger?.warn?.('GitHub issue read failed for %s#%d: %s', repoSlug, issueNumber, reason);
    return { ok: false, reason, notFound };
  }
};

export const fetchGithubRestIssues = async (
  repoSlug: string,
  label: string,
  ghToken: string
): Promise<GithubIssueListing> => {
  const issues: GithubIssue[] = [];
  let truncated = false;

  for (let page = 1; page <= GITHUB_ISSUE_PAGES; page++) {
    const batch = await ky
      .get(`https://api.github.com/repos/${repoSlug}/issues`, {
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Agylity-Backlog-Sync',
        },
        searchParams: {
          labels: label,
          state: 'open',
          per_page: GITHUB_ISSUE_PAGE_SIZE,
          page,
        },
        timeout: 15000,
      })
      .json<GithubIssue[]>();

    // The issues endpoint also returns pull requests.
    issues.push(...batch.filter((item: any) => !item.pull_request));
    if (batch.length < GITHUB_ISSUE_PAGE_SIZE) break;
    if (page === GITHUB_ISSUE_PAGES) truncated = true;
  }
  return { issues, truncated };
};

const fetchGhCliIssues = async (
  repoSlug: string,
  label: string,
  execFileAsync: typeof defaultExecFileAsync = defaultExecFileAsync,
  ghToken?: string
): Promise<GithubIssueListing> => {
  const { stdout } = await execFileAsync(
    'gh',
    [
      'issue',
      'list',
      '--repo',
      repoSlug,
      '--label',
      label,
      '--state',
      'open',
      '--limit',
      String(GH_CLI_ISSUE_LIMIT),
      '--json',
      'number,title,body,url',
    ],
    { timeout: 20000, env: { ...scrubCredentialEnv(process.env), GITHUB_TOKEN: ghToken ?? '' } }
  );
  const issues: GithubIssue[] = stdout && stdout.trim() ? JSON.parse(stdout) : [];
  return { issues, truncated: issues.length >= GH_CLI_ISSUE_LIMIT };
};

export const listOpenIssues = async (
  repoSlug: string,
  label: string,
  ghToken: string | undefined,
  logger?: WebServerOptions['logger'],
  execFileAsync: typeof defaultExecFileAsync = defaultExecFileAsync
): Promise<GithubIssueFetchResult> => {
  let restError: string | undefined;

  if (ghToken) {
    try {
      return { ok: true, ...(await fetchGithubRestIssues(repoSlug, label, ghToken)) };
    } catch (err) {
      restError = describeError(err);
      logger?.warn?.(
        'GitHub REST backlog sync failed for %s, falling back to gh CLI: %s',
        repoSlug,
        restError
      );
    }

    try {
      return { ok: true, ...(await fetchGhCliIssues(repoSlug, label, execFileAsync, ghToken)) };
    } catch (err) {
      const reason = `GitHub REST API failed (${restError}) and the gh CLI failed (${describeError(err)})`;
      logger?.warn?.('GitHub backlog sync failed for %s: %s', repoSlug, reason);
      return { ok: false, reason };
    }
  }

  try {
    return { ok: true, ...(await fetchGhCliIssues(repoSlug, label, execFileAsync, ghToken)) };
  } catch (err) {
    const reason = `no GitHub token is configured on the coordinator and the gh CLI is unavailable (${describeError(err)})`;
    logger?.warn?.('GitHub backlog sync failed for %s: %s', repoSlug, reason);
    return { ok: false, reason };
  }
};

export type GithubRelationsFetchResult =
  { ok: true; relations: IssueRelations } | { ok: false; reason: string };

const toRelationRefs = (raw: unknown): IssueRelationRef[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item: any) => item && !item.pull_request && typeof item.number === 'number')
    .map((item: any) => ({
      number: item.number,
      title: typeof item.title === 'string' ? item.title : '',
      state: typeof item.state === 'string' ? item.state : 'open',
    }));
};

const toRelationRef = (raw: unknown): IssueRelationRef | undefined =>
  toRelationRefs(raw ? [raw] : [])[0];

const relationPaths = (repoSlug: string, issueNumber: number) => {
  const base = `/repos/${repoSlug}/issues/${issueNumber}`;
  return {
    blockedBy: `${base}/dependencies/blocked_by`,
    blocking: `${base}/dependencies/blocking`,
    subIssues: `${base}/sub_issues`,
    parent: `${base}/parent`,
  };
};

const restRelation = async (path: string, ghToken: string): Promise<unknown> => {
  try {
    return await ky
      .get(`https://api.github.com${path}`, {
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Agylity-Backlog-Sync',
        },
        timeout: 15000,
        retry: 0,
      })
      .json<unknown>();
  } catch (err: any) {
    // An issue with no parent answers 404, which is an empty relationship rather than a failure.
    if (err?.response?.status === 404) return undefined;
    throw err;
  }
};

const ghRelation = async (
  path: string,
  execFileAsync: typeof defaultExecFileAsync,
  ghToken?: string
): Promise<unknown> => {
  const { stdout } = await execFileAsync('gh', ['api', path], {
    timeout: 20000,
    env: { ...scrubCredentialEnv(process.env), GITHUB_TOKEN: ghToken ?? '' },
  });
  return stdout && stdout.trim() ? JSON.parse(stdout) : undefined;
};

const assembleRelations = (parts: {
  blockedBy: unknown;
  blocking: unknown;
  subIssues: unknown;
  parent: unknown;
}): IssueRelations => ({
  blockedBy: toRelationRefs(parts.blockedBy),
  blocking: toRelationRefs(parts.blocking),
  subIssues: toRelationRefs(parts.subIssues),
  parent: toRelationRef(parts.parent),
});

export const fetchGithubRestRelations = async (
  repoSlug: string,
  issueNumber: number,
  ghToken: string
): Promise<IssueRelations> => {
  const paths = relationPaths(repoSlug, issueNumber);
  const [blockedBy, blocking, subIssues, parent] = await Promise.all([
    restRelation(paths.blockedBy, ghToken),
    restRelation(paths.blocking, ghToken),
    restRelation(paths.subIssues, ghToken),
    restRelation(paths.parent, ghToken),
  ]);
  return assembleRelations({ blockedBy, blocking, subIssues, parent });
};

export const fetchGhCliRelations = async (
  repoSlug: string,
  issueNumber: number,
  execFileAsync: typeof defaultExecFileAsync,
  ghToken?: string
): Promise<IssueRelations> => {
  const paths = relationPaths(repoSlug, issueNumber);
  const [blockedBy, blocking, subIssues, parent] = await Promise.all([
    ghRelation(paths.blockedBy, execFileAsync, ghToken),
    ghRelation(paths.blocking, execFileAsync, ghToken),
    ghRelation(paths.subIssues, execFileAsync, ghToken),
    ghRelation(paths.parent, execFileAsync, ghToken).catch(() => undefined),
  ]);
  return assembleRelations({ blockedBy, blocking, subIssues, parent });
};

/** A relationship read is advisory: a failure imports the issue without context, never blocks it. */
export const listIssueRelations = async (
  repoSlug: string,
  issueNumber: number,
  ghToken: string | undefined,
  logger?: WebServerOptions['logger'],
  execFileAsync: typeof defaultExecFileAsync = defaultExecFileAsync
): Promise<GithubRelationsFetchResult> => {
  if (ghToken) {
    try {
      return {
        ok: true,
        relations: await fetchGithubRestRelations(repoSlug, issueNumber, ghToken),
      };
    } catch (err) {
      logger?.debug?.(
        'GitHub REST relationship read failed for %s#%d, falling back to gh CLI: %s',
        repoSlug,
        issueNumber,
        describeError(err)
      );
    }
  }

  try {
    return {
      ok: true,
      relations: await fetchGhCliRelations(repoSlug, issueNumber, execFileAsync, ghToken),
    };
  } catch (err) {
    return { ok: false, reason: describeError(err) };
  }
};
