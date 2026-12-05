import assert from 'node:assert/strict';
import test from 'node:test';
import { clip } from '../server/agents/describe.ts';
import { handoffBody } from '../server/engineSwitch.ts';
import { frameRemoteMessage, remoteMessageInput } from '../server/remoteServer.ts';
import { sliceUnits } from '../shared/clip.ts';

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

test('ACH-337: sliceUnits cuts by UTF-16 units and drops an emoji the cut would split', () => {
  // 'abc😀d': the emoji is units 3 and 4.
  assert.equal(sliceUnits('abc😀d', 4), 'abc', 'a cut between the halves drops the emoji');
  assert.equal(sliceUnits('abc😀d', 5), 'abc😀', 'a cut after it keeps it');
  assert.equal(sliceUnits('abc😀d', 3), 'abc');
  assert.equal(sliceUnits('short', 120), 'short', 'nothing is added or flattened');
  assert.equal(sliceUnits('a  b', 3), 'a  ');
  for (let max = 0; max < 30; max++) assert.ok(!halfPair(sliceUnits('😀'.repeat(20), max)), `max ${max}`);
});

test('ACH-337: a remote sender\'s name with its device never ends on half an emoji', () => {
  const agents = [{ id: 'b1', name: 'Bea', role: 'dev' }];
  const input = remoteMessageInput.parse({ id: 'msg-1', fromAgentId: 'a1', fromName: 'Bea', toAgentId: 'b1', text: 'Please review', expectsReply: true });
  // "Bea (" is 5 units: 114 more puts the emoji's halves at units 119 and 120, across the 120-unit cut.
  const split = frameRemoteMessage(input, agents, `${'n'.repeat(114)}😀tail`);
  assert.ok(split.ok);
  assert.equal(split.message.fromName, `Bea (${'n'.repeat(114)}`, 'the emoji dropped whole: 119 units');
  assert.ok(!halfPair(split.message.fromName) && !halfPair(JSON.stringify(split)));
  // One unit earlier, the whole emoji fits.
  const fits = frameRemoteMessage(input, agents, `${'n'.repeat(113)}😀tail`);
  assert.ok(fits.ok);
  assert.equal(fits.message.fromName, `Bea (${'n'.repeat(113)}😀`);
});
