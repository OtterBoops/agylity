import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { removeIssueLabel } from '../../src/coordinator/githubIssues.js';
import { createLogger } from '../../src/logs/logger.js';
import { createMemorySink } from '../e2e/harness/index.js';

describe('Coordinator: backlog issue label lifecycle', () => {
  it('removes the label through the gh CLI when the coordinator has no token', async () => {
    const calls: string[][] = [];
    const outcome = await removeIssueLabel({
      repoSlug: 'OtterBoops/agylity',
      issueNumber: 25,
      label: 'backlog',
      execFileFn: (async (file: string, args: string[]) => {
        calls.push([file, ...args]);
        return { stdout: '', stderr: '' };
      }) as never,
    });

    assert.equal(outcome, 'cli');
    assert.deepEqual(calls[0], [
      'gh',
      'issue',
      'edit',
      '25',
      '--repo',
      'OtterBoops/agylity',
      '--remove-label',
      'backlog',
    ]);
  });

  it('reports a failure instead of throwing when the CLI rejects', async () => {
    const outcome = await removeIssueLabel({
      repoSlug: 'OtterBoops/agylity',
      issueNumber: 25,
      label: 'backlog',
      execFileFn: (async () => {
        throw new Error('no such issue');
      }) as never,
    });

    assert.equal(outcome, 'failed');
  });
});

describe('Coordinator: issue label REST 404 disambiguation', () => {
  interface RecordedRequest {
    method: string;
    url: string;
  }

  const notFoundFetch = (body: string, contentType = 'application/json') => {
    const requests: RecordedRequest[] = [];
    const fetchFn: typeof fetch = async (input) => {
      const request = input instanceof Request ? input : new Request(input);
      requests.push({ method: request.method, url: request.url });
      return new Response(body, { status: 404, headers: { 'content-type': contentType } });
    };
    return { fetchFn, requests };
  };

  const cliStub = (calls: string[][]) =>
    (async (file: string, args: string[]) => {
      calls.push([file, ...args]);
      return { stdout: '', stderr: '' };
    }) as never;

  it('accepts a 404 only when the body reports the label is missing', async () => {
    const { fetchFn, requests } = notFoundFetch(
      JSON.stringify({ message: 'Label does not exist' })
    );
    const calls: string[][] = [];

    const outcome = await removeIssueLabel({
      repoSlug: 'OtterBoops/agylity',
      issueNumber: 25,
      label: 'backlog',
      token: 'test-token',
      fetchFn,
      execFileFn: cliStub(calls),
    });

    assert.equal(outcome, 'rest');
    assert.deepEqual(calls, []);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, 'DELETE');
    assert.equal(
      new URL(requests[0]?.url ?? '').pathname,
      '/repos/OtterBoops/agylity/issues/25/labels/backlog'
    );
  });

  it('falls through to the CLI when a 404 body reports a generic Not Found', async () => {
    const { fetchFn } = notFoundFetch(JSON.stringify({ message: 'Not Found' }));
    const calls: string[][] = [];

    const outcome = await removeIssueLabel({
      repoSlug: 'OtterBoops/agylity',
      issueNumber: 25,
      label: 'backlog',
      token: 'test-token',
      fetchFn,
      execFileFn: cliStub(calls),
    });

    assert.equal(outcome, 'cli');
    assert.deepEqual(calls[0], [
      'gh',
      'issue',
      'edit',
      '25',
      '--repo',
      'OtterBoops/agylity',
      '--remove-label',
      'backlog',
    ]);
  });

  it('falls through to the CLI when a 404 body is not JSON', async () => {
    const { fetchFn } = notFoundFetch('label lookup failed', 'text/plain');
    const calls: string[][] = [];

    const outcome = await removeIssueLabel({
      repoSlug: 'OtterBoops/agylity',
      issueNumber: 25,
      label: 'backlog',
      token: 'test-token',
      fetchFn,
      execFileFn: cliStub(calls),
    });

    assert.equal(outcome, 'cli');
    assert.equal(calls.length, 1);
  });
});

describe('Coordinator: label removal diagnostics', () => {
  const captureLogger = () => {
    const memory = createMemorySink();
    return { memory, logger: createLogger({ minLevel: 'debug', sinks: [memory.sink] }) };
  };

  const cliRejecting = (message: string) =>
    (async () => {
      throw new Error(message);
    }) as never;

  it('warns with the HTTP status and GitHub message before falling back to the CLI', async () => {
    const { memory, logger } = captureLogger();
    const calls: string[][] = [];
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });

    const outcome = await removeIssueLabel({
      repoSlug: 'OtterBoops/agylity',
      issueNumber: 25,
      label: 'backlog',
      token: 'test-token',
      logger,
      fetchFn,
      execFileFn: (async (file: string, args: string[]) => {
        calls.push([file, ...args]);
        return { stdout: '', stderr: '' };
      }) as never,
    });

    assert.equal(outcome, 'cli');
    const warns = memory.records.filter((record) => record.level === 'warn');
    assert.equal(warns.length, 1);
    assert.match(warns[0]!.formatted, /HTTP 403/);
    assert.match(warns[0]!.formatted, /Resource not accessible by integration/);
    assert.equal(warns[0]!.formatted.includes('test-token'), false);
  });

  it('stays quiet when GitHub reports the label is already gone', async () => {
    const { memory, logger } = captureLogger();
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ message: 'Label does not exist' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });

    const outcome = await removeIssueLabel({
      repoSlug: 'OtterBoops/agylity',
      issueNumber: 25,
      label: 'backlog',
      token: 'test-token',
      logger,
      fetchFn,
      execFileFn: cliRejecting('must not run'),
    });

    assert.equal(outcome, 'rest');
    assert.equal(memory.records.filter((record) => record.level === 'warn').length, 0);
  });

  it('warns with the CLI error message when both paths fail', async () => {
    const { memory, logger } = captureLogger();

    const outcome = await removeIssueLabel({
      repoSlug: 'OtterBoops/agylity',
      issueNumber: 25,
      label: 'backlog',
      logger,
      execFileFn: cliRejecting('no such issue'),
    });

    assert.equal(outcome, 'failed');
    const warns = memory.records.filter((record) => record.level === 'warn');
    assert.equal(warns.length, 1);
    assert.match(warns[0]!.formatted, /no such issue/);
  });
});
