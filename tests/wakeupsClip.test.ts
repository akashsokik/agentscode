import assert from 'node:assert/strict';
import test from 'node:test';
import { watchHits } from '../server/wakeups.ts';
import type { IssueEvent, SuperIssue } from '../shared/types.ts';

// ACH-322: watch-hit lines clip titles and texts. The clip cut by UTF-16 code units, so an emoji (a
// surrogate pair) at the cut left a lone half in the line, which is saved to state.json and which a
// Rust string cannot hold (R11d byte parity, ACH-273). The clip now backs off to a code-point boundary.

const EMOJI = '\u{1F600}'; // two UTF-16 code units
const issue = (title: string): SuperIssue => ({ id: 'i1', key: 'ACH-1', title, status: 'todo', relations: [] } as unknown as SuperIssue);
const event = (e: Partial<IssueEvent>): IssueEvent => ({ at: 1, by: { kind: 'user' }, ...e } as IssueEvent);

test('a title clipped through an emoji keeps no lone surrogate', () => {
  // 58 letters, then the emoji at code units 58 and 59: the clip keeps max - 1 = 59 units, which used
  // to end on the emoji's first half.
  const title = 'a'.repeat(58) + EMOJI + 'tail';
  const [hit] = watchHits([], issue(title), event({ kind: 'comment', text: 'hi' }), 'Ada');
  assert.ok(hit!.line.isWellFormed(), `lone surrogate in: ${JSON.stringify(hit!.line)}`);
  assert.ok(hit!.line.includes(`"${'a'.repeat(58)}…"`), 'cut before the emoji, then the ellipsis');
});

test('a comment clipped through an emoji keeps no lone surrogate; a whole emoji before the cut stays', () => {
  const text = 'b'.repeat(298) + EMOJI + 'more';
  const [hit] = watchHits([], issue('t'), event({ kind: 'comment', text }), 'Ada');
  assert.ok(hit!.line.isWellFormed(), 'well formed');
  const kept = 'c'.repeat(297) + EMOJI + 'rest of the text';
  const [whole] = watchHits([], issue('t'), event({ kind: 'comment', text: kept }), 'Ada');
  assert.ok(whole!.line.includes('c'.repeat(297) + EMOJI + '…'), 'an emoji wholly inside the limit is kept');
});

test('short text is untouched', () => {
  const [hit] = watchHits([], issue(`Fix ${EMOJI} rendering`), event({ kind: 'comment', text: 'ok' }), 'Ada');
  assert.ok(hit!.line.startsWith(`ACH-1 "Fix ${EMOJI} rendering": Ada wrote: "ok"`), hit!.line);
});
