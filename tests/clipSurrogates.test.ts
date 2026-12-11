import assert from 'node:assert/strict';
import test from 'node:test';
import { sliceUnits } from '../shared/clip.ts';

// ACH-533: backend clip/handoff/remote-name cases now run as exact native vectors in
// rust/podcode-core/tests/r14_e3a.rs. Shared UI sliceUnits assertions remain here.

/** A lone high surrogate anywhere: half a character, which JSON writes as \ud83d. */
const halfPair = (text: string) => /[\ud800-\udbff](?![\udc00-\udfff])/.test(text);

test('ACH-337: sliceUnits cuts by UTF-16 units and drops an emoji the cut would split', () => {
  // 'abc😀d': the emoji is units 3 and 4.
  assert.equal(sliceUnits('abc😀d', 4), 'abc', 'a cut between the halves drops the emoji');
  assert.equal(sliceUnits('abc😀d', 5), 'abc😀', 'a cut after it keeps it');
  assert.equal(sliceUnits('abc😀d', 3), 'abc');
  assert.equal(sliceUnits('short', 120), 'short', 'nothing is added or flattened');
  assert.equal(sliceUnits('a  b', 3), 'a  ');
  for (let max = 0; max < 30; max++) assert.ok(!halfPair(sliceUnits('😀'.repeat(20), max)), `max ${max}`);
});
