import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Bundler-resolution sources stay runtime-only here; the client's tsc still type-checks them.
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
const dialogUtils = await importClient('../../frontend/src/utils/dialog.ts');

interface Bounds {
  top: number;
  left: number;
  height: number;
  width: number;
}

interface FakeDialog {
  getBoundingClientRect: () => Bounds;
}

interface ClickEventLike {
  target: unknown;
  clientX: number;
  clientY: number;
  detail?: number;
}

type BackdropClickHandler = (
  ref: { current: FakeDialog | null },
  onOutside: () => void
) => (event: ClickEventLike) => void;

const dialogBackdropClickHandler = dialogUtils.dialogBackdropClickHandler as BackdropClickHandler;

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
const stripGhTitlePrefix = executionRow.stripGhTitlePrefix as (text: string) => string;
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

const quotaStore = await importClient('../../frontend/src/state/quotaStore.ts');
const normalizeDispatchForecast = quotaStore.normalizeDispatchForecast as (raw: unknown) => any;
const readForecastCache = quotaStore.readForecastCache as () => any;
const FORECAST_CACHE_KEY = quotaStore.FORECAST_CACHE_KEY as string;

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
    assert.equal(taskDisplayBadgeClass({ status: 'executing' }), taskStatusBadgeClass('executing'));
    assert.equal(taskDisplayDotTextClass({ status: 'failed' }), 'text-pine-love');
  });
});

describe('Frontend: GitHub link labels', () => {
  it('shortens an issue URL to its number', () => {
    assert.equal(githubIssueLabel('https://github.com/OtterBoops/agylity/issues/14'), 'IS #14');
    assert.equal(githubIssueLabel('https://github.com/OtterBoops/agylity/issues/14?x=1'), 'IS #14');
  });

  it('labels a pull request with its number, distinct from an issue label', () => {
    assert.equal(githubPrLabel('https://github.com/OtterBoops/agylity/pull/99'), 'PR #99');
    assert.equal(githubPrLabel('https://github.com/OtterBoops/agylity/pull/99/files'), 'PR #99');
    assert.equal(githubPrLabel(''), '');
  });

  it('strips [GH #N] prefixes cleanly so callers can fall back when empty', () => {
    assert.equal(stripGhTitlePrefix('[GH #42] Fix header'), 'Fix header');
    assert.equal(stripGhTitlePrefix('[gh #7]   Lowercase prefix'), 'Lowercase prefix');
    assert.equal(stripGhTitlePrefix('[GH #12]   ').trim(), '');
    assert.equal(stripGhTitlePrefix('Regular task title'), 'Regular task title');
  });
});

