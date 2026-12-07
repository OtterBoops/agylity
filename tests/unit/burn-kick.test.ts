import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBurnKickTracker } from '../../src/coordinator/burnKick.js';

const quietLog = { debug() {}, info() {}, warn() {}, error() {} } as any;

const createTracker = (seed?: string) => {
  const store = new Map<string, string>();
  if (seed !== undefined) store.set('burnKickAnnouncedCycles', seed);
  return createBurnKickTracker({
    runtime: {
      get: (key) => store.get(key),
      set: (key, value) => {
        store.set(key, value);
      },
    },
    log: quietLog,
    notifier: () => undefined,
    resolveConfig: () => ({}) as any,
    getActivePools: () => [],
  });
};

describe('Coordinator: burn-kick announced cycles', () => {
  it('rejects persisted primitives, arrays and null', () => {
    for (const seed of ['5', '"x"', '[]', 'null']) {
      assert.deepEqual(createTracker(seed).readCycles(), {}, `seed ${seed}`);
    }
  });

  it('keeps only string-valued entries from a persisted object', () => {
    const cycles = createTracker('{"gemini":"2026-01-01T00:00:00Z","bad":5}').readCycles();

    assert.deepEqual(cycles, { gemini: '2026-01-01T00:00:00Z' });
  });

  it('returns an empty map when nothing was persisted', () => {
    assert.deepEqual(createTracker().readCycles(), {});
    assert.deepEqual(createTracker('').readCycles(), {});
  });
});
