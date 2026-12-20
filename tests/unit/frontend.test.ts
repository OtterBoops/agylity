import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

/*
 * The dashboard is compiled with bundler module resolution, so its sources cannot join this
 * NodeNext program: a computed specifier keeps these imports runtime-only while still exercising
 * the real client modules. The client's own `tsc` still type-checks them.
 */
const importClient = (specifier: string): Promise<Record<string, any>> => import(specifier);

// A browser-like origin so the dashboard client's ky instance can build absolute requests under Node.
const globals = globalThis as any;
if (!globals.window) {
  globals.window = {
    location: { origin: 'http://127.0.0.1:59999', pathname: '/', search: '', hash: '' },
    history: { replaceState: () => {} },
    dispatchEvent: () => {},
  };
}

const status = await importClient('../../frontend/src/utils/status.ts');
const statusLabels = await importClient('../../frontend/src/components/tasks/statusLabels.ts');
const executionRow = await importClient('../../frontend/src/components/tasks/executionRow.ts');
const quota = await importClient('../../frontend/src/utils/quota.ts');
const time = await importClient('../../frontend/src/utils/time.ts');

interface DisplayInput {
  status: string;
  prUrl?: string | null;
  issueUrls?: string[] | null;
}

const toneBadgeClass = status.toneBadgeClass as (tone: string) => string;
const taskStatusBadgeClass = status.taskStatusBadgeClass as (value: string) => string;
const isIssueFiledTask = statusLabels.isIssueFiledTask as (task: DisplayInput) => boolean;
const statusLabel = statusLabels.statusLabel as (value: string) => string;
const taskDisplayStatusLabel = statusLabels.taskDisplayStatusLabel as (
  task: DisplayInput
) => string;
const taskDisplayBadgeClass = statusLabels.taskDisplayBadgeClass as (task: DisplayInput) => string;
const taskDisplayDotTextClass = statusLabels.taskDisplayDotTextClass as (
  task: DisplayInput
) => string;
const githubIssueLabel = executionRow.githubIssueLabel as (url: string) => string;
const githubPrLabel = executionRow.githubPrLabel as (url: string) => string;
const resetWindowState = quota.resetWindowState as (
  rawResetTime: string | null | undefined,
  nowMs: number
) => string;
const resetWindowLabel = quota.resetWindowLabel as (
  rawResetTime: string | null | undefined,
  nowMs: number,
  verb?: 'Resets' | 'Refreshes',
  remainingPercent?: number | null
) => string;
const resetDateLabel = quota.resetDateLabel as (
  rawResetTime: string | null | undefined,
  timeFormat?: '12h' | '24h'
) => string;
const quotaStatus = quota.quotaStatus as (input: {
  weeklyPercent: number;
  shortTermPercent: number | null;
  minHeadroomPercent: number;
  weeklyHours: number;
  windowActive: boolean;
}) => { tone: string; text: string };
const formatRelativeTime = time.formatRelativeTime as (
  date: Date | string | number | null | undefined,
  nowMs?: number
) => string;

