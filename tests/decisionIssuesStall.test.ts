import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { findIssueKeys } from '../shared/issueKeys.ts';
import { findRefIds } from '../shared/refs.ts';

// ACH-412. The 400-issue workload, ordering and deduplication run in
// decision_issues_tests.rs. Check the shared parser against the same recorded
// citations used in the Rust issue-links replay.
test('issue and decision chips resolve to the same message as the reverse lookup', () => {
  const file = new URL('../rust/podcode-core/testdata/issue-links/cases.json', import.meta.url);
  const { home, results } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const message = home.messages.find((m: { id: string }) => m.id === 'm1');
  const issues = findIssueKeys(message.text, ['ACH']).map(m => m.key);
  const refs = findRefIds(message.text, id => home.kinds[id] === 'D').map(m => m.id);
  assert.deepEqual(issues, ['ACH-5']);
  assert.deepEqual(refs, ['ACH-D1']);
  const recorded = results.find((r: { op: string; id: string }) => r.op === 'issuesFor' && r.id === refs[0]);
  const answer = JSON.parse(recorded.body);
  assert.deepEqual(answer.issues.map((row: { key: string }) => row.key), issues);
  // The channel mirror and the whitespace-only duplicate must not add another message.
  const messages = answer.issues[0].citations.filter((c: { source: string }) => c.source === 'message');
  assert.deepEqual(messages.map((c: { key: string }) => c.key), ['message:' + message.id]);
});
