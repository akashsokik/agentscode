import assert from 'node:assert/strict';
import test from 'node:test';
import { clip } from '../server/agents/describe.ts';
import { handoffBody } from '../server/engineSwitch.ts';

// ACH-332: describe.ts's and engineSwitch.ts's clips never end on half a surrogate pair (as
// ACH-322 and ACH-323 fixed elsewhere): a cut that would split an emoji drops the whole emoji.

/** A lone high surrogate anywhere: half a character, which JSON writes as \ud83d. */
const halfPair = (text: string) => /[\ud800-\udbff](?![\udc00-\udfff])/.test(text);

test('describe.ts clip drops an emoji the cut would split, and keeps "..."', () => {
  // 'abcd😀efg': the emoji is units 4 and 5, and a max of 6 keeps 5 units before the suffix.
  assert.equal(clip('abcd😀efg', 6), 'abcd...');
  assert.equal(clip('abc😀defg', 6), 'abc😀...', 'a whole emoji before the cut stays');
  assert.equal(clip('short', 6), 'short');
  for (let max = 2; max < 30; max++) assert.ok(!halfPair(clip('😀'.repeat(20), max)), `max ${max}`);
});

test('engineSwitch.ts clip (the handoff summary) drops an emoji the cut would split, and keeps "…"', () => {
  // "Where it had got to" is clipped at 300: put an emoji across units 298 and 299.
  const summary = `${'a'.repeat(298)}😀${'b'.repeat(10)}`;
  const body = handoffBody({ entries: [], lastSummary: summary });
  assert.ok(!halfPair(body), 'no half emoji in the handoff');
  assert.ok(body.includes(`Where it had got to: ${'a'.repeat(298)}…`), body.slice(0, 80));
});
