import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { Entry } from '../shared/types.ts';
import { groupTurns } from '../web/turns.ts';

// The guard and queue disk checks run in pushguard.rs and queues_tests.rs.
// Replay a saved queue from the native byte-for-byte tests in the transcript.
test('the transcript queue matches the saved user prompt behind a running teammate turn', () => {
  const [scenario] = JSON.parse(fs.readFileSync(new URL('../rust/podcode-core/testdata/turns/queues_cases.json', import.meta.url), 'utf8'));
  const step = scenario.steps.find((s: { op: string }) => s.op === 'started');
  const [running, waiting] = JSON.parse(step.files['queued-prompts.json'].text).agents['agent-b'];
  assert.deepEqual([running.state, waiting.state], ['running', 'queued']);
  const entries: Entry[] = [
    { id: 't1', agentId: 'agent-b', ts: 1, kind: 'turn', text: '', turn: { source: 'agent', messageId: running.task.messageId } },
    { id: waiting.entryId, agentId: 'agent-b', ts: 2, kind: 'user', text: waiting.prompt },
  ];
  assert.deepEqual(groupTurns(entries, 'agent-b').queued, [entries[1]]);
  entries.push({ id: 't2', agentId: 'agent-b', ts: 3, kind: 'turn', text: '', turn: { source: 'user', entryId: waiting.entryId } });
  const { queued, sections } = groupTurns(entries, 'agent-b');
  assert.deepEqual(queued, []);
  assert.deepEqual(sections.map(s => s.type === 'turn' && s.turn.prompt), [undefined, entries[1]]);
});
