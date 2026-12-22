import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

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

const frontendSource = (path: string): string =>
  readFileSync(new URL(`../../frontend/src/${path}`, import.meta.url), 'utf8');

const frontendSourceDir = (dir: string): string =>
  readdirSync(new URL(`../../frontend/src/${dir}`, import.meta.url))
    .filter((entry) => /\.(ts|tsx)$/.test(entry))
    .sort()
    .map((entry) =>
      readFileSync(new URL(`../../frontend/src/${dir}/${entry}`, import.meta.url), 'utf8')
    )
    .join('\n');

const tasksViewSource = [
  frontendSource('components/TasksView.tsx'),
  frontendSourceDir('components/tasks/view'),
].join('\n');
const verdictBarSource = frontendSource('components/VerdictBar.tsx');
const sidebarSource = [
  frontendSource('components/Sidebar.tsx'),
  frontendSourceDir('components/sidebar'),
].join('\n');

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
    assert.equal(githubIssueLabel('https://github.com/OtterBoops/agylity/issues/14'), '#14');
    assert.equal(githubIssueLabel('https://github.com/OtterBoops/agylity/issues/14?x=1'), '#14');
  });

  it('labels a pull request with its number, distinct from an issue label', () => {
    assert.equal(githubPrLabel('https://github.com/OtterBoops/agylity/pull/99'), 'PR #99');
    assert.equal(githubPrLabel('https://github.com/OtterBoops/agylity/pull/99/files'), 'PR #99');
    assert.equal(githubPrLabel(''), '');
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

describe('Frontend hardening: VerdictBar source contracts', () => {
  it('normalizes cached and polled forecasts before rendering gates and warnings', () => {
    assert.match(verdictBarSource, /readForecastCache\(\)/);
    assert.match(verdictBarSource, /normalizeDispatchForecast\(next\)/);
  });
});

describe('Frontend hardening: Sidebar source contracts', () => {
  it('retries a failed health fetch instead of locking build provenance to dev', () => {
    assert.match(sidebarSource, /health\.status === 'error'/);
    assert.match(sidebarSource, /retryTimer = setTimeout\(loadBuild, delay\)/);
    assert.match(sidebarSource, /clearTimeout\(retryTimer\)/);
  });

  it('highlights Overview on both / and /overview', () => {
    assert.match(sidebarSource, /currentPath === '\/' \|\| currentPath === '\/overview'/);
  });
});

describe('Frontend hardening: TasksView source contracts', () => {
  it('resolves ?id only after the initial lists settle and fetches past-page tasks', () => {
    assert.match(
      tasksViewSource,
      /if \(!executionsInitialLoaded \|\| !routinesInitialLoaded \|\| !backlogInitialLoaded\) return;/
    );
    assert.match(tasksViewSource, /lastSearchRoute\.current !== routeUrl/);
    assert.match(tasksViewSource, /void getTask\(targetId\)/);
  });

  it('guards routine toggles, prunes selections, and caps loaded rows', () => {
    assert.match(
      tasksViewSource,
      /if \(pendingRoutineToggles\.current\.has\(routine\.id\)\) return;/
    );
    assert.match(tasksViewSource, /lastPruneSearch\.current !== searchTerm/);
    assert.match(tasksViewSource, /const MAX_VISIBLE_TASKS = 500;/);
    assert.match(tasksViewSource, /Math\.min\(\s*MAX_VISIBLE_TASKS/);
  });

  it('routes Active Run and inspector aborts through requestAbort confirmation', () => {
    assert.doesNotMatch(tasksViewSource, /onAbort=\{handleCancelTask\}/);
    const abortBindings = tasksViewSource.match(/onAbort=\{requestAbort\}/g) ?? [];
    assert.equal(abortBindings.length >= 4, true);
  });

  it('refetches or clears a stale inspector task and closes it on retry', () => {
    assert.match(tasksViewSource, /void getTask\(current\.id\)/);
    assert.match(tasksViewSource, /prev\?\.id === current\.id \? null : prev/);
    assert.match(
      tasksViewSource,
      /closeInspector\(\);\n\s*showNotification\('success', `Task re-queued`\)/
    );
  });
});

describe('Frontend hardening: ModalDialog source contracts', () => {
  const modalDialogSource = frontendSource('components/ModalDialog.tsx');

  it('unmounts content while closed and closes an open dialog in effect cleanup', () => {
    assert.match(modalDialogSource, /if \(!isOpen\) return null;/);
    assert.match(modalDialogSource, /if \(!dialog\.open\) dialog\.showModal\(\);/);
    assert.match(
      modalDialogSource,
      /return \(\) => \{\s*if \(dialog\.open\) dialog\.close\(\);\s*\};/
    );
    assert.match(modalDialogSource, /onClick=\{dialogBackdropClickHandler\(dialogRef, onClose\)\}/);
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

describe('Frontend hardening: Router children and settings path prop', () => {
  const appSource = frontendSource('app.tsx');
  const routerStart = appSource.indexOf('<Router');
  const routerEnd = appSource.indexOf('</Router>');
  const routerBlock =
    routerStart >= 0 && routerEnd > routerStart ? appSource.slice(routerStart, routerEnd) : '';
  const childTags = [...routerBlock.matchAll(/<([A-Z][A-Za-z0-9]*)\b([\s\S]*?)\/>/g)];

  it('gives every Router child a path or the default route', () => {
    assert.equal(childTags.length >= 1, true);
    for (const [, name, attrs] of childTags) {
      assert.match(
        attrs ?? '',
        /(^|\s)path\s*=|(^|\s)default(\s|=|\/|$)/,
        `${name ?? 'component'} must declare path or default`
      );
    }
  });

  it('passes path={path} to UnifiedSettingsView and keeps NotFoundView as default', () => {
    const unified = childTags.find(([, name]) => name === 'UnifiedSettingsView');
    assert.ok(unified);
    assert.match(unified[2] ?? '', /path=\{path\}/);

    const notFound = childTags.find(([, name]) => name === 'NotFoundView');
    assert.ok(notFound);
    assert.match(notFound[2] ?? '', /(^|\s)default(\s|=|\/|$)/);
  });

  it('declares the path prop on UnifiedSettingsView', () => {
    assert.match(frontendSource('views/settings/UnifiedSettingsView.tsx'), /path\?: string;/);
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

  it('prunes hidden selections and keeps the toolbar out of the tree when empty', () => {
    assert.match(tasksViewSource, /pruneSelection\(prev, visibleIds\)/);
    assert.match(tasksViewSource, /lastPruneSearch\.current !== searchTerm/);
    const bulkActionBarSource = frontendSource('components/BulkActionBar.tsx');
    assert.match(bulkActionBarSource, /if \(selectedCount <= 0\) return null;/);
    assert.doesNotMatch(bulkActionBarSource, /inert=\{!open\}/);
  });
});

describe('Frontend hardening: task deep-link timing and numeric ids', () => {
  const inspectionSource = frontendSource('components/tasks/view/useTaskInspection.ts');
  const initialLoadGuard =
    'if (!executionsInitialLoaded || !routinesInitialLoaded || !backlogInitialLoaded) return;';
  const searchReadIndex = inspectionSource.indexOf(
    "new URLSearchParams(window.location.search).get('id')"
  );
  const guardIndex = inspectionSource.indexOf(initialLoadGuard, Math.max(0, searchReadIndex));
  const getTaskIndex = inspectionSource.indexOf('void getTask(targetId)', Math.max(0, guardIndex));
  const errorToastIndex = inspectionSource.indexOf(
    "'The requested task or schedule was deleted or not found.'",
    Math.max(0, guardIndex)
  );

  it('waits for every initial list before resolving ?id and fails only after fetching', () => {
    assert.match(
      inspectionSource,
      /if \(!executionsInitialLoaded \|\| !routinesInitialLoaded \|\| !backlogInitialLoaded\) return;/
    );
    assert.ok(searchReadIndex >= 0);
    assert.ok(guardIndex > searchReadIndex);
    assert.ok(getTaskIndex > guardIndex);
    assert.ok(errorToastIndex > guardIndex);
  });

  it('matches numeric task numbers and resolves routines and backlog through the composer', () => {
    assert.match(inspectionSource, /numericId/);
    assert.match(inspectionSource, /taskNumber === numericId/);
    assert.match(inspectionSource, /getTasks\(\{ taskNumber: numericId, limit: 1 \}\)/);

    const routineComposerIndex = inspectionSource.indexOf(
      'onOpenComposer?.({ routine',
      Math.max(0, guardIndex)
    );
    const backlogComposerIndex = inspectionSource.indexOf(
      'onOpenComposer?.({ backlog',
      Math.max(0, guardIndex)
    );
    assert.ok(guardIndex >= 0);
    assert.ok(routineComposerIndex > guardIndex && routineComposerIndex < getTaskIndex);
    assert.ok(backlogComposerIndex > guardIndex && backlogComposerIndex < getTaskIndex);
  });
});
