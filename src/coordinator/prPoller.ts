import { createHash } from 'node:crypto';
import ky from 'ky';
import type { ConfigStore } from '../config/store.js';
import { logger, type Logger } from '../logs/logger.js';
import { isUsableBranchRef } from '../runner/workspace.js';
import type {
  TrackedPrCiState,
  TrackedPrMergeable,
  TrackedPrRecord,
  TrackedPrState,
} from '../shared/contracts.js';
import { parseGithubPrUrl } from '../shared/github.js';
import type { Coordinator } from './coordinator.js';
import { findConfiguredRepository } from './coordinatorSupport.js';

export const PR_POLL_INTERVAL_MS = 5 * 60 * 1000;

const FAILING_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set([
  'FAILURE',
  'TIMED_OUT',
  'CANCELLED',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
]);

export interface ParsedPrGraphQlState {
  prNumber: number;
  state: TrackedPrState;
  isDraft: boolean;
  mergeable: TrackedPrMergeable;
  ciState: TrackedPrCiState;
  failingChecks: string[];
  headSha: string | null;
  lastAuthorLogin: string | null;
}

export interface PrPollResult {
  skipped: boolean;
  reason?: 'coordinator_disabled' | 'no_github_token' | 'no_open_prs';
  pruned: number;
  polled: number;
  healed: number;
  failedRepos: string[];
}

export const buildPrStateGraphQlQuery = (prNumbers: readonly number[]): string => {
  const valid = Array.from(new Set(prNumbers.filter((n) => Number.isSafeInteger(n) && n > 0))).sort(
    (a, b) => a - b
  );
  const selections = valid.map(
    (num) => `
    pr_${num}: pullRequest(number: ${num}) {
      number
      state
      isDraft
      mergeable
      headRefOid
      commits(last: 1) {
        nodes {
          commit {
            author {
              user {
                login
              }
            }
            statusCheckRollup {
              state
              contexts(first: 50) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                  }
                  ... on StatusContext {
                    context
                    state
                  }
                }
              }
            }
          }
        }
      }
    }`
  );
  return `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {${selections.join('\n')}
  }
}`;
};

const parseCiRollup = (rollup: unknown): { ciState: TrackedPrCiState; failingChecks: string[] } => {
  if (!rollup || typeof rollup !== 'object') {
    return { ciState: 'unknown', failingChecks: [] };
  }
  const obj = rollup as {
    state?: unknown;
    contexts?: { nodes?: unknown };
  };
  const nodes = Array.isArray(obj.contexts?.nodes) ? obj.contexts.nodes : [];
  let hasPending = false;
  let hasAnyCheck = false;
  const failing = new Set<string>();

  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const entry = node as Record<string, unknown>;
    if (entry.__typename === 'CheckRun') {
      hasAnyCheck = true;
      const status = typeof entry.status === 'string' ? entry.status.toUpperCase() : '';
      const conclusion = typeof entry.conclusion === 'string' ? entry.conclusion.toUpperCase() : '';
      if (status !== 'COMPLETED') {
        hasPending = true;
      } else if (FAILING_CHECK_CONCLUSIONS.has(conclusion)) {
        const name = typeof entry.name === 'string' ? entry.name.trim() : '';
        if (name) failing.add(name);
        else failing.add('check');
      }
    } else if (entry.__typename === 'StatusContext') {
      hasAnyCheck = true;
      const status = typeof entry.state === 'string' ? entry.state.toUpperCase() : '';
      if (status === 'PENDING' || status === 'EXPECTED') {
        hasPending = true;
      } else if (status === 'FAILURE' || status === 'ERROR') {
        const name = typeof entry.context === 'string' ? entry.context.trim() : '';
        if (name) failing.add(name);
        else failing.add('status');
      }
    }
  }

  const overall = typeof obj.state === 'string' ? obj.state.toUpperCase() : '';
  const failingChecks = Array.from(failing);

  if (hasPending || overall === 'PENDING' || overall === 'EXPECTED') {
    return { ciState: 'pending', failingChecks };
  }
  if (failingChecks.length > 0 || overall === 'FAILURE' || overall === 'ERROR') {
    return { ciState: 'failing', failingChecks };
  }
  if (overall === 'SUCCESS' || hasAnyCheck) {
    return { ciState: 'passing', failingChecks: [] };
  }
  return { ciState: 'unknown', failingChecks: [] };
};

