import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  annotateModelsWithQuota,
  calculateEffectiveHeadroomPercent,
} from '../../src/coordinator/models.js';
import type { AgyModelCatalogEntry } from '../../src/shared/models.js';
import type { QuotaSnapshot } from '../../src/sentry/models.js';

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
