import type { Logger } from '../logs/logger.js';
import { GITHUB_WEB_HOSTS, isGithubRemoteUrl } from '../shared/github.js';
import { isAllowedCloneUrl } from '../shared/urls.js';

// The credential belongs to the coordinator and arrives with each task lease, so a runner that still
// carries its own copy is stale by construction; ignoring it silently would hide that from the operator.
export const warnLegacyGithubToken = (log: Logger, env: NodeJS.ProcessEnv = process.env): void => {
  if (!env.GITHUB_TOKEN?.trim()) return;
  log.warn(
    'Ignoring GITHUB_TOKEN in this runner environment: GitHub credentials are configured on the ' +
      'coordinator and leased per task. Remove the variable from this runner.'
  );
};

const gitBasicAuthValue = (token: string | undefined): string | null => {
  const trimmed = token?.trim();
  if (!trimmed) return null;
  return Buffer.from(`x-access-token:${trimmed}`, 'utf8').toString('base64');
};

// The token itself and its base64 form both reach git stderr, so neither may survive into a log;
// exec.ts reads the same list to hold back a partial token at the end of a live stream.
export const gitSecretCandidates = (tokens: readonly (string | undefined)[] = []): string[] => {
  const candidates: string[] = [];
  for (const candidate of [...tokens, process.env.GITHUB_TOKEN]) {
    const token = candidate?.trim();
    if (!token || token.length < 6) continue;
    candidates.push(token);
    const basicAuth = gitBasicAuthValue(token);
    if (basicAuth) candidates.push(basicAuth);
  }
  return candidates;
};

export const redactGitSecrets = (
  text: string,
  tokens: readonly (string | undefined)[] = []
): string => {
  let redacted = text;
  for (const candidate of gitSecretCandidates(tokens)) {
    redacted = redacted.split(candidate).join('[redacted]');
  }
  return redacted;
};

export const gitErrorText = (
  err: unknown,
  tokens: readonly (string | undefined)[] = []
): string => {
  const detail = err as { stderr?: string; message?: string } | undefined;
  return redactGitSecrets(detail?.stderr?.trim() || detail?.message || String(err), tokens);
};

const githubHttpsHost = (repoUrl: string): string | undefined => {
  const trimmed = repoUrl.trim();
  if (!isAllowedCloneUrl(trimmed) || !isGithubRemoteUrl(trimmed)) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || !GITHUB_WEB_HOSTS.has(url.hostname.toLowerCase())) {
    return undefined;
  }
  return url.host;
};

export const buildGitAuthArgs = (repoUrl?: string, token?: string): string[] => {
  const basicAuth = gitBasicAuthValue(token);
  // Git matches the extraheader key against the real host, so www.github.com needs its own key.
  const host = repoUrl ? githubHttpsHost(repoUrl) : 'github.com';
  if (basicAuth && host) {
    return ['-c', `http.https://${host}/.extraheader=AUTHORIZATION: basic ${basicAuth}`];
  }
  return [];
};