export const parsePrStateGraphQlResponse = (
  payload: unknown,
  expectedPrNumbers: readonly number[]
): ParsedPrGraphQlState[] => {
  if (!payload || typeof payload !== 'object') return [];
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return [];
  const repository = (data as { repository?: unknown }).repository;
  if (!repository || typeof repository !== 'object') return [];
  const repoObj = repository as Record<string, unknown>;

  const results: ParsedPrGraphQlState[] = [];
  for (const num of expectedPrNumbers) {
    const rawPr = repoObj[`pr_${num}`];
    if (!rawPr || typeof rawPr !== 'object') continue;
    const pr = rawPr as Record<string, unknown>;
    const rawState = typeof pr.state === 'string' ? pr.state.toUpperCase() : 'OPEN';
    const state: TrackedPrState =
      rawState === 'MERGED' ? 'merged' : rawState === 'CLOSED' ? 'closed' : 'open';
    const rawMergeable = typeof pr.mergeable === 'string' ? pr.mergeable.toUpperCase() : 'UNKNOWN';
    const mergeable: TrackedPrMergeable =
      rawMergeable === 'MERGEABLE' || rawMergeable === 'CONFLICTING' ? rawMergeable : 'UNKNOWN';
    const headSha =
      typeof pr.headRefOid === 'string' && pr.headRefOid.trim() !== ''
        ? pr.headRefOid.trim()
        : null;

    const commits = pr.commits as { nodes?: unknown } | undefined;
    const latestNode =
      Array.isArray(commits?.nodes) && commits.nodes.length > 0
        ? (commits.nodes[commits.nodes.length - 1] as Record<string, unknown>)
        : undefined;
    const commit = latestNode?.commit as Record<string, unknown> | undefined;
    const authorUser = (commit?.author as { user?: { login?: unknown } } | undefined)?.user;
    const lastAuthorLogin =
      typeof authorUser?.login === 'string' && authorUser.login.trim() !== ''
        ? authorUser.login.trim()
        : null;
    const { ciState, failingChecks } = parseCiRollup(commit?.statusCheckRollup);

    results.push({
      prNumber: typeof pr.number === 'number' ? pr.number : num,
      state,
      isDraft: pr.isDraft === true,
      mergeable,
      ciState,
      failingChecks,
      headSha,
      lastAuthorLogin,
    });
  }
  return results;
};

export const shouldAutoHealPr = (
  pr: TrackedPrRecord,
  context: {
    enabled: boolean;
    hasActiveTaskOnBranch: boolean;
    botLogin: string | null;
  }
): boolean => {
  if (!context.enabled) return false;
  if (pr.state !== 'open') return false;
  if (!pr.branchName || pr.branchName === 'main' || pr.branchName === 'master') return false;
  if (!isUsableBranchRef(pr.branchName)) return false;
  if (pr.ciState === 'pending') return false;
  if (pr.mergeable !== 'CONFLICTING' && pr.ciState !== 'failing') return false;
  if (!pr.headSha) return false;
  if (pr.lastHealedSha === pr.headSha && pr.healAttempts >= 1) return false;
  if (context.hasActiveTaskOnBranch) return false;
  if (
    pr.lastAuthorLogin &&
    context.botLogin &&
    pr.lastAuthorLogin.toLowerCase() !== context.botLogin.toLowerCase()
  ) {
    return false;
  }
  return true;
};

