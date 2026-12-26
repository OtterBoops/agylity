import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDispatchForecast,
  type DispatchForecastInput,
  type ForecastPendingBacklogItem,
  type ForecastRoutineState,
} from '../../src/coordinator/forecast.js';
import type { PoolGroupPolicies } from '../../src/config/env.js';
import type { QuotaSnapshot } from '../../src/shared/contracts.js';
import { CANONICAL_AGY_MODELS } from '../../src/shared/models.js';

const NOW = Date.parse('2026-12-16T12:00:00.000Z');

const policies = (overrides: Partial<PoolGroupPolicies> = {}): PoolGroupPolicies => ({
  gemini: { alertsEnabled: true, dispatchEnabled: true },
  claude: { alertsEnabled: true, dispatchEnabled: true },
  ...overrides,
});

const snapshots = (
  geminiHours: number,
  claudeHours: number,
  geminiFraction = 0.8,
  claudeFraction = 0.6
): QuotaSnapshot[] => [
  {
    poolId: 'gemini',
    poolGroup: 'gemini',
    displayName: 'Gemini Models',
    remainingFraction: geminiFraction,
    resetTime: new Date(NOW + geminiHours * 3_600_000).toISOString(),
    hoursUntilReset: geminiHours,
    models: ['gemini-4-hydrogen'],
  },
  {
    poolId: 'claude',
    poolGroup: 'claude',
    displayName: 'Claude and GPT Models',
    remainingFraction: claudeFraction,
    resetTime: new Date(NOW + claudeHours * 3_600_000).toISOString(),
    hoursUntilReset: claudeHours,
    models: ['claude-sonnet-5-5'],
  },
];

const armedRoutine = (): ForecastRoutineState[] => [
  {
    enabled: true,
    eligibility: { state: 'ready', label: 'Ready', detail: 'Routine ready' },
  },
];

const heldRoutine = (): ForecastRoutineState[] => [
  {
    enabled: true,
    eligibility: {
      state: 'waiting_window',
      label: 'Waiting Window',
      detail: 'Waiting for the next reset',
    },
  },
];

const pendingItem = (repositoryId = 'repo-a'): ForecastPendingBacklogItem => ({
  repositoryId,
  cascade: [{ model: 'gemini-4-hydrogen', effort: 'high' }],
});

const backlog = (
  overrides: Partial<DispatchForecastInput['backlog']> = {}
): DispatchForecastInput['backlog'] => ({
  pendingItems: [],
  activeRepositoryIds: [],
  activeCount: 0,
  concurrency: 'single',
  minHeadroomPercent: 10,
  ...overrides,
});

const baseInput = (overrides: Partial<DispatchForecastInput> = {}): DispatchForecastInput => ({
  nowMs: NOW,
  coordinatorEnabled: true,
  routinesEnabled: true,
  authRequired: false,
  quotas: snapshots(15.2, 30),
  defaultModel: 'gemini-4-hydrogen',
  minDispatchHeadroomPercent: 10,
  quotaBurnMaxHours: 12,
  allowOverage: false,
  poolGroupPolicies: policies(),
  autonomy: { quenched: false, remainingMs: 0 },
  runnersOnline: 1,
  activeRuns: [],
  catalog: CANONICAL_AGY_MODELS,
  backlog: backlog(),
  routines: [],
  ...overrides,
});

