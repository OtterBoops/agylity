import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  promises as fsPromises,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import type { Logger } from '../logs/logger.js';
import type { ExecFileAsyncFn } from '../sentry/discovery.js';
import {
  CLONE_URL_VALIDATION_ERROR,
  isAllowedCloneUrl,
  sanitizeCloneUrlForDisplay,
} from '../shared/urls.js';
import { buildGitAuthArgs, redactGitSecrets } from './git.js';

const gitErrorText = (err: unknown): string => {
  const detail = err as { stderr?: string; message?: string } | undefined;
  return detail?.stderr?.trim() || detail?.message || String(err);
};

export interface RepositoryDeps {
  execFile: ExecFileAsyncFn;
  log: Logger;
  dirExists(path: string): boolean;
  /** Legacy test seam: when true, `dirExists` alone is trusted without verifying a git work-tree root. */
  skipWorkTreeCheck?: boolean;
  mirrorCacheDir: string;
  useMirrorCache: boolean;
}

export const resolveMirrorPath = (rawCloneUrl: string, deps: RepositoryDeps): string | null => {
  if (!deps.useMirrorCache) return null;
  const digest = createHash('sha256').update(rawCloneUrl).digest('hex');
  return path.join(deps.mirrorCacheDir, `${digest}.git`);
};

export const cloneRepository = async (
  rawCloneUrl: string,
  targetPath: string,
  githubToken: string | undefined,
  deps: RepositoryDeps
): Promise<void> => {
  const cloneUrl = rawCloneUrl.trim();
  if (!isAllowedCloneUrl(cloneUrl)) {
    throw new Error(CLONE_URL_VALIDATION_ERROR);
  }
  const authArgs = buildGitAuthArgs(cloneUrl, githubToken);
  const mirrorPath = resolveMirrorPath(cloneUrl, deps);

  if (mirrorPath) {
    try {
      await syncMirror(cloneUrl, mirrorPath, authArgs, deps, githubToken);
      await deps.execFile(
        'git',
        [
          ...authArgs,
          'clone',
          '--reference-if-able',
          mirrorPath,
          '--dissociate',
          '--',
          cloneUrl,
          targetPath,
        ],
        { timeout: 120000 }
      );
      return;
    } catch (mirrorErr: any) {
      deps.log.debug(
        'Mirror reference clone failed for %s; falling back to plain clone: %s',
        sanitizeCloneUrlForDisplay(cloneUrl),
        redactGitSecrets(gitErrorText(mirrorErr), [githubToken])
      );
      await removeCloneTarget(targetPath, deps);
    }
  }

  await deps.execFile('git', [...authArgs, 'clone', '--', cloneUrl, targetPath], {
    timeout: 120000,
  });
};

