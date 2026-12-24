import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ky from 'ky';
import { makeTempDir, createMemorySink } from '../e2e/harness/index.js';
import { ConfigStore } from '../../src/config/store.js';
import { startWebServer, closeWebServer } from '../../src/web/server.js';
import {
  baseModelId,
  effortSuffixOf,
  groupAgyModels,
  parseAgyModelsOutput,
  DynamicModelCatalog,
} from '../../src/coordinator/catalog.js';
import {
  CANONICAL_AGY_MODELS,
  DEFAULT_MODEL_BY_POOL_GROUP,
  isOrchestratorModelId,
  modelSupportsEffort,
  resolveReasoningEffortForModel,
  annotateModelsWithQuota,
  calculateEffectiveHeadroomPercent,
} from '../../src/coordinator/models.js';
import type { AgyModelCatalogEntry } from '../../src/shared/models.js';
import type { QuotaSnapshot } from '../../src/sentry/models.js';
import { createLogger } from '../../src/logs/logger.js';

const jsonEnvelope = (models: Array<{ id: string; label?: string; disabled?: boolean }>): string =>
  JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    command: { name: 'models', data: { models } },
  });

// Shape captured from a real `agy --output-format json models` run.
const LIVE_MODELS = [
  { id: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)' },
  { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
  { id: 'gemini-4-argon-low', label: 'Gemini 4 Argon (Low)' },
  { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
  { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)' },
  { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
  { id: 'gemini-helium-low', label: 'Gemini Helium (Low)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
  { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
  { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
];

describe('Dynamic Model Catalog: agy models parsing, grouping & pool attribution', () => {
  describe('1. Suffix parsing', () => {
    it('strips an effort suffix without mangling a dotted model version', () => {
      assert.equal(baseModelId('gemini-4-hydrogen-xhigh'), 'gemini-4-hydrogen');
      assert.equal(baseModelId('gemini-3.8-flash-medium'), 'gemini-3.8-flash');
      assert.equal(baseModelId('claude-opus-5-5-low'), 'claude-opus-5-5');
      assert.equal(baseModelId('gpt-oss-120b-medium'), 'gpt-oss-120b');
      assert.equal(baseModelId('gemini-4-argon'), 'gemini-4-argon');
    });

    it('reads xhigh as its own suffix, not as high', () => {
      assert.equal(effortSuffixOf('gemini-4-hydrogen-xhigh'), 'xhigh');
      assert.equal(effortSuffixOf('gemini-4-hydrogen-high'), 'high');
      assert.equal(effortSuffixOf('gemini-4-hydrogen'), undefined);
    });
  });

  describe('2. Output parsing', () => {
    it('reads the command.data.models envelope, ignoring a leading status banner', () => {
      const stdout = `Fetching available models...\n${jsonEnvelope(LIVE_MODELS)}`;
      const parsed = parseAgyModelsOutput(stdout);
      assert.equal(parsed.length, LIVE_MODELS.length);
      assert.equal(parsed[0]?.id, 'gemini-4-argon-medium');
    });

    it('accepts a bare models array and drops entries without an id', () => {
      const parsed = parseAgyModelsOutput(
        JSON.stringify({ models: [{ id: 'gemini-4-argon-high' }, { label: 'no id' }, {}] })
      );
      assert.deepEqual(parsed, [{ id: 'gemini-4-argon-high', label: undefined }]);
    });

    it('drops a model the CLI marks disabled instead of offering it for dispatch', () => {
      const parsed = parseAgyModelsOutput(
        jsonEnvelope([
          { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
          { id: 'gemini-4-carbon-disabled', label: 'Gemini 4 Carbon', disabled: true },
        ])
      );
      assert.deepEqual(parsed, [{ id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' }]);
    });

    it('returns an empty list for unparsable output instead of throwing', () => {
      assert.deepEqual(parseAgyModelsOutput('not json at all'), []);
      assert.deepEqual(parseAgyModelsOutput(''), []);
    });
  });

  describe('3. Grouping by base model id', () => {
    const grouped = groupAgyModels(LIVE_MODELS);
    const byId = new Map(grouped.models.map((m) => [m.id, m]));

    it('collapses effort variants into one entry per base model', () => {
      assert.deepEqual(grouped.models.map((m) => m.id).sort(), [
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'gemini-3.8-flash',
        'gemini-4-argon',
        'gemini-4-hydrogen',
        'gemini-helium',
        'gpt-oss-120b',
      ]);
    });

    it('derives a display label without the effort qualifier', () => {
      assert.equal(byId.get('gemini-4-hydrogen')?.label, 'Gemini 4 Hydrogen');
      assert.equal(byId.get('gemini-3.8-flash')?.label, 'Gemini 3.8 Flash');
    });

    it('derives supportedEfforts from the advertised suffixes, including xhigh', () => {
      assert.deepEqual(byId.get('gemini-4-hydrogen')?.supportedEfforts, [
        'low',
        'medium',
        'high',
        'xhigh',
      ]);
      assert.deepEqual(byId.get('gemini-3.8-flash')?.supportedEfforts, ['low', 'medium', 'high']);
      assert.deepEqual(byId.get('gpt-oss-120b')?.supportedEfforts, ['medium']);
    });

    it("preserves a known model's declared default effort through the live catalog", () => {
      assert.equal(byId.get('gemini-4-argon')?.defaultEffort, 'high');
      assert.equal(byId.get('claude-sonnet-5-5')?.defaultEffort, 'high');
      assert.equal(byId.get('gemini-3.8-flash')?.defaultEffort, 'medium');
    });

    it('defaults a model this build has never seen to medium', () => {
      assert.equal(byId.get('gemini-4-hydrogen')?.defaultEffort, 'medium');
      assert.equal(byId.get('gpt-oss-120b')?.defaultEffort, 'medium');
    });

    it('names gemini-helium the merged gemini pool default', () => {
      const geminiDefaults = grouped.models.filter(
        (m) => m.poolGroup === 'gemini' && m.defaultForGroup
      );
      assert.deepEqual(
        geminiDefaults.map((m) => m.id),
        ['gemini-helium']
      );
      assert.equal(DEFAULT_MODEL_BY_POOL_GROUP['gemini'], 'gemini-helium');
    });

    it('keeps every Gemini codename inside the one gemini pool group', () => {
      for (const model of grouped.models) {
        if (!model.id.startsWith('gemini-')) continue;
        assert.equal(model.poolGroup, 'gemini', `${model.id} must bill the merged gemini pool`);
      }
      assert.ok(grouped.models.every((m) => m.poolGroup === 'gemini' || m.poolGroup === 'claude'));
    });

    it('confines xhigh to models that advertise it', () => {
      for (const m of grouped.models) {
        if (m.id === 'gemini-helium' || m.id === 'gemini-4-hydrogen') continue;
        assert.ok(
          !m.supportedEfforts?.includes('xhigh'),
          `${m.id} must not offer xhigh without advertising it`
        );
      }
    });
  });

  describe('bundled catalog covers orchestrator routes', () => {
    it('lists all three orchestrator routes, split only by pool id, with no effort support', () => {
      const routes = CANONICAL_AGY_MODELS.filter((m) => isOrchestratorModelId(m.id));
      assert.deepEqual(routes.map((m) => m.id).sort(), [
        'gemini-pro-orchestrator',
        'gemini-pro-orchestrator-argon',
        'gemini-pro-orchestrator-neon',
      ]);
      for (const route of routes) {
        assert.deepEqual(route.supportedEfforts, [], `${route.id} takes no --effort`);
        assert.equal(modelSupportsEffort(route.id, route.supportedEfforts), false);
        // One merged gemini pool now bills all three routes; only the route id tells them apart.
        assert.equal(route.poolGroup, 'gemini');
      }
    });

    it('never picks a route as a group default when the listing lacks the default model', () => {
      const grouped = groupAgyModels(
        parseAgyModelsOutput(
          jsonEnvelope([
            { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
            { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
          ])
        )
      );
      const defaults = grouped.models.filter((m) => m.poolGroup === 'gemini' && m.defaultForGroup);
      assert.deepEqual(
        defaults.map((m) => m.id),
        ['gemini-3.8-flash']
      );
    });
  });

  describe('4. Pool group resolution for new codenames', () => {
    it('groups Gemini 4 Carbon with the merged gemini pool and bundles it', () => {
      const grouped = groupAgyModels(
        parseAgyModelsOutput(
          jsonEnvelope([
            { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
            { id: 'gemini-4-carbon-disabled', label: 'Gemini 4 Carbon', disabled: true },
          ])
        )
      );

      assert.deepEqual(
        grouped.models.map((m) => m.id),
        ['gemini-4-carbon']
      );
      assert.equal(grouped.models[0]?.poolGroup, 'gemini');

      const bundled = CANONICAL_AGY_MODELS.find((m) => m.id === 'gemini-4-carbon');
      assert.equal(bundled?.poolGroup, 'gemini');
      assert.equal(bundled?.defaultEffort, 'high');
      assert.deepEqual(bundled?.supportedEfforts, ['low', 'medium', 'high']);
      assert.ok(!bundled?.defaultForGroup, 'Carbon must not claim the group default');
    });

    it('groups Gemini 4 Neon and Orchestrator (Neon) with the gemini pool', () => {
      const grouped = groupAgyModels([
        { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
        { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
        { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
      ]);

      const neon = grouped.models.find((m) => m.id === 'gemini-4-neon');
      const orch = grouped.models.find((m) => m.id === 'gemini-pro-orchestrator-neon');
      assert.equal(neon?.poolGroup, 'gemini');
      assert.deepEqual(neon?.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
      assert.equal(orch?.poolGroup, 'gemini');
      assert.deepEqual(orch?.supportedEfforts, []);
      assert.deepEqual(grouped.unattributed, []);
      assert.equal(resolveReasoningEffortForModel('gemini-4-neon', 'xhigh'), 'xhigh');
    });

    it('reports a pool-less codename as unattributed rather than guessing', () => {
      const grouped = groupAgyModels([
        { id: 'gemini-4-hydrogen-high' },
        { id: 'totally-unknown-model-high' },
      ]);
      assert.deepEqual(grouped.unattributed, ['totally-unknown-model']);
      assert.deepEqual(
        grouped.models.map((m) => m.id),
        ['gemini-4-hydrogen']
      );
    });

    it('keeps no pool-less entry in the catalog, so dispatch eligibility fails closed', () => {
      const grouped = groupAgyModels([{ id: 'mystery-model-xhigh' }]);
      assert.deepEqual(grouped.models, []);
    });
  });

  describe('5. Effort resolution with xhigh', () => {
    it('grants xhigh only where the canonical entry declares it', () => {
      assert.equal(resolveReasoningEffortForModel('gemini-4-hydrogen', 'xhigh'), 'xhigh');
      assert.equal(resolveReasoningEffortForModel('gemini-3.8-flash', 'xhigh'), 'medium');
    });
  });

  describe('6. Stale-while-revalidate provider', () => {
    const makeCatalog = (
      exec: () => Promise<{ stdout: string; stderr: string }>,
      ttlMs = 60_000
    ): DynamicModelCatalog =>
      new DynamicModelCatalog({
        execFileFn: async () => exec(),
        ttlMs,
        logger: {
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
          child: () => ({}) as never,
        } as never,
      });

    it('publishes Gemini 4 Carbon from the live probe as a bundled gemini member', async () => {
      const provider = makeCatalog(async () => ({
        stdout: jsonEnvelope([
          ...LIVE_MODELS,
          { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
          { id: 'gemini-4-carbon-disabled', label: 'Gemini 4 Carbon', disabled: true },
        ]),
        stderr: '',
      }));
      await provider.refreshModels();

      const models = provider.getModels();
      const carbon = models.find((m) => m.id === 'gemini-4-carbon');
      assert.equal(carbon?.poolGroup, 'gemini');
      assert.equal(carbon?.defaultForGroup, false);
      assert.equal(models.find((m) => m.id === 'gemini-helium')?.defaultForGroup, true);
      assert.ok(CANONICAL_AGY_MODELS.some((m) => m.id === 'gemini-4-carbon'));
      assert.deepEqual(provider.getUnattributedModels(), []);
    });

    it('keeps the last good catalog when the CLI is offline or unauthenticated', async () => {
      let call = 0;
      const provider = makeCatalog(async () => {
        call += 1;
        if (call === 1) return { stdout: jsonEnvelope(LIVE_MODELS), stderr: '' };
        throw new Error('Please sign in to view available models');
      });

      await provider.refreshModels();
      const good = provider.getModels().map((m) => m.id);
      await provider.refreshModels();
      assert.deepEqual(
        provider.getModels().map((m) => m.id),
        good
      );
    });

    it('keeps the last good catalog when the CLI returns an empty list', async () => {
      let call = 0;
      const provider = makeCatalog(async () => {
        call += 1;
        return {
          stdout: call === 1 ? jsonEnvelope(LIVE_MODELS) : jsonEnvelope([]),
          stderr: '',
        };
      });

      await provider.refreshModels();
      const good = provider.getModels().map((m) => m.id);
      await provider.refreshModels();
      assert.deepEqual(
        provider.getModels().map((m) => m.id),
        good
      );
    });

    it('surfaces unattributed codenames so the UI can report them', async () => {
      const provider = makeCatalog(async () => ({
        stdout: jsonEnvelope([...LIVE_MODELS, { id: 'mystery-model-high' }]),
        stderr: '',
      }));
      await provider.refreshModels();
      assert.deepEqual(provider.getUnattributedModels(), ['mystery-model']);
    });

    it('backs off after a failed probe instead of spawning one subprocess per request', async () => {
      let calls = 0;
      const provider = makeCatalog(async () => {
        calls += 1;
        throw new Error('agy: command not found');
      });

      await provider.refreshModels();
      const afterFailure = calls;
      provider.getModels();
      provider.getModels();
      provider.getModels();
      assert.equal(calls, afterFailure);
    });

    it('logs the refresh debug line with model count and elapsed ms', async () => {
      const memory = createMemorySink();
      const provider = new DynamicModelCatalog({
        execFileFn: async () => ({ stdout: jsonEnvelope(LIVE_MODELS), stderr: '' }),
        ttlMs: 60_000,
        logger: createLogger({
          namespace: 'catalog-test',
          minLevel: 'debug',
          sinks: [memory.sink],
        }),
      });
      await provider.refreshModels();
      const lines = memory.records.filter((r) => r.level === 'debug').map((r) => r.formatted);
      assert.ok(
        lines.some((m) => /Model catalog refreshed from agy models: \d+ models in \d+ms/.test(m)),
        'expected the refresh debug line\n' + lines.join('\n')
      );
    });

    it('does not re-probe while a fresh catalog is cached', () => {
      let calls = 0;
      const provider = makeCatalog(async () => {
        calls += 1;
        return { stdout: jsonEnvelope(LIVE_MODELS), stderr: '' };
      });
      provider.getModels();
      provider.getModels();
      assert.equal(calls, 1);
    });
  });

  describe('7. Effortless models', () => {
    it('emits no supported efforts for a model listed without an effort suffix', () => {
      const grouped = groupAgyModels([
        { id: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
        { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
      ]);
      const byId = new Map(grouped.models.map((m) => [m.id, m]));

      assert.deepEqual(byId.get('gemini-pro-orchestrator-argon')?.supportedEfforts, []);
      assert.deepEqual(byId.get('gemini-pro-orchestrator')?.supportedEfforts, []);
      assert.equal(byId.get('gemini-pro-orchestrator-argon')?.defaultEffort, 'medium');
    });

    it('keeps the bundled declaration when the probe lists a known model with no suffix', () => {
      const grouped = groupAgyModels([{ id: 'gemini-4-hydrogen' }, { id: 'gpt-oss-120b' }]);
      const byId = new Map(grouped.models.map((m) => [m.id, m]));

      assert.deepEqual(byId.get('gemini-4-hydrogen')?.supportedEfforts, [
        'low',
        'medium',
        'high',
        'xhigh',
      ]);
      assert.deepEqual(byId.get('gpt-oss-120b')?.supportedEfforts, ['medium']);
    });

    it('reports effort support for an orchestrator route as false', () => {
      assert.equal(modelSupportsEffort('gemini-pro-orchestrator-argon'), false);
      assert.equal(modelSupportsEffort('gemini-pro-orchestrator'), false);
      assert.equal(modelSupportsEffort('gemini-pro-orchestrator-neon'), false);
      assert.equal(modelSupportsEffort('gemini-4-carbon', []), false);
      assert.equal(modelSupportsEffort('gemini-4-hydrogen'), true);
      assert.equal(modelSupportsEffort('gemini-4-carbon'), true);
      assert.equal(modelSupportsEffort('gemini-4-carbon', ['low', 'high']), true);
      // The pool card splits its member list on this predicate, so a route must not read as a model.
      assert.equal(isOrchestratorModelId('gemini-pro-orchestrator-neon'), true);
      assert.equal(isOrchestratorModelId('gemini-4-neon'), false);
    });

    it('skips spawning agy models while isUpdateInFlight reports true', async () => {
      let calls = 0;
      let updating = true;
      const provider = new DynamicModelCatalog({
        ttlMs: 0,
        isUpdateInFlight: () => updating,
        execFileFn: async () => {
          calls += 1;
          return { stdout: jsonEnvelope(LIVE_MODELS), stderr: '' };
        },
      });

      provider.getModels();
      await provider.refreshModels();
      assert.equal(calls, 0);

      updating = false;
      await provider.refreshModels();
      assert.equal(calls, 1);
    });
  });
});

describe('GET /api/models: dynamic catalog annotation', () => {
  // A model the CLI can start serving before this build bundles it.
  const DYNAMIC_ONLY_MODEL = {
    id: 'gemini-5-titanium-medium',
    label: 'Gemini 5 Titanium (Medium)',
  };

  const withServer = async (
    run: (ctx: { baseUrl: string; store: ConfigStore }) => Promise<void>
  ): Promise<void> => {
    const { dir, cleanup } = makeTempDir('catalog_web_');
    const store = new ConfigStore(path.join(dir, 'test.db'), {});
    const provider = new DynamicModelCatalog({
      execFileFn: async () => ({
        stdout: jsonEnvelope([...LIVE_MODELS, DYNAMIC_ONLY_MODEL]),
        stderr: '',
      }),
    });
    await provider.refreshModels();

    const { server, port } = await startWebServer({
      configStore: store,
      host: '127.0.0.1',
      port: 0,
      modelCatalog: provider,
    });

    try {
      await run({ baseUrl: `http://127.0.0.1:${port}`, store });
    } finally {
      await closeWebServer(server);
      store.close();
      cleanup();
    }
  };

  it('annotates CLI-reported models, bundled or not, with the merged pool group', async () => {
    await withServer(async ({ baseUrl }) => {
      const body: any = await ky.get(`${baseUrl}/api/models`).json();
      const hydrogen = body.models.find((m: any) => m.id === 'gemini-4-hydrogen');
      assert.ok(hydrogen, 'dynamic catalog must expose Gemini 4 Hydrogen');
      assert.equal(hydrogen.label, 'Gemini 4 Hydrogen');
      assert.equal(hydrogen.poolGroup, 'gemini');
      assert.ok(hydrogen.supportedEfforts.includes('xhigh'));

      const titanium = body.models.find((m: any) => m.id === 'gemini-5-titanium');
      assert.ok(titanium, 'dynamic catalog must expose a model this build never bundled');
      assert.equal(titanium.label, 'Gemini 5 Titanium');
      assert.equal(titanium.poolGroup, 'gemini');
      assert.ok(!CANONICAL_AGY_MODELS.some((m) => m.id === 'gemini-5-titanium'));
    });
  });

  it('advertises gemini-helium as the gemini group default', async () => {
    await withServer(async ({ baseUrl }) => {
      const body: any = await ky.get(`${baseUrl}/api/models`).json();
      assert.equal(body.defaultModel, 'gemini-helium');
      const geminiDefaults = body.models.filter(
        (m: any) => m.poolGroup === 'gemini' && m.defaultForGroup
      );
      assert.deepEqual(
        geminiDefaults.map((m: any) => m.id),
        ['gemini-helium']
      );
    });
  });

  it('annotates every catalog entry with headroom fields even with no telemetry', async () => {
    await withServer(async ({ baseUrl }) => {
      const body: any = await ky.get(`${baseUrl}/api/models`).json();
      for (const model of body.models) {
        assert.ok('effectiveHeadroomPercent' in model);
        assert.ok('belowSafetyFloor' in model);
        assert.equal(model.effectiveHeadroomPercent, null);
      }
    });
  });

  it('reports unattributed codenames so they are visible rather than silently dropped', async () => {
    await withServer(async ({ baseUrl }) => {
      const body: any = await ky.get(`${baseUrl}/api/models`).json();
      assert.deepEqual(body.unattributedModels, []);
    });
  });
});

const CATALOG: readonly AgyModelCatalogEntry[] = [
  {
    id: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    poolGroup: 'claude',
    defaultEffort: 'high',
  },
];

const poolAt = (fraction: number): QuotaSnapshot => ({
  poolId: 'claude',
  poolGroup: 'claude',
  displayName: 'Claude',
  remainingFraction: fraction,
  resetTime: '2026-01-01T00:00:00.000Z',
  hoursUntilReset: 20,
  models: [],
  weekly: { bucketId: '3p-weekly', displayName: 'Weekly', remainingFraction: fraction },
  shortTerm: { bucketId: '3p-5h', displayName: '5-Hour', remainingFraction: fraction },
});

describe('annotateModelsWithQuota percent display', () => {
  it('floors 0.696 to the 69 the dispatch gate sees', () => {
    const pool = poolAt(0.696);
    const annotated = annotateModelsWithQuota([pool], 70, 0, CATALOG);
    assert.equal(annotated.length, 1);
    assert.equal(annotated[0]?.weeklyRemainingPercent, 69);
    assert.equal(annotated[0]?.shortTermRemainingPercent, 69);
    assert.equal(annotated[0]?.effectiveHeadroomPercent, 69);
    assert.equal(annotated[0]?.effectiveHeadroomPercent, calculateEffectiveHeadroomPercent(pool));
    assert.equal(annotated[0]?.belowSafetyFloor, true);
  });

  it('floors 0.996 to 99 rather than rounding up to 100', () => {
    const annotated = annotateModelsWithQuota([poolAt(0.996)], 10, 0, CATALOG);
    assert.equal(annotated[0]?.weeklyRemainingPercent, 99);
    assert.equal(annotated[0]?.shortTermRemainingPercent, 99);
    assert.equal(annotated[0]?.effectiveHeadroomPercent, 99);
    assert.equal(annotated[0]?.belowSafetyFloor, false);
  });
});
