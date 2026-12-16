import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDispatchForecast,
  type DispatchForecastInput,
} from '../../src/coordinator/forecast.js';
import type { PoolGroupPolicies } from '../../src/config/env.js';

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
) => [
  {
    poolId: 'gemini',
    poolGroup: 'gemini' as const,
    displayName: 'Gemini Models',
    remainingFraction: geminiFraction,
    resetTime: new Date(NOW + geminiHours * 3_600_000).toISOString(),
    hoursUntilReset: geminiHours,
    models: ['gemini-4-hydrogen'],
  },
  {
    poolId: 'claude',
    poolGroup: 'claude' as const,
    displayName: 'Claude and GPT Models',
    remainingFraction: claudeFraction,
    resetTime: new Date(NOW + claudeHours * 3_600_000).toISOString(),
    hoursUntilReset: claudeHours,
    models: ['claude-sonnet-5-5'],
  },
];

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
  backlog: { pendingCascades: [], activeCount: 0, concurrency: 'single', minHeadroomPercent: 10 },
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
    const forecast = computeDispatchForecast(baseInput({ quotas: snapshots(20, 1 + 10 / 60) }));
    assert.equal(forecast.headline, 'Burn window active · Claude (1h 10m left)');
    assert.equal(forecast.state, 'burning');
    assert.equal(forecast.pool, 'claude');
  });

  it('anchors the upcoming window to the soonest opening pool', () => {
    const forecast = computeDispatchForecast(baseInput());
    assert.equal(forecast.headline, 'Autopilot armed · Gemini burn in 3h 12m');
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
      baseInput({ quotas: snapshots(15.2, 30, 0.05, 0.05) })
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
        backlog: {
          pendingCascades: [[{ model: 'gemini-4-hydrogen', effort: 'high' }]],
          activeCount: 0,
          concurrency: 'single',
          minHeadroomPercent: 10,
        },
        routines: [
          {
            enabled: true,
            eligibility: { state: 'ready', label: 'Ready', detail: 'Routine ready' },
          },
        ],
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
        backlog: {
          pendingCascades: [[{ model: 'gemini-4-hydrogen', effort: 'high' }]],
          activeCount: 0,
          concurrency: 'single',
          minHeadroomPercent: 10,
        },
        routines: [
          {
            enabled: true,
            eligibility: { state: 'ready', label: 'Ready', detail: 'Routine ready' },
          },
        ],
      })
    );
    assert.equal(ready.gates.manual.status, 'ready');
    assert.equal(ready.gates.backlog.status, 'ready');
    assert.equal(ready.gates.routines.status, 'ready');
    assert.equal(ready.overageAllowed, true);

    const full = computeDispatchForecast(
      baseInput({
        backlog: {
          pendingCascades: [[{ model: 'gemini-4-hydrogen', effort: 'high' }]],
          activeCount: 1,
          concurrency: 'single',
          minHeadroomPercent: 10,
        },
      })
    );
    assert.equal(full.gates.backlog.status, 'holding');
    assert.match(full.gates.backlog.reason, /concurrency limit/);
  });
});