describe('ComputeDispatchForecast', () => {
  it('names the active run, its pool and elapsed time', () => {
    const forecast = computeDispatchForecast(
      baseInput({
        activeRuns: [
          {
            title: 'Fix header',
            poolGroup: 'gemini',
            startedAt: new Date(NOW - 252_000).toISOString(),
          },
        ],
      })
    );
    assert.equal(forecast.headline, 'Running: "Fix header" on Gemini (4m 12s)');
    assert.equal(forecast.state, 'running');
    assert.equal(forecast.pool, 'gemini');
  });

  it('reports an active burn window on the soonest resetting pool', () => {
    const forecast = computeDispatchForecast(
      baseInput({ quotas: snapshots(20, 1 + 10 / 60), routines: armedRoutine() })
    );
    assert.equal(forecast.headline, 'Burn window active · Claude (1h 10m left)');
    assert.equal(forecast.state, 'burning');
    assert.equal(forecast.pool, 'claude');
  });

  it('anchors the upcoming window to the soonest opening pool', () => {
    const forecast = computeDispatchForecast(baseInput({ routines: heldRoutine() }));
    assert.equal(forecast.headline, 'Swarm ready · Gemini burn in 3h 12m');
    assert.equal(forecast.state, 'armed');
    assert.equal(forecast.pool, 'gemini');
  });

  it('reports quench, auth and coordinator holding states', () => {
    assert.equal(
      computeDispatchForecast(baseInput({ autonomy: { quenched: true, remainingMs: 14 * 60_000 } }))
        .headline,
      'Autonomy quenched · 14m left'
    );
    assert.equal(
      computeDispatchForecast(baseInput({ authRequired: true, authErrorMessage: 'Auth required' }))
        .headline,
      'Holding · Auth required'
    );
    const disabled = computeDispatchForecast(baseInput({ coordinatorEnabled: false }));
    assert.equal(disabled.headline, 'Holding · Coordinator disabled');
    assert.equal(disabled.tone, 'off');
    assert.equal(disabled.gates.manual.status, 'off');
    assert.equal(disabled.gates.backlog.status, 'off');
    assert.equal(disabled.gates.routines.status, 'off');
  });

  it('holds below the floor and exposes the exact reason on the manual gate', () => {
    const forecast = computeDispatchForecast(
      baseInput({
        quotas: snapshots(15.2, 30, 0.05, 0.05),
        routines: heldRoutine(),
      })
    );
    assert.equal(forecast.headline, 'Holding · Gemini below 10% dispatch floor');
    assert.equal(forecast.gates.manual.status, 'blocked');
    assert.match(forecast.gates.manual.reason, /below the 10% floor/);
    assert.ok(forecast.warnings.some((warning) => warning.includes('below 10% floor')));
  });

  it('reports holding with zero runners across the gates', () => {
    const forecast = computeDispatchForecast(
      baseInput({
        runnersOnline: 0,
        backlog: backlog({ pendingItems: [pendingItem()] }),
        routines: armedRoutine(),
      })
    );
    assert.equal(forecast.headline, 'Holding · 0 runners online');
    assert.equal(forecast.gates.manual.status, 'holding');
    assert.equal(forecast.gates.backlog.status, 'holding');
    assert.equal(forecast.gates.routines.status, 'holding');
    assert.ok(forecast.warnings.includes('0 runners online'));
  });

  it('marks ready tiers, overage and backlog concurrency holds', () => {
    const ready = computeDispatchForecast(
      baseInput({
        allowOverage: true,
        backlog: backlog({ pendingItems: [pendingItem()] }),
        routines: armedRoutine(),
      })
    );
    assert.equal(ready.gates.manual.status, 'ready');
    assert.equal(ready.gates.backlog.status, 'ready');
    assert.equal(ready.gates.routines.status, 'ready');
    assert.equal(ready.overageAllowed, true);

    const full = computeDispatchForecast(
      baseInput({
        backlog: backlog({ pendingItems: [pendingItem()], activeCount: 1 }),
      })
    );
    assert.equal(full.gates.backlog.status, 'holding');
    assert.match(full.gates.backlog.reason, /concurrency limit/);
  });

  it('reports backlog blocked when all pending items have open upstream blockers', () => {
    const blocked = computeDispatchForecast(
      baseInput({
        backlog: backlog({
          pendingItems: [{ ...pendingItem(), title: 'Blocked task', blockedBy: [42, 43] }],
        }),
        routines: heldRoutine(),
      })
    );
    assert.equal(blocked.gates.backlog.status, 'blocked');
    assert.equal(blocked.gates.backlog.summary, '1 blocked');
    assert.match(blocked.gates.backlog.reason, /open upstream issues/);
    assert.equal(blocked.live?.nextUp?.detail, 'blocked by #42, #43');

    const mixed = computeDispatchForecast(
      baseInput({
        backlog: backlog({
          pendingItems: [
            { ...pendingItem(), title: 'Blocked task', blockedBy: [42] },
            { ...pendingItem(), title: 'Unblocked task', blockedBy: [] },
          ],
        }),
        routines: heldRoutine(),
      })
    );
    assert.equal(mixed.gates.backlog.status, 'ready');
    assert.equal(mixed.live?.nextUp?.title, 'Unblocked task');
    assert.equal(mixed.live?.nextUp?.detail, 'dispatching next tick');
  });

  it('never lets allowOverage bypass the headroom floor or missing telemetry', () => {
    const belowFloor = computeDispatchForecast(
      baseInput({
        allowOverage: true,
        quotas: snapshots(15.2, 30, 0.05, 0.05),
        backlog: backlog({ pendingItems: [pendingItem()] }),
        routines: heldRoutine(),
      })
    );
    assert.equal(belowFloor.overageAllowed, true);
    assert.equal(belowFloor.headline, 'Holding · Gemini below 10% dispatch floor');
    assert.equal(belowFloor.state, 'holding');
    assert.equal(belowFloor.gates.manual.status, 'blocked');
    assert.match(belowFloor.gates.manual.reason, /below the 10% floor/);
    assert.equal(belowFloor.gates.backlog.status, 'blocked');
    assert.match(belowFloor.gates.backlog.reason, /floor/);
    assert.ok(belowFloor.warnings.some((warning) => warning.includes('below 10% floor')));

    const noTelemetry = computeDispatchForecast(
      baseInput({
        allowOverage: true,
        quotas: [],
        backlog: backlog({ pendingItems: [pendingItem()] }),
        routines: heldRoutine(),
      })
    );
    assert.equal(noTelemetry.overageAllowed, true);
    assert.equal(noTelemetry.headline, 'Holding · No live quota telemetry');
    assert.equal(noTelemetry.gates.manual.status, 'blocked');
    assert.match(noTelemetry.gates.manual.reason, /telemetry unavailable/);
    assert.equal(noTelemetry.gates.backlog.status, 'blocked');
    assert.match(noTelemetry.gates.backlog.reason, /No live quota telemetry/);
    assert.ok(noTelemetry.warnings.includes('No live quota telemetry'));

    const missingTelemetry = computeDispatchForecast(
      baseInput({
        allowOverage: true,
        quotas: [
          {
            poolId: 'gemini',
            poolGroup: 'gemini',
            displayName: 'Gemini Models',
            remainingFraction: Number.NaN,
            resetTime: new Date(NOW + 15.2 * 3_600_000).toISOString(),
            hoursUntilReset: 15.2,
            models: ['gemini-4-hydrogen'],
          },
        ],
        routines: heldRoutine(),
      })
    );
    assert.equal(missingTelemetry.overageAllowed, true);
    assert.equal(missingTelemetry.state, 'holding');
    assert.equal(missingTelemetry.gates.manual.status, 'blocked');
    assert.match(missingTelemetry.gates.manual.reason, /Gemini telemetry unavailable/);
    assert.ok(missingTelemetry.warnings.includes('Gemini telemetry unavailable'));
  });

  it('never lets allowOverage bypass a disabled pool policy', () => {
    const forecast = computeDispatchForecast(
      baseInput({
        allowOverage: true,
        poolGroupPolicies: policies({
          gemini: { alertsEnabled: true, dispatchEnabled: false },
          claude: { alertsEnabled: true, dispatchEnabled: false },
        }),
        backlog: backlog({ pendingItems: [pendingItem()] }),
        routines: heldRoutine(),
      })
    );
    assert.equal(forecast.overageAllowed, true);
    assert.equal(forecast.headline, 'Holding · Gemini dispatch disabled by pool policy');
    assert.equal(forecast.state, 'holding');
    assert.equal(forecast.gates.manual.status, 'blocked');
    assert.match(forecast.gates.manual.reason, /dispatch disabled by pool policy/);
    assert.equal(forecast.gates.backlog.status, 'blocked');
    assert.match(forecast.gates.backlog.reason, /pool dispatch disabled/);
    assert.ok(forecast.warnings.includes('Gemini dispatch disabled by pool policy'));
  });

  it('never lets allowOverage arm a disabled pool for the burn window', () => {
    const forecast = computeDispatchForecast(
      baseInput({
        allowOverage: true,
        quotas: snapshots(1, 30, 0.05, 0.6),
        poolGroupPolicies: policies({
          gemini: { alertsEnabled: true, dispatchEnabled: false },
        }),
        routines: heldRoutine(),
      })
    );
    assert.equal(forecast.overageAllowed, true);
    assert.equal(forecast.headline, 'Swarm ready · Claude burn in 18h 0m');
    assert.equal(forecast.state, 'armed');
    assert.equal(forecast.pool, 'claude');
  });

  it('skips pending items on active repositories when backlog concurrency is per_repo', () => {
    const blocked = computeDispatchForecast(
      baseInput({
        runnersOnline: 3,
        backlog: backlog({
          pendingItems: [{ ...pendingItem('repo-a'), title: 'Repo A task' }],
          activeRepositoryIds: ['repo-a'],
          activeCount: 1,
          concurrency: 'per_repo',
        }),
      })
    );
    assert.equal(blocked.gates.backlog.status, 'holding');
    assert.match(blocked.gates.backlog.reason, /already have an active run/);
    assert.equal(blocked.live?.nextUp?.title, 'Repo A task');
    assert.equal(blocked.live?.nextUp?.detail, 'repo already active');

    const ready = computeDispatchForecast(
      baseInput({
        runnersOnline: 3,
        backlog: backlog({
          pendingItems: [
            { ...pendingItem('repo-a'), title: 'Repo A task' },
            { ...pendingItem('repo-b'), title: 'Repo B task' },
          ],
          activeRepositoryIds: ['repo-a'],
          activeCount: 1,
          concurrency: 'per_repo',
        }),
      })
    );
    assert.equal(ready.gates.backlog.status, 'ready');
    assert.equal(ready.gates.backlog.reason, 'Backlog item dispatchable on Gemini');
    assert.equal(ready.live?.nextUp?.title, 'Repo B task');
    assert.equal(ready.live?.nextUp?.detail, 'dispatching next tick');

    const perRunner = computeDispatchForecast(
      baseInput({
        runnersOnline: 3,
        backlog: backlog({
          pendingItems: [pendingItem('repo-a')],
          activeRepositoryIds: ['repo-a'],
          activeCount: 1,
          concurrency: 'per_runner',
        }),
      })
    );
    assert.equal(perRunner.gates.backlog.status, 'ready');
  });

  it('reports a holding headline when no autonomous work is armed', () => {
    const noRoutines = computeDispatchForecast(baseInput({ routines: [] }));
    assert.equal(noRoutines.headline, 'Holding · No armed autonomous work');
    assert.equal(noRoutines.state, 'holding');
    assert.equal(noRoutines.tone, 'holding');

    const disabledRoutines = computeDispatchForecast(
      baseInput({ routinesEnabled: false, routines: armedRoutine() })
    );
    assert.equal(disabledRoutines.headline, 'Holding · No armed autonomous work');
    assert.equal(disabledRoutines.state, 'holding');

    const pausedRoutine = computeDispatchForecast(
      baseInput({
        routines: [
          {
            enabled: false,
            eligibility: { state: 'ready', label: 'Ready', detail: 'Routine ready' },
          },
        ],
      })
    );
    assert.equal(pausedRoutine.headline, 'Holding · No armed autonomous work');
    assert.equal(pausedRoutine.state, 'holding');

    const pendingBacklog = computeDispatchForecast(
      baseInput({ backlog: backlog({ pendingItems: [pendingItem()] }) })
    );
    assert.equal(pendingBacklog.headline, 'Swarm ready · Gemini burn in 3h 12m');
    assert.equal(pendingBacklog.state, 'armed');
  });
});

