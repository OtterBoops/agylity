import { createHash } from 'node:crypto';
import ky from 'ky';

interface GitHubIdentity {
  name: string;
  email: string;
}

export const defaultResolveGithubIdentity = async (
  token: string
): Promise<{ name: string; email: string } | undefined> => {
  try {
    const user = await ky
      .get('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'agylity-runner',
        },
        timeout: 10000,
        retry: 0,
      })
      .json<{ id?: number; login?: string; name?: string | null; email?: string | null }>();
    const login = typeof user.login === 'string' ? user.login.trim() : '';
    const name = (typeof user.name === 'string' ? user.name.trim() : '') || login;
    const explicitEmail = typeof user.email === 'string' ? user.email.trim() : '';
    const noreplyEmail =
      typeof user.id === 'number' && Number.isFinite(user.id) && login
        ? `${user.id}+${login}@users.noreply.github.com`
        : '';
    const email = explicitEmail || noreplyEmail;
    if (!name || !email) return undefined;
    return { name, email };
  } catch {
    return undefined;
  }
};

export const resolveGitIdentityEnv = async (input: {
  githubToken?: string;
  fallbackName?: string;
  leaseIdentity?: { name?: string; email?: string };
  hostIdentity?: { name?: string; email?: string };
  resolveGithubIdentity: (token: string) => Promise<GitHubIdentity | undefined>;
  cache: Map<string, GitHubIdentity>;
}): Promise<{ env: Record<string, string>; owned: GitHubIdentity }> => {
  const { githubToken, fallbackName, leaseIdentity, hostIdentity } = input;
  // Dashboard override, then the coordinator's env (both arrive on the lease), then this host's env,
  // then the account behind the token.
  const leaseName = leaseIdentity?.name?.trim();
  const leaseEmail = leaseIdentity?.email?.trim();
  const envAuthorName = leaseName || hostIdentity?.name;
  const envAuthorEmail = leaseEmail || hostIdentity?.email;
  let resolved: GitHubIdentity | undefined;

  // Query the token's GitHub account only when name or email is still missing after lease/env.
  if (githubToken && (!envAuthorName || !envAuthorEmail)) {
    const cacheKey = createHash('sha256').update(githubToken).digest('hex');
    resolved = input.cache.get(cacheKey);
    if (!resolved) {
      resolved = await input.resolveGithubIdentity(githubToken);
      // A failed lookup is transient; caching it would permanently fall back for this token.
      if (resolved) input.cache.set(cacheKey, resolved);
    }
  }

  const authorName = envAuthorName || resolved?.name || fallbackName || 'Agylity Runner';
  const authorEmail = envAuthorEmail || resolved?.email || 'noreply@agylity.local';
  return {
    env: {
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      // Keep committer aligned with the owned identity so ambient GIT_COMMITTER_* never
      // overrides leaseIdentity or triggers self-inflicted attribution rewrites.
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
    },
    // The identity this run actually commits as is the one the guard treats as owned.
    owned: { name: authorName, email: authorEmail },
  };
};
