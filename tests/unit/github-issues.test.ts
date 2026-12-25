import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { removeIssueLabel } from '../../src/coordinator/githubIssues.js';
import { createLogger } from '../../src/logs/logger.js';
import {
  buildRelationshipDirective,
  openBlockerNumbers,
  stripRelationshipDirective,
  withRelationshipDirective,
  type IssueRelations,
} from '../../src/shared/relationships.js';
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

const relations = (patch: Partial<IssueRelations> = {}): IssueRelations => ({
  blockedBy: [],
  blocking: [],
  subIssues: [],
  ...patch,
});

describe('Issue relationship directive', () => {
  it('adds nothing and leaves the body alone when the issue has no relationships', () => {
    assert.equal(buildRelationshipDirective(relations(), 53), '');
    assert.equal(withRelationshipDirective('Body', relations(), 53), 'Body');
    assert.equal(withRelationshipDirective('Body', undefined, 53), 'Body');
  });

  it('names every relationship with its state, in the order an agent needs them', () => {
    const directive = buildRelationshipDirective(
      relations({
        blockedBy: [{ number: 49, title: 'Credential leak', state: 'open' }],
        blocking: [{ number: 53, title: 'Mirror race', state: 'open' }],
        parent: { number: 40, title: 'Runner hardening', state: 'open' },
        subIssues: [{ number: 60, title: 'Sibling', state: 'closed' }],
      }),
      56
    );

    assert.match(directive, /\[Relationships: #56 is blocked by #49 \("Credential leak", open\)/);
    assert.match(directive, /blocking #53 \("Mirror race", open\)/);
    assert.match(directive, /a sub-issue of #40 \("Runner hardening", open\)/);
    assert.match(directive, /the parent of #60 \("Sibling", closed\)/);
    assert.match(directive, /do not close or edit any of them/);
  });

  it('keeps a closed blocker in the directive: its state is the context', () => {
    const directive = buildRelationshipDirective(
      relations({ blockedBy: [{ number: 49, title: 'Credential leak', state: 'closed' }] }),
      53
    );
    assert.match(directive, /#49 \("Credential leak", closed\)/);
  });

  it('caps a long list and marks the remainder', () => {
    const many = Array.from({ length: 7 }, (_, index) => ({
      number: 100 + index,
      title: `Blocker ${index}`,
      state: 'open',
    }));
    const directive = buildRelationshipDirective(relations({ blockedBy: many }), 53);
    assert.match(directive, /#104 \("Blocker 4", open\) and 2 more/);
    assert.ok(!directive.includes('#105'));
  });

  it('shortens a title that would swamp the directive', () => {
    const directive = buildRelationshipDirective(
      relations({
        blockedBy: [{ number: 49, title: 'x'.repeat(200), state: 'open' }],
      }),
      53
    );
    assert.ok(directive.includes('…"'));
    assert.ok(!directive.includes('x'.repeat(81)));
  });

  it('replaces a previously rendered directive instead of stacking a second copy', () => {
    const first = withRelationshipDirective(
      'Body',
      relations({ blockedBy: [{ number: 49, title: 'Old', state: 'open' }] }),
      53
    );
    const second = withRelationshipDirective('Body', relations(), 53);

    assert.equal(second, 'Body');
    assert.equal(stripRelationshipDirective(first), 'Body');
    assert.equal(withRelationshipDirective(first, relations(), 53), 'Body');

    const rendered = withRelationshipDirective(
      first,
      relations({ parent: { number: 40, title: 'Parent', state: 'open' } }),
      53
    );
    assert.equal(rendered.match(/\[Relationships:/g)?.length, 1);
    assert.ok(!rendered.includes('#49'));
  });

  it('preserves a body that mentions the marker mid-text', () => {
    const body = 'See [Relationships: none here] in the description.\nSecond line.';
    assert.equal(withRelationshipDirective(body, relations(), 53), body.trimEnd());
    const withDirective = withRelationshipDirective(
      body,
      relations({ blockedBy: [{ number: 49, title: 'B', state: 'open' }] }),
      53
    );
    assert.ok(withDirective.startsWith(body));
  });

  it('extracts sorted unique open blocker issue numbers', () => {
    assert.deepEqual(openBlockerNumbers(undefined), []);
    assert.deepEqual(
      openBlockerNumbers(
        relations({
          blockedBy: [
            { number: 52, title: 'Open later', state: 'open' },
            { number: 49, title: 'Already closed', state: 'closed' },
            { number: 41, title: 'Open earlier', state: 'OPEN' },
            { number: 52, title: 'Duplicate open', state: 'open' },
          ],
        })
      ),
      [41, 52]
    );
  });
});