describe('Frontend: derived issue-filed display status', () => {
  it('treats only a completed run with issues and no PR as an issue deliverable', () => {
    assert.equal(
      isIssueFiledTask({
        status: 'completed',
        prUrl: undefined,
        issueUrls: ['https://github.com/o/r/issues/1'],
      }),
      true
    );
    // A PR is the deliverable when there is one.
    assert.equal(
      isIssueFiledTask({
        status: 'completed',
        prUrl: 'https://github.com/o/r/pull/2',
        issueUrls: ['https://github.com/o/r/issues/1'],
      }),
      false
    );
    assert.equal(isIssueFiledTask({ status: 'completed', issueUrls: [] }), false);
    assert.equal(
      isIssueFiledTask({ status: 'failed', issueUrls: ['https://github.com/o/r/issues/1'] }),
      false
    );
    assert.equal(isIssueFiledTask({ status: 'completed' }), false);
  });

  it('labels one issue, several issues, and everything else', () => {
    assert.equal(
      taskDisplayStatusLabel({
        status: 'completed',
        issueUrls: ['https://github.com/o/r/issues/1'],
      }),
      'Issue Filed'
    );
    assert.equal(
      taskDisplayStatusLabel({
        status: 'completed',
        issueUrls: ['https://github.com/o/r/issues/1', 'https://github.com/o/r/issues/2'],
      }),
      'Issues Filed'
    );
    assert.equal(taskDisplayStatusLabel({ status: 'completed' }), statusLabel('completed'));
    assert.equal(
      taskDisplayStatusLabel({ status: 'completed', prUrl: 'https://github.com/o/r/pull/3' }),
      'Completed'
    );
  });

  it('paints the badge and dot with the iris tone the status tone owns', () => {
    const issueTone = 'border-pine-iris/40 bg-pine-iris/15 text-pine-iris';
    assert.equal(toneBadgeClass('issue'), issueTone);
    assert.equal(
      taskDisplayBadgeClass({
        status: 'completed',
        issueUrls: ['https://github.com/o/r/issues/1'],
      }),
      issueTone
    );
    assert.equal(
      taskDisplayDotTextClass({
        status: 'completed',
        issueUrls: ['https://github.com/o/r/issues/1', 'https://github.com/o/r/issues/2'],
      }),
      'text-pine-iris'
    );
    // A task without an issue deliverable keeps the plain status badge, pulse included.
    assert.equal(taskDisplayBadgeClass({ status: 'executing' }), taskStatusBadgeClass('executing'));
    assert.equal(taskDisplayDotTextClass({ status: 'failed' }), 'text-pine-love');
  });
});

describe('Frontend: GitHub link labels', () => {
  it('shortens an issue URL to its number', () => {
    assert.equal(githubIssueLabel('https://github.com/OtterBoops/agylity/issues/14'), '#14');
    assert.equal(githubIssueLabel('https://github.com/OtterBoops/agylity/issues/14?x=1'), '#14');
  });

  it('labels a pull request with its number, distinct from an issue label', () => {
    assert.equal(githubPrLabel('https://github.com/OtterBoops/agylity/pull/99'), 'PR #99');
    // A tab path appended by the browser must not become the label.
    assert.equal(githubPrLabel('https://github.com/OtterBoops/agylity/pull/99/files'), 'PR #99');
    assert.equal(githubPrLabel(''), '');
  });
});

