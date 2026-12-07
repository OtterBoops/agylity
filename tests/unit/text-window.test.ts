import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tailWindow } from '../../src/shared/text.js';

const EMOJI = '😀';
const STRADDLING = `a${EMOJI.repeat(5)}`;

describe('tailWindow', () => {
  it('stays within the cap when the cut lands on a low surrogate', () => {
    // cap 9 cuts on the low half of the second pair; keeping the pair would return 10 units.
    const result = tailWindow(STRADDLING, 9);
    assert.ok(result.length <= 9, `length ${result.length}`);
    assert.equal(result, EMOJI.repeat(4));
  });

  it('drops the pair at every cap and never starts on a lone low surrogate', () => {
    for (let cap = 0; cap <= STRADDLING.length; cap += 1) {
      const result = tailWindow(STRADDLING, cap);
      assert.ok(result.length <= cap, `cap ${cap} returned ${result.length} units`);
      const head = result.charCodeAt(0);
      assert.ok(!(head >= 0xdc00 && head <= 0xdfff), `cap ${cap} starts on a lone low surrogate`);
    }
  });

  it('leaves the non-surrogate path unchanged', () => {
    assert.equal(tailWindow('abc', 2), 'bc');
    assert.equal(tailWindow('abc', 3), 'abc');
    assert.equal(tailWindow('abc', 10), 'abc');
    assert.equal(tailWindow('abc', 0), '');
    assert.equal(tailWindow('', 0), '');
  });
});
