import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ky from 'ky';
import { logger, type Logger } from '../logs/logger.js';
import { scrubCredentialEnv } from '../shared/childEnv.js';

const execFileAsync = promisify(execFile);

const moduleLog = logger.child('coordinator:github');

export interface RemoveIssueLabelParams {
  repoSlug: string;
  issueNumber: number;
  label: string;
  token?: string;
  logger?: Logger;
  execFileFn?: typeof execFileAsync;
  fetchFn?: typeof fetch;
}

export type RemoveIssueLabelResult = 'rest' | 'cli' | 'failed';

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const removeIssueLabel = async (
  params: RemoveIssueLabelParams
): Promise<RemoveIssueLabelResult> => {
  const { repoSlug, issueNumber, label } = params;
  const token = params.token?.trim();
  const run = params.execFileFn ?? execFileAsync;
  const log = params.logger ?? moduleLog;

  if (token) {
    const request = params.fetchFn ? ky.create({ fetch: params.fetchFn }) : ky;
    try {
      const response = await request.delete(
        `https://api.github.com/repos/${repoSlug}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
        {
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/vnd.github+json',
            'user-agent': 'agylity',
          },
          throwHttpErrors: false,
          timeout: 10000,
          retry: 0,
        }
      );
      if (response.ok) return 'rest';
      // GitHub answers 404 for a missing label and for a repo the token cannot see; only the body
      // separates the two, and the CLI may still have access to the repo.
      const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
      const message = typeof body?.message === 'string' ? body.message : undefined;
      if (response.status === 404 && message === 'Label does not exist') return 'rest';
      log.warn(
        'GitHub label removal failed with HTTP %d for %s#%d: %s',
        response.status,
        repoSlug,
        issueNumber,
        message ?? 'no message in body'
      );
    } catch (err) {
      // A dead REST call is not a reason to give up.
      log.warn(
        'GitHub label removal request for %s#%d threw: %s',
        repoSlug,
        issueNumber,
        describeError(err)
      );
    }
  }

  try {
    await run(
      'gh',
      ['issue', 'edit', String(issueNumber), '--repo', repoSlug, '--remove-label', label],
      {
        timeout: 20000,
        env: { ...scrubCredentialEnv(process.env), ...(token ? { GITHUB_TOKEN: token } : {}) },
      }
    );
    return 'cli';
  } catch (err) {
    log.warn('gh issue edit failed for %s#%d: %s', repoSlug, issueNumber, describeError(err));
    return 'failed';
  }
};