describe('Frontend: quota reset-window helpers', () => {
  const EPOCH_ZERO = '1970-01-01T00:00:00Z';
  const NOW_MS = Date.parse('2026-11-14T12:00:00Z');

  it('reads the epoch placeholder as an unstarted window, never as a passed deadline', () => {
    assert.equal(resetWindowState(EPOCH_ZERO, NOW_MS), 'unset');
    // Every other way of saying "no deadline" lands on the same state.
    assert.equal(resetWindowState('', NOW_MS), 'unset');
    assert.equal(resetWindowState(null, NOW_MS), 'unset');
    assert.equal(resetWindowState(undefined, NOW_MS), 'unset');
    assert.equal(resetWindowState('not-a-date', NOW_MS), 'unset');

    // Both verbs describe an idle pool the same way; neither counts anything down.
    assert.equal(resetWindowLabel(EPOCH_ZERO, NOW_MS, 'Resets'), 'Starts on first use');
    assert.equal(resetWindowLabel(EPOCH_ZERO, NOW_MS, 'Refreshes'), 'Starts on first use');
    assert.equal(resetWindowLabel(EPOCH_ZERO, NOW_MS, 'Resets', 100), 'Starts on first use');
    // An exhausted pool with no deadline cannot claim it "starts on first use".
    assert.equal(resetWindowLabel(EPOCH_ZERO, NOW_MS, 'Resets', 0), 'Reset time unavailable');
    assert.equal(resetDateLabel(EPOCH_ZERO), '');
  });

  it('counts down a live deadline and phrases an expired one without stacking verbs', () => {
    const inTwoHours = new Date(NOW_MS + 2 * 3600 * 1000).toISOString();
    assert.equal(resetWindowState(inTwoHours, NOW_MS), 'counting');
    assert.equal(resetWindowLabel(inTwoHours, NOW_MS), 'Resets in 2h 0m');

    const past = new Date(NOW_MS - 60_000).toISOString();
    assert.equal(resetWindowState(past, NOW_MS), 'now');
    // The label owns the verb, so an expired window must read "Resetting now".
    assert.equal(resetWindowLabel(past, NOW_MS), 'Resetting now');
    assert.equal(resetWindowLabel(past, NOW_MS, 'Refreshes'), 'Refreshing now');
  });

  it('honors 12h and 24h timeFormat in resetDateLabel', () => {
    const sampleDate = '2026-12-20T00:49:00.000Z';
    const label12 = resetDateLabel(sampleDate, '12h');
    const label24 = resetDateLabel(sampleDate, '24h');
    assert.ok(label12.length > 0 && label24.length > 0);
    assert.match(label12, /\b(AM|PM)\b/i);
    assert.doesNotMatch(label24, /\b(AM|PM)\b/i);
  });

  it('calls a full pool whose window never opened idle instead of wasting quota', () => {
    const unstarted = quotaStatus({
      weeklyPercent: 100,
      shortTermPercent: null,
      minHeadroomPercent: 10,
      weeklyHours: 0,
      windowActive: false,
    });
    assert.equal(unstarted.text, 'Idle');
    assert.equal(unstarted.tone, 'idle');
    assert.notEqual(unstarted.text, 'Use it or lose it');

    // The same figures on a window that has started are an expiring balance.
    const expiring = quotaStatus({
      weeklyPercent: 100,
      shortTermPercent: null,
      minHeadroomPercent: 10,
      weeklyHours: 2,
      windowActive: true,
    });
    assert.equal(expiring.text, 'Use it or lose it');
    assert.equal(expiring.tone, 'urgent');
  });

  it('treats the headroom floor as a strict lower bound rather than engaging at equality', () => {
    const atFloor = quotaStatus({
      weeklyPercent: 10,
      shortTermPercent: null,
      minHeadroomPercent: 10,
      weeklyHours: 20,
      windowActive: true,
    });
    assert.equal(atFloor.tone, 'spent');
    assert.equal(atFloor.text, 'Well spent');

    const belowFloor = quotaStatus({
      weeklyPercent: 9,
      shortTermPercent: null,
      minHeadroomPercent: 10,
      weeklyHours: 20,
      windowActive: true,
    });
    assert.equal(belowFloor.tone, 'floor');
    assert.equal(belowFloor.text, 'Safety floor');

    // A short-term window sitting exactly at the floor is not in burst cooldown.
    const shortTermAtFloor = quotaStatus({
      weeklyPercent: 50,
      shortTermPercent: 10,
      minHeadroomPercent: 10,
      weeklyHours: 20,
      windowActive: true,
    });
    assert.notEqual(shortTermAtFloor.tone, 'burst');

    const shortTermBelowFloor = quotaStatus({
      weeklyPercent: 10,
      shortTermPercent: 9,
      minHeadroomPercent: 10,
      weeklyHours: 20,
      windowActive: true,
    });
    assert.equal(shortTermBelowFloor.tone, 'burst');
    assert.equal(shortTermBelowFloor.text, '5h Burst Cooldown');

    // A floor above 25% must not mislabel a pool sitting exactly at the floor as "Well spent".
    const highFloorAtBoundary = quotaStatus({
      weeklyPercent: 50,
      shortTermPercent: null,
      minHeadroomPercent: 50,
      weeklyHours: 20,
      windowActive: true,
    });
    assert.equal(highFloorAtBoundary.tone, 'ready');
    assert.equal(highFloorAtBoundary.text, 'Ready to burn');
  });
});

describe('Frontend: relative time labels', () => {
  it('formats elapsed time across minute, hour and day boundaries', () => {
    const now = Date.parse('2026-12-16T12:00:00.000Z');
    assert.equal(formatRelativeTime(null, now), '');
    assert.equal(formatRelativeTime('not-a-date', now), '');
    assert.equal(formatRelativeTime(now - 10_000, now), 'just now');
    assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5m ago');
    assert.equal(formatRelativeTime(now - 3 * 3_600_000, now), '3h ago');
    assert.equal(formatRelativeTime(now - 2 * 86_400_000, now), '2d ago');
    assert.equal(formatRelativeTime(now + 60_000, now), 'just now');
  });
});

