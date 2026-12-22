import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

/*
 * The dashboard is compiled with bundler module resolution, so its sources cannot join this
 * NodeNext program: a computed specifier keeps these imports runtime-only while still exercising
 * the real client modules.
 */
const importClient = (specifier: string): Promise<Record<string, any>> => import(specifier);

const globals = globalThis as any;
if (!globals.window) {
  globals.window = {
    location: { origin: 'http://127.0.0.1:59999', pathname: '/', search: '', hash: '' },
    history: { replaceState: () => {} },
    dispatchEvent: () => {},
  };
}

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

  it('lets the headline wrap instead of truncating with a title tooltip', () => {
    assert.doesNotMatch(verdictBarSource, /title=\{headline\}/);
    assert.doesNotMatch(verdictBarSource, /truncate text-pine-text/);
    assert.match(verdictBarSource, /wrap-break-word text-pine-text/);
  });

  it('derives and resets the open detail when its chip disappears', () => {
    assert.match(
      verdictBarSource,
      /const openDetailKey = detailAvailable\(openDetail\) \? openDetail : null;/
    );
    assert.match(verdictBarSource, /setOpenDetail\(null\)/);
  });
});

describe('Frontend hardening: Sidebar source contracts', () => {
  it('keeps the rail handle above content and drops click blur', () => {
    assert.match(sidebarSource, /absolute top-1\/2 right-0 z-20 hidden h-14/);
    assert.doesNotMatch(sidebarSource, /\.blur\(\)/);
    assert.match(sidebarSource, /onClick=\{toggleCollapse\}/);
  });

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
  it('pauses only backlog-tier origins and aborts live runs independently', () => {
    assert.match(
      tasksViewSource,
      /const backlogRuns = live\.filter\(\(task\) => task\.tier === 'backlog' && task\.originId\);/
    );
    assert.match(
      tasksViewSource,
      /task\.tier !== 'backlog' \|\| !task\.originId \|\| pausedOrigins\.has\(task\.originId\)/
    );
  });

  it('uses ref-managed highlight timers and resolves mobile card ids', () => {
    assert.match(tasksViewSource, /const taskCardElement = \(taskId: string\)/);
    assert.match(tasksViewSource, /task-row-card-\$\{taskId\}/);
    assert.match(tasksViewSource, /highlightTimer\.current = setTimeout/);
    assert.match(tasksViewSource, /clearTimeout\(highlightTimer\.current\)/);
    assert.doesNotMatch(
      tasksViewSource,
      /const timer = setTimeout\(\(\) => setHighlightedId\(null\)/
    );
  });

  it('resolves ?id only after the initial lists settle and fetches past-page tasks', () => {
    assert.match(
      tasksViewSource,
      /if \(!executionsInitialLoaded \|\| !routinesInitialLoaded \|\| !backlogInitialLoaded\) return;/
    );
    assert.match(tasksViewSource, /lastSearchRoute\.current !== routeUrl/);
    assert.match(tasksViewSource, /void getTask\(targetId\)/);
  });

  it('renders only one responsive task layout at a time', () => {
    assert.match(tasksViewSource, /const \[desktopLayout, setDesktopLayout\]/);
    assert.match(tasksViewSource, /\{desktopLayout \? \(/);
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
