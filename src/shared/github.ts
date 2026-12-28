export const OWNER_REPO_SLUG_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

const GITHUB_HOST_RE =
  /^(?:[a-z][a-z0-9+.-]*:\/\/(?:[^@/\s]+@)?(?:www\.)?github\.com(?::\d+)?(?:[/?#]|$)|[^@/\s]+@(?:www\.)?github\.com:)/i;

const GITHUB_URL_SLUG_RE =
  /^(?:[a-z][a-z0-9+.-]*:\/\/(?:[^@/\s]+@)?(?:www\.)?github\.com(?::\d+)?\/|[^@/\s]+@(?:www\.)?github\.com:)([^/\s]+)\/([^/#?\s]+?)(?:\.git)?\/*$/i;

export const isGithubRemoteUrl = (value: string | undefined): boolean =>
  Boolean(value && GITHUB_HOST_RE.test(value.trim()));

export const parseGithubSlugFromUrl = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  const match = GITHUB_URL_SLUG_RE.exec(value.trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
};

type ExecFileLike = (
  file: string,
  args: readonly string[],
  options?: Record<string, unknown>
) => Promise<{ stdout: string }>;

export interface RepoSlugCandidate {
  cloneUrl?: string;
  id?: string;
  name?: string;
  path?: string;
}

/**
 * The one resolution of a repository's GitHub `owner/repo` slug: clone URL, then id, then name, then
 * the origin remote of a local checkout. `execFile` is injected because this file stays import-free.
 */
export const resolveGithubRepoSlug = async (
  candidate: RepoSlugCandidate,
  execFile: ExecFileLike
): Promise<string | undefined> => {
  const fromCloneUrl = parseGithubSlugFromUrl(candidate.cloneUrl);
  if (fromCloneUrl) return fromCloneUrl;
  const id = candidate.id?.trim();
  if (id && OWNER_REPO_SLUG_RE.test(id)) return id;
  const name = candidate.name?.trim();
  if (name && OWNER_REPO_SLUG_RE.test(name)) return name;
  if (!candidate.path) return undefined;
  try {
    const { stdout } = await execFile(
      'git',
      ['-C', candidate.path, 'remote', 'get-url', 'origin'],
      { timeout: 5000 }
    );
    return parseGithubSlugFromUrl(stdout);
  } catch {
    return undefined;
  }
};

export const GITHUB_WEB_HOSTS: ReadonlySet<string> = new Set(['github.com', 'www.github.com']);

export interface ParsedGithubPrUrl {
  repoSlug: string;
  owner: string;
  repo: string;
  prNumber: number;
}

export const parseGithubPrUrl = (value: string | undefined): ParsedGithubPrUrl | undefined => {
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  if (!GITHUB_WEB_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 4) return undefined;
  const [owner, repo, kind, rawNumber] = segments;
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return undefined;
  }
  if (kind?.toLowerCase() !== 'pull' || !rawNumber || !/^\d+$/.test(rawNumber)) return undefined;
  const prNumber = Number(rawNumber);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return undefined;
  const repoSlug = `${owner}/${repo}`;
  if (!OWNER_REPO_SLUG_RE.test(repoSlug)) return undefined;
  return { repoSlug, owner, repo, prNumber };
};