describe('Dashboard client: runner polling', () => {
  it('surfaces a failed poll instead of reporting an empty fleet', async () => {
    const api = await importClient('../../frontend/src/api.ts');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('{"error":"boom"}', { status: 500 });

    try {
      await assert.rejects(api.getRunners(), 'a 500 must not read as "no runners registered"');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Dashboard client: config reads and auth token seeding', () => {
  it('surfaces a failed config read instead of resolving an empty config', async () => {
    const api = await importClient('../../frontend/src/api.ts');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('{"error":"boom"}', { status: 500 });

    try {
      await assert.rejects(api.getConfig(), 'a failed read must reach refreshConfig');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('consumes ?token= once so a later token update is not overwritten by the stale URL', async () => {
    const api = await importClient('../../frontend/src/api.ts');
    const storage = new Map<string, string>();
    const replaceCalls: string[] = [];
    const fakeLocation = { pathname: '/tasks', search: '?token=OLD&tab=1', hash: '#h' };
    const fakeWindow = {
      location: fakeLocation,
      history: {
        replaceState: (_state: unknown, _title: string, url: string) => {
          replaceCalls.push(url);
          const parsed = new URL(url, 'http://localhost');
          fakeLocation.pathname = parsed.pathname;
          fakeLocation.search = parsed.search;
          fakeLocation.hash = parsed.hash;
        },
      },
    };
    const globals = globalThis as any;
    const previousWindow = globals.window;
    const previousStorage = globals.localStorage;
    globals.window = fakeWindow;
    globals.localStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    };

    try {
      assert.equal(api.getAuthToken(), 'OLD');
      assert.equal(storage.get('agylity_auth_token'), 'OLD');
      assert.deepEqual(replaceCalls, ['/tasks?tab=1#h']);

      api.setAuthToken('NEW');
      assert.equal(api.getAuthToken(), 'NEW');
      assert.equal(storage.get('agylity_auth_token'), 'NEW');
    } finally {
      globals.window = previousWindow;
      globals.localStorage = previousStorage;
    }
  });
});

describe('Dashboard client: error bodies and auth failure handling', () => {
  it('surfaces the server refusal reason from an HTTP error body', async () => {
    const api = await importClient('../../frontend/src/api.ts');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          success: false,
          error: 'Pool policy disables dispatching',
          code: 'OVERAGE_PROTECTION_TRIGGERED',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );

    try {
      await assert.rejects(
        () => api.triggerDispatch({ repositoryId: 'agylity', prompt: 'x', cascade: [] }),
        (err: any) => err?.message === 'Pool policy disables dispatching'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('does not lock the dashboard on an upstream AUTH_REQUIRED 401', async () => {
    const api = await importClient('../../frontend/src/api.ts');
    const originalFetch = globalThis.fetch;
    const events: string[] = [];
    const globals = globalThis as any;
    const previousWindow = globals.window;
    globals.window = { dispatchEvent: (event: { type: string }) => events.push(event.type) };

    try {
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: 'Auth required', code: 'AUTH_REQUIRED' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      await assert.rejects(() => api.getQuota());
      assert.deepEqual(events, []);

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: 'Invalid token' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      await assert.rejects(() => api.getQuota());
      assert.deepEqual(events, ['agylity:unauthorized']);
    } finally {
      globalThis.fetch = originalFetch;
      globals.window = previousWindow;
    }
  });
});

describe('Frontend: model id normalisation', () => {
  it('prefers an exact or longest catalog id so the Argon orchestrator route survives', async () => {
    const fields = await importClient('../../frontend/src/config/fields.ts');
    assert.equal(
      fields.normalizeModelId('gemini-pro-orchestrator-argon'),
      'gemini-pro-orchestrator-argon'
    );
    assert.equal(
      fields.normalizeModelId('gemini-4-argon-xhigh', [{ id: 'gemini-4-argon' }]),
      'gemini-4-argon'
    );
    assert.equal(
      fields.normalizeModelId('gemini-pro-orchestrator-argon', [
        { id: 'gemini-pro-orchestrator' },
        { id: 'gemini-pro-orchestrator-argon' },
      ]),
      'gemini-pro-orchestrator-argon'
    );
  });
});