export const buildAutoHealPrompt = (pr: TrackedPrRecord, defaultBranch: string): string => {
  const parts: string[] = [
    `Automated follow-up for PR #${pr.prNumber} (${pr.prUrl}) on branch \`${pr.branchName}\`.`,
  ];

  if (pr.mergeable === 'CONFLICTING') {
    parts.push(
      `This PR has merge conflicts with \`origin/${defaultBranch}\`. Run \`git fetch origin ${defaultBranch} && git merge origin/${defaultBranch}\` and resolve all conflicts cleanly. Never force-push.`
    );
  }
  if (pr.ciState === 'failing') {
    const checks =
      pr.failingChecks.length > 0
        ? `Failing checks: ${pr.failingChecks.join(', ')}.`
        : 'CI checks are failing on the latest commit.';
    parts.push(`${checks} Diagnose and fix the CI failure(s) without force-pushing.`);
  }

  parts.push(
    'Run the repository checks to verify your fix, commit with a plain imperative subject, and push to the existing branch.'
  );
  return parts.join('\n\n');
};

const tokenLoginCache = new Map<string, string>();

const defaultResolveTokenLogin = async (
  token: string,
  fetchFn?: typeof fetch
): Promise<string | null> => {
  const cacheKey = createHash('sha256').update(token).digest('hex');
  const cached = tokenLoginCache.get(cacheKey);
  if (cached) return cached;

  const request = fetchFn ? ky.create({ fetch: fetchFn }) : ky;
  try {
    const user = await request
      .get('https://api.github.com/user', {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'agylity',
        },
        timeout: 10000,
        retry: 0,
      })
      .json<{ login?: unknown }>();
    const login =
      typeof user.login === 'string' && user.login.trim() !== '' ? user.login.trim() : null;
    if (login) tokenLoginCache.set(cacheKey, login);
    return login;
  } catch {
    return null;
  }
};

export interface PollTrackedPrsDeps {
  configStore: ConfigStore;
  coordinator: Coordinator;
  logger?: Logger;
  fetchFn?: typeof fetch;
  resolveTokenLoginFn?: (token: string) => Promise<string | null>;
  nowMs?: number;
}