describe('ComputeDispatchForecast: default model resolution', () => {
  it('resolves auto through the catalog before evaluating the manual gate', () => {
    const forecast = computeDispatchForecast(baseInput({ defaultModel: 'auto' }));
    assert.equal(forecast.gates.manual.status, 'ready');
    assert.equal(forecast.gates.manual.summary, 'Ready');
  });

  it('anchors live window to the earliest routine open time when backlog is empty', () => {
    const forecast = computeDispatchForecast(
      baseInput({
        routines: [
          {
            title: 'Docs Check',
            enabled: true,
            eligibility: {
              state: 'waiting_window',
              label: 'Waiting',
              detail: 'Reset in 56.9h on Gemini Models; this routine opens at <=4h.',
            },
          },
        ],
      })
    );
    assert.equal(forecast.gates.routines.summary, '1 armed');
    assert.equal(forecast.live?.nextUp?.title, 'Docs Check');
    assert.equal(forecast.live?.nextUp?.detail, '4h before reset');
    assert.equal(forecast.live?.window?.kind, 'burn_upcoming');
    assert.ok(forecast.live?.window);
    const waitHours =
      (Date.parse(forecast.live.window.endsAt) - Date.parse(forecast.evaluatedAt)) / 3_600_000;
    assert.ok(Math.abs(waitHours - 52.9) < 0.01);
  });
});
