import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { diffSuper } from '../shared/superPatch.ts';
import type { SuperState } from '../shared/types.ts';

// ACH-343 (R11-5a): what shared/superPatch.ts diffSuper makes of each pair of views, which the Rust
// core (rust/podcode-core/src/core/issues.rs diff_super) must make too, for the superPatch events the
// app applies. If diffSuper changes on purpose, regenerate it (PODCODE_WRITE_GOLDEN=1).

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'core-issues', 'diff.json');

const issue = (id: string, extra: object = {}) => ({ id, key: `ACH-${id}`, text: `Issue ${id}`, status: 'todo', order: 0, ...extra });
const view = (extra: Partial<Record<keyof SuperState, unknown>> = {}) => ({ agentId: 'sup', asks: [], log: [], issues: [issue('1'), issue('2', { order: 1 })], routines: [], held: null, issueActions: ['retry', 'release', 'cancel'], ...extra });

const CASES: [string, object, object][] = [
  ['nothing changed', view(), view()],
  ['the agent changed', view(), view({ agentId: null })],
  ['held mail appeared', view(), view({ held: { count: 2, reason: 'quiet hours' } })],
  ['held mail went', view({ held: { count: 1, reason: 'r' } }), view({ held: null })],
  ['held mail missing on one side', view({ held: undefined }), view({ held: null })],
  ['one issue changed', view(), view({ issues: [issue('1', { status: 'done' }), issue('2', { order: 1 })] })],
  ['an issue added', view(), view({ issues: [issue('1'), issue('2', { order: 1 }), issue('3', { order: 2 })] })],
  ['an issue removed', view(), view({ issues: [issue('2', { order: 1 })] })],
  ['reordered', view(), view({ issues: [issue('2', { order: 1 }), issue('1')] })],
  ['reordered and changed', view(), view({ issues: [issue('2', { order: 0 }), issue('1', { order: 1 })] })],
  ['the same text in another key order', view(), view({ issues: [{ key: 'ACH-1', id: '1', text: 'Issue 1', status: 'todo', order: 0 }, issue('2', { order: 1 })] })],
  ['several lists', view(), view({ asks: [{ id: 'a1', question: 'Q?' }], log: [{ id: 'l1', at: 5 }], routines: [{ id: 'r1', name: 'R' }], issueActions: ['retry'] })],
  ['from empty', view({ issues: [] }), view()],
];

test('the superPatch golden matches what diffSuper makes', () => {
  const table = CASES.map(([name, previous, next]) => ({ name, previous, next, patch: diffSuper(previous as SuperState, next as SuperState) ?? null }));
  const now = `${JSON.stringify(table, null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') fs.writeFileSync(GOLDEN, now);
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'shared/superPatch.ts changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to core/issues.rs');
});