export const syncMirror = async (
  rawCloneUrl: string,
  mirrorPath: string,
  authArgs: string[],
  deps: RepositoryDeps,
  githubToken?: string
): Promise<void> => {
  if (existsSync(path.join(mirrorPath, 'HEAD'))) {
    try {
      // The mirror is a private remote too, so its refresh carries the same credentials as the clone.
      await deps.execFile('git', [...authArgs, 'fetch', '--prune'], {
        cwd: mirrorPath,
        timeout: 120000,
      });
    } catch (fetchErr: any) {
      deps.log.debug(
        'Mirror fetch failed for %s; using the existing mirror: %s',
        sanitizeCloneUrlForDisplay(rawCloneUrl),
        redactGitSecrets(gitErrorText(fetchErr), [githubToken])
      );
    }
    return;
  }

  mkdirSync(path.dirname(mirrorPath), { recursive: true });
  const tempMirrorPath = `${mirrorPath}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
  try {
    await deps.execFile(
      'git',
      [...authArgs, 'clone', '--bare', '--', rawCloneUrl, tempMirrorPath],
      {
        timeout: 180000,
      }
    );
    try {
      await fsPromises.rename(tempMirrorPath, mirrorPath);
    } catch (renameErr) {
      // Another runner may have finished seeding mirrorPath while we were cloning.
      if (existsSync(path.join(mirrorPath, 'HEAD'))) {
        await removeCloneTarget(tempMirrorPath, deps);
        return;
      }
      throw renameErr;
    }
  } catch (bareErr) {
    await removeCloneTarget(tempMirrorPath, deps);
    throw bareErr;
  }
};

export const removeCloneTarget = async (
  targetPath: string,
  deps: RepositoryDeps
): Promise<void> => {
  try {
    await fsPromises.rm(targetPath, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 150,
    });
  } catch (rmErr: any) {
    deps.log.debug('Failed to remove partial clone at %s: %s', targetPath, rmErr?.message ?? rmErr);
  }
};

const normalizeRealPath = (targetPath: string): string => {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
};

const isGitWorkTreeRoot = async (
  repositoryPath: string,
  deps: RepositoryDeps
): Promise<boolean> => {
  try {
    const { stdout } = await deps.execFile('git', ['rev-parse', '--show-toplevel'], {
      cwd: repositoryPath,
      timeout: 10000,
    });
    const toplevel = stdout.trim();
    if (!toplevel) return false;
    return normalizeRealPath(toplevel) === normalizeRealPath(repositoryPath);
  } catch {
    return false;
  }
};

export const ensureRepository = async (
  input: {
    repositoryPath: string;
    cloneUrl?: string;
    githubToken?: string;
    onCloning?: (cloneUrl: string) => void | Promise<void>;
  },
  deps: RepositoryDeps
): Promise<{ error?: string }> => {
  const cloneUrl = input.cloneUrl?.trim() ?? '';
  const pathExists = deps.dirExists(input.repositoryPath);

  if (pathExists) {
    if (deps.skipWorkTreeCheck) return {};

    let isDir = false;
    try {
      isDir = statSync(input.repositoryPath).isDirectory();
    } catch {
      isDir = false;
    }

    if (!isDir) {
      const error = `Target repository path exists and is not a directory: ${input.repositoryPath}`;
      deps.log.error(error);
      return { error };
    }

    if (await isGitWorkTreeRoot(input.repositoryPath, deps)) {
      return {};
    }

    let isEmpty = false;
    try {
      isEmpty = readdirSync(input.repositoryPath).length === 0;
    } catch {
      isEmpty = false;
    }

    if (!isEmpty) {
      const error = `Target repository directory exists and is not a git repository root: ${input.repositoryPath}`;
      deps.log.error(error);
      return { error };
    }

    if (!cloneUrl) {
      const error = `Target repository directory is empty and not a git repository: ${input.repositoryPath} (and no cloneUrl configured)`;
      deps.log.error(error);
      return { error };
    }
  } else if (!cloneUrl) {
    const error = `Target repository directory does not exist: ${input.repositoryPath} (and no cloneUrl configured)`;
    deps.log.error(error);
    return { error };
  }
  if (!isAllowedCloneUrl(cloneUrl)) {
    const error = `Refusing to clone repository from disallowed URL (${sanitizeCloneUrlForDisplay(cloneUrl)}): ${CLONE_URL_VALIDATION_ERROR}`;
    deps.log.error(error);
    return { error };
  }

  try {
    await input.onCloning?.(cloneUrl);
    mkdirSync(path.dirname(input.repositoryPath), { recursive: true });
    await cloneRepository(cloneUrl, input.repositoryPath, input.githubToken, deps);
    return {};
  } catch (cloneErr: any) {
    // A half-written clone must not survive: the next run would see the directory and skip cloning.
    await removeCloneTarget(input.repositoryPath, deps);
    const error = `Failed to clone repository from ${sanitizeCloneUrlForDisplay(cloneUrl)}: ${redactGitSecrets(
      gitErrorText(cloneErr),
      [input.githubToken]
    )}`;
    deps.log.error(error);
    return { error };
  }
};
