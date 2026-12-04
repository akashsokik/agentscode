import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { agentRowSlot, workingList, workingWords } from '../web/sidebar/agentRail.ts';

// ACH-181: hovering a working agent says what it is doing, in the titles and labels that exist already.

const ago = () => '2m';
const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('a working agent\'s words: its activity line and how long it has worked, else today\'s words', () => {
  assert.equal(workingWords({ activity: 'Reading note.txt', turnStartedAt: 1 }, ago), 'Reading note.txt · working for 2m');
  assert.equal(workingWords({ activity: 'Reading note.txt', turnStartedAt: null }, ago), 'Reading note.txt');
  assert.equal(workingWords({ activity: 'Reading note.txt', turnStartedAt: 1 }), 'Reading note.txt', 'no clock: the line alone');
  assert.equal(workingWords({ activity: '', turnStartedAt: 1 }, ago), 'Working for 2m');
  assert.equal(workingWords({ activity: '  ', turnStartedAt: null }, ago), 'Working');
});

test('the rail row slot carries them; other states are unchanged', () => {
  const at = { turnStartedAt: 1, lastActiveAt: 1, activity: 'Running npm test' };
  assert.deepEqual(agentRowSlot({ ...at, status: 'working' }, false, ago), { state: 'pending', words: 'Running npm test · working for 2m' });
  assert.deepEqual(agentRowSlot({ ...at, status: 'waiting' }, false, ago), { state: 'warn', words: 'Needs you' });
  assert.deepEqual(agentRowSlot({ ...at, status: 'idle' }, false, ago), { state: null, words: 'Active 2m ago' });
});

test('the status bar\'s "N working" hover lists each working agent and what it is doing', () => {
  assert.equal(workingList([
    { name: 'Ada', status: 'working', activity: 'Reading note.txt' },
    { name: 'Dee', status: 'working', activity: '' },
    { name: 'Bo', status: 'idle', activity: 'Reading x' },
  ]), 'Ada: Reading note.txt, Dee');
});

test('the card, the icon rail and the status bar use them', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  assert.match(sidebar, /title=\{workingWords\(agent, ts => relativeTime\(ts, now\)\)\}/, 'AgentStateMark');
  assert.match(sidebar, /label=\{workingWords\(agent\)\}/, 'the icon rail mark');
  assert.doesNotMatch(sidebar, /title="Working"/);
  assert.match(read('web/App.tsx'), /title=\{workingList\(agents \?\? \[\]\)\}/);
});
