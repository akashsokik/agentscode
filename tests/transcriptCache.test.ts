import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { Entry } from '../shared/types.ts';
import { mergeResumed, type EntriesAnswer } from '../web/transcriptResume.ts';

// ACH-231 cache mechanics run in transcripts_tests.rs. Check that the UI can
// consume the same route responses Rust replays, including a lost anchor.
test('transcript cache responses restore the full list after reconnect', () => {
  const cases = JSON.parse(fs.readFileSync(new URL('../rust/podcode-core/testdata/transcripts/cases.json', import.meta.url), 'utf8'));
  const reads: { from: string | null; out: string }[] = cases.find((c: { name: string }) => c.name === 'upserts and values passed through as written').steps[0].reads;
  const full: Entry[] = JSON.parse(reads.find(r => r.from === null)!.out);
  for (const anchor of ['e1', 'e3', 'e5', 'missing']) {
    const answer: EntriesAnswer = JSON.parse(reads.find(r => r.from === anchor)!.out);
    const stale = full.map(e => e.id === anchor ? { ...e, text: 'outdated' } : e);
    if (anchor === 'missing') stale.unshift({ ...full[0], id: anchor });
    assert.deepEqual(mergeResumed(stale, anchor, answer), full, anchor);
  }
});