describe('Frontend: quota reset-window helpers', () => {
  const EPOCH_ZERO = '1970-01-01T00:00:00Z';
  const NOW_MS = Date.parse('2026-11-14T12:00:00Z');

  it('reads the epoch placeholder as an unstarted window, never as a passed deadline', () => {
    assert.equal(resetWindowState(EPOCH_ZERO, NOW_MS), 'unset');
    assert.equal(resetWindowState('', NOW_MS), 'unset');
    assert.equal(resetWindowState(null, NOW_MS), 'unset');
    assert.equal(resetWindowState(undefined, NOW_MS), 'unset');
    assert.equal(resetWindowState('not-a-date', NOW_MS), 'unset');

    assert.equal(resetWindowLabel(EPOCH_ZERO, NOW_MS, 'Resets'), 'Starts on first use');
    assert.equal(resetWindowLabel(EPOCH_ZERO, NOW_MS, 'Refreshes'), 'Starts on first use');
    assert.equal(resetWindowLabel(EPOCH_ZERO, NOW_MS, 'Resets', 100), 'Starts on first use');
    assert.equal(resetWindowLabel(EPOCH_ZERO, NOW_MS, 'Resets', 0), 'Reset time unavailable');
    assert.equal(resetDateLabel(EPOCH_ZERO), '');
  });

  it('counts down a live deadline and phrases an expired one without stacking verbs', () => {
    const inTwoHours = new Date(NOW_MS + 2 * 3600 * 1000).toISOString();
    assert.equal(resetWindowState(inTwoHours, NOW_MS), 'counting');
    assert.equal(resetWindowLabel(inTwoHours, NOW_MS), 'Resets in 2h 0m');

    const past = new Date(NOW_MS - 60_000).toISOString();
    assert.equal(resetWindowState(past, NOW_MS), 'now');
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

    const highFloorAtBoundary = quotaStatus({
      weeklyPercent: 50,
      shortTermPercent: null,
      minHeadroomPercent: 50,
      weeklyHours: 20,
      windowActive: true,
    });
    assert.equal(highFloorAtBoundary.tone, 'ready');
    assert.equal(highFloorAtBoundary.text, 'Available');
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

describe('Frontend hardening: forecast cache normalization', () => {
  it('rejects non-object cache payloads', () => {
    assert.equal(normalizeDispatchForecast(null), null);
    assert.equal(normalizeDispatchForecast('stale'), null);
    assert.equal(normalizeDispatchForecast([]), null);
  });

  it('defaults missing malformed gates and warnings safely', () => {
    const normalized = normalizeDispatchForecast({
      headline: 'Held',
      gates: { manual: { status: 'holding' }, backlog: null },
      warnings: 'not-an-array',
      tone: 'bogus',
      overageAllowed: 'yes',
    });
    assert.equal(normalized.headline, 'Held');
    assert.deepEqual(normalized.gates.manual, {
      status: 'holding',
      reason: 'Forecast gate detail unavailable.',
    });
    assert.deepEqual(normalized.gates.backlog, {
      status: 'off',
      reason: 'Forecast gate data unavailable.',
    });
    assert.deepEqual(normalized.gates.routines, {
      status: 'off',
      reason: 'Forecast gate data unavailable.',
    });
    assert.deepEqual(normalized.warnings, []);
    assert.equal(normalized.tone, 'off');
    assert.equal(normalized.overageAllowed, false);
  });

  it('keeps valid gate, warning and pool fields and drops non-string warnings', () => {
    const normalized = normalizeDispatchForecast({
      evaluatedAt: '2026-12-22T10:00:00.000Z',
      headline: 'Ready',
      state: 'armed',
      tone: 'ready',
      pool: 'gemini',
      gates: {
        manual: { status: 'ready', reason: 'Manual dispatch allowed' },
        backlog: { status: 'blocked', reason: 'No pending backlog' },
        routines: { status: 'off', reason: 'Routines disabled' },
      },
      overageAllowed: true,
      warnings: ['auth required', 42, '0 runners online'],
    });
    assert.equal(normalized.state, 'armed');
    assert.equal(normalized.tone, 'ready');
    assert.equal(normalized.pool, 'gemini');
    assert.deepEqual(normalized.gates.manual, {
      status: 'ready',
      reason: 'Manual dispatch allowed',
    });
    assert.deepEqual(normalized.warnings, ['auth required', '0 runners online']);
    assert.equal(normalized.overageAllowed, true);
  });

  it('normalizes a malformed cached forecast and returns null for broken JSON', () => {
    const previousStorage = globals.localStorage;
    const store = new Map<string, string>();
    globals.localStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    };
    try {
      store.set(
        FORECAST_CACHE_KEY,
        JSON.stringify({ headline: 'Cached', gates: null, warnings: 'oops' })
      );
      const cached = readForecastCache();
      assert.equal(cached?.headline, 'Cached');
      assert.deepEqual(cached?.warnings, []);
      assert.equal(cached?.gates.manual.status, 'off');

      store.set(FORECAST_CACHE_KEY, '"not-an-object"');
      assert.equal(readForecastCache(), null);

      store.set(FORECAST_CACHE_KEY, '{broken');
      assert.equal(readForecastCache(), null);
    } finally {
      if (previousStorage === undefined) delete globals.localStorage;
      else globals.localStorage = previousStorage;
    }
  });
});

describe('Frontend hardening: dialog backdrop clicks', () => {
  const makeDialog = (): FakeDialog => ({
    getBoundingClientRect: () => ({ top: 100, left: 100, height: 200, width: 300 }),
  });
  const click = (
    target: unknown,
    clientX: number,
    clientY: number,
    detail = 1
  ): ClickEventLike => ({ target, clientX, clientY, detail });

  it('ignores clicks inside the dialog rect and closes on backdrop clicks', () => {
    let outside = 0;
    const dialog = makeDialog();
    const handler = dialogBackdropClickHandler({ current: dialog }, () => {
      outside += 1;
    });

    handler(click(dialog, 200, 200));
    assert.equal(outside, 0);

    handler(click(dialog, 50, 50));
    assert.equal(outside, 1);
  });

  it('ignores clicks bubbling from content inside the dialog', () => {
    let outside = 0;
    const dialog = makeDialog();
    const child = { tagName: 'BUTTON' };
    const handler = dialogBackdropClickHandler({ current: dialog }, () => {
      outside += 1;
    });

    handler(click(child, 50, 50));
    assert.equal(outside, 0);
  });

  it('treats a missing dialog ref as a no-op', () => {
    let outside = 0;
    const handler = dialogBackdropClickHandler({ current: null }, () => {
      outside += 1;
    });

    handler(click({}, 50, 50));
    assert.equal(outside, 0);
  });

  it('closes on a keyboard-dispatched click targeting the dialog itself', () => {
    let outside = 0;
    const dialog = makeDialog();
    const handler = dialogBackdropClickHandler({ current: dialog }, () => {
      outside += 1;
    });

    handler(click(dialog, 50, 50, 0));
    assert.equal(outside, 1);
  });
});

describe('Frontend hardening: bulk action selection pruning', () => {
  it('keeps only visible ids and clears when nothing is visible', async () => {
    const selection = await importClient('../../frontend/src/components/tasks/view/selection.ts');
    const pruneSelection = selection.pruneSelection as (
      prev: Set<string>,
      visibleIds: Set<string>
    ) => Set<string>;

    const kept = pruneSelection(new Set(['a', 'b']), new Set(['b', 'c']));
    assert.deepEqual([...kept].sort(), ['b']);
    assert.equal(pruneSelection(new Set(['a']), new Set()).size, 0);
  });
});

describe('Frontend: single GitHub issue import', () => {
  it('parses positive integers with or without a leading # and rejects invalid input', async () => {
    const form = await importClient('../../frontend/src/components/tasks/view/PullIssuesModal.tsx');
    const parse = form.parseIssueNumberInput as (raw: string) => number | null;

    assert.equal(parse('42'), 42);
    assert.equal(parse(' #123 '), 123);
    assert.equal(parse('0'), null);
    assert.equal(parse('-3'), null);
    assert.equal(parse('12.5'), null);
    assert.equal(parse('abc'), null);
    assert.equal(parse(''), null);
  });

  it('maps a 409 alreadyExists conflict to a structured result and throws other errors', async () => {
    const api = await importClient('../../frontend/src/api.ts');
    const originalFetch = globalThis.fetch;
    const existingItem = {
      id: 'b-1',
      taskNumber: 1,
      title: '[GH #42] Existing',
      prompt: 'body',
      repositoryId: 'repo-one',
      cascade: [],
      autoCreatePr: true,
      priorityOrder: 0,
      status: 'pending',
      attemptCount: 0,
      maxAttempts: 2,
      blockedBy: [],
      createdAt: '2026-12-28T00:00:00Z',
      updatedAt: '2026-12-28T00:00:00Z',
    };

    try {
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            imported: false,
            alreadyExists: true,
            error: 'Issue #42 is already in the backlog',
            item: existingItem,
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );

      const dup = await api.importBacklogIssue('repo-one', 42);
      assert.equal(dup.imported, false);
      assert.equal(dup.alreadyExists, true);
      assert.equal(dup.item.id, 'b-1');

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: 'Issue #99 is closed and cannot be imported' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        });

      await assert.rejects(
        () => api.importBacklogIssue('repo-one', 99),
        (err: any) => err?.message === 'Issue #99 is closed and cannot be imported'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Frontend: routine templates', () => {
  it('defines valid, unique, bounded starter routine templates', async () => {
    const contracts = await import('../../src/shared/contracts.js');
    const mod = await importClient('../../frontend/src/config/routineTemplates.ts');
    const templates = mod.ROUTINE_TEMPLATES as Array<{
      id: string;
      title: string;
      summary: string;
      prompt: string;
      prPolicy: string;
      prMode: string;
      triggerMode: string;
      triggerBeforeResetHours?: number;
      minHeadroomPercent: number;
    }>;

    assert.equal(templates.length, 5);
    const ids = new Set<string>();
    const validPolicies = new Set<string>(contracts.PR_POLICY_VALUES);
    const validPrModes = new Set<string>(contracts.ROUTINE_PR_MODE_VALUES);
    const validTriggerModes = new Set<string>(contracts.ROUTINE_TRIGGER_MODE_VALUES);

    for (const template of templates) {
      assert.ok(template.id.trim().length > 0, 'template id must be non-empty');
      assert.equal(ids.has(template.id), false, `duplicate template id: ${template.id}`);
      ids.add(template.id);

      assert.ok(template.title.trim().length > 0, `${template.id}: title required`);
      assert.ok(template.summary.trim().length > 0, `${template.id}: summary required`);
      assert.ok(template.prompt.trim().length > 0, `${template.id}: prompt required`);

      for (const text of [template.id, template.title, template.summary, template.prompt]) {
        assert.equal(text.includes('\u2014'), false, `${template.id}: em dash not allowed`);
      }

      assert.ok(
        validPolicies.has(template.prPolicy),
        `${template.id}: invalid prPolicy ${template.prPolicy}`
      );
      assert.ok(
        validPrModes.has(template.prMode),
        `${template.id}: invalid prMode ${template.prMode}`
      );
      assert.ok(
        validTriggerModes.has(template.triggerMode),
        `${template.id}: invalid triggerMode ${template.triggerMode}`
      );

      assert.ok(
        Number.isInteger(template.minHeadroomPercent) &&
          template.minHeadroomPercent >= 1 &&
          template.minHeadroomPercent <= 90,
        `${template.id}: minHeadroomPercent out of bounds`
      );

      if (template.triggerMode === 'pre_reset') {
        assert.ok(
          typeof template.triggerBeforeResetHours === 'number' &&
            Number.isInteger(template.triggerBeforeResetHours) &&
            template.triggerBeforeResetHours >= 1 &&
            template.triggerBeforeResetHours <= 24,
          `${template.id}: triggerBeforeResetHours must be 1..24 for pre_reset`
        );
      } else {
        assert.equal(
          template.triggerBeforeResetHours,
          undefined,
          `${template.id}: triggerBeforeResetHours should be omitted for on_reset`
        );
      }
    }
  });
});
