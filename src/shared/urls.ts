// A link target that arrives from a runner is untrusted: only a web URL may become an href, because
// `javascript:`/`data:` would execute in the control-plane origin, where the auth token lives.
export const isHttpUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '') return false;
  try {
    const { protocol } = new URL(trimmed);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

export const CLONE_URL_VALIDATION_ERROR =
  'cloneUrl must use https://, ssh://, or SCP-style git@host:path format';

// SCP-style git remote (e.g. `git@github.com:owner/repo.git`): alphanumeric-leading user and host
// reject `-oProxyCommand=...` option injection, and `[^:\s]` rejects `host::...` / empty paths.
const SCP_CLONE_URL_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9._-]*@[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?:[^:\s]\S*$/;

export const isAllowedCloneUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '' || /[\s\x00-\x1f\x7f]/.test(trimmed)) return false;

  if (SCP_CLONE_URL_RE.test(trimmed)) return true;

  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'ssh:') return false;
    if (!url.hostname || url.hostname.startsWith('-')) return false;
    if (url.username.startsWith('-')) return false;
    return true;
  } catch {
    return false;
  }
};