export const pollTrackedPrs = async (deps: PollTrackedPrsDeps): Promise<PrPollResult> => {
  const log = deps.logger ?? logger.child('coordinator:pr-poller');
  const resolved = deps.configStore.resolveConfig();
  const pruned = deps.coordinator.queue.pruneOldTrackedPrs(7, deps.nowMs);

  if (!resolved.coordinatorEnabled) {
    return {
      skipped: true,
      reason: 'coordinator_disabled',
      pruned,
      polled: 0,
      healed: 0,
      failedRepos: [],
    };
  }

  const token = resolved.githubToken?.trim();
  if (!token) {
    return {
      skipped: true,
      reason: 'no_github_token',
      pruned,
      polled: 0,
      healed: 0,
      failedRepos: [],
    };
  }

  const openPrs = deps.coordinator.queue.listOpenTrackedPrs();
  if (openPrs.length === 0) {
    return {
      skipped: true,
      reason: 'no_open_prs',
      pruned,
      polled: 0,
      healed: 0,
      failedRepos: [],
    };
  }

  const groups = new Map<string, { owner: string; repo: string; items: TrackedPrRecord[] }>();
  for (const pr of openPrs) {
    const parsed = parseGithubPrUrl(pr.prUrl);
    if (!parsed) continue;
    const key = parsed.repoSlug.toLowerCase();
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(pr);
    } else {
      groups.set(key, { owner: parsed.owner, repo: parsed.repo, items: [pr] });
    }
  }

  const request = deps.fetchFn ? ky.create({ fetch: deps.fetchFn }) : ky;
  const nowIso = new Date(deps.nowMs ?? Date.now()).toISOString();
  const botLogin = resolved.prAutoHealEnabled
    ? await (deps.resolveTokenLoginFn
        ? deps.resolveTokenLoginFn(token)
        : defaultResolveTokenLogin(token, deps.fetchFn))
    : null;

  let polled = 0;
  let healed = 0;
  const failedRepos: string[] = [];

  for (const group of groups.values()) {
    const repoSlug = `${group.owner}/${group.repo}`;
    const prNumbers = group.items.map((pr) => pr.prNumber);
    const query = buildPrStateGraphQlQuery(prNumbers);

    let payload: unknown;
    try {
      const response = await request.post('https://api.github.com/graphql', {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'agylity',
        },
        json: {
          query,
          variables: { owner: group.owner, name: group.repo },
        },
        timeout: 15000,
        retry: 0,
      });
      payload = await response.json();
    } catch (err) {
      failedRepos.push(repoSlug);
      log.warn(
        'GitHub GraphQL PR poll failed for %s: %s',
        repoSlug,
        err instanceof Error ? err.message : String(err)
      );
      continue;
    }

    const errors = (payload as { errors?: Array<{ message?: string }> } | null)?.errors;
    if (Array.isArray(errors) && errors.length > 0 && !(payload as { data?: unknown })?.data) {
      failedRepos.push(repoSlug);
      log.warn(
        'GitHub GraphQL PR poll returned errors for %s: %s',
        repoSlug,
        errors.map((e) => e.message ?? 'unknown').join('; ')
      );
      continue;
    }

    const states = parsePrStateGraphQlResponse(payload, prNumbers);
    const byNumber = new Map(group.items.map((item) => [item.prNumber, item]));

    for (const parsedState of states) {
      const existing = byNumber.get(parsedState.prNumber);
      if (!existing) continue;

      const updated = deps.coordinator.queue.updateTrackedPrState({
        repositoryId: existing.repositoryId,
        prNumber: existing.prNumber,
        state: parsedState.state,
        isDraft: parsedState.isDraft,
        mergeable: parsedState.mergeable,
        ciState: parsedState.ciState,
        failingChecks: parsedState.failingChecks,
        headSha: parsedState.headSha,
        lastAuthorLogin: parsedState.lastAuthorLogin,
        lastPolledAt: nowIso,
      });
      if (!updated) continue;
      polled += 1;

      const branchName = updated.branchName;
      const hasActive = branchName
        ? deps.coordinator.queue.hasActiveTaskForBranch(updated.repositoryId, branchName)
        : false;
      if (
        !shouldAutoHealPr(updated, {
          enabled: resolved.prAutoHealEnabled,
          hasActiveTaskOnBranch: hasActive,
          botLogin,
        })
      ) {
        continue;
      }

      const defaultBranch =
        findConfiguredRepository(resolved, updated.repositoryId)?.defaultBranch || 'main';
      const prompt = buildAutoHealPrompt(updated, defaultBranch);
      const dispatchRes = await deps.coordinator.dispatch({
        repositoryId: updated.repositoryId,
        title: `Auto-heal PR #${updated.prNumber}`,
        prompt,
        tier: updated.originTier ?? 'immediate',
        originId: updated.originId ?? undefined,
        continueBranch: branchName!,
        existingPrUrl: updated.prUrl,
        scheduleMode: 'immediate',
        requestedBy: 'pr-auto-heal',
      });
      if (dispatchRes.success) {
        deps.coordinator.queue.recordTrackedPrHealAttempt(
          updated.repositoryId,
          updated.prNumber,
          updated.headSha
        );
        healed += 1;
        log.info(
          'Dispatched auto-heal task %s for %s#%d (sha=%s, mergeable=%s, ci=%s)',
          dispatchRes.taskId ?? 'unknown',
          updated.repositoryId,
          updated.prNumber,
          updated.headSha ?? 'unknown',
          updated.mergeable,
          updated.ciState
        );
      } else {
        log.warn(
          'Auto-heal dispatch refused for %s#%d: %s',
          updated.repositoryId,
          updated.prNumber,
          dispatchRes.error ?? dispatchRes.code ?? 'unknown'
        );
      }
    }
  }

  return { skipped: false, pruned, polled, healed, failedRepos };
};
