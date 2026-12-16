import assert from 'node:assert/strict';
import test from 'node:test';
import { issueKeysIn } from '../shared/issueKeys.ts';

// The timing, store-read and cache checks run in issue_index_tests.rs. The UI
// must recognize the same two keys on each of those branches and commit bodies.
test('the issue index and shared parser agree across the ACH-404 backlog', () => {
  const codes = ['ALL', 'ACH'];
  for (let b = 1; b <= 150; b++) {
    const n = b * 7;
    const branch = issueKeysIn(`feat/ACH-${n}-part`, codes);
    assert.deepEqual(branch, [`ACH-${n}`]);
    for (let c = 0; c < 30; c++) {
      const text = `ACH-${n}: step ${c}, per ACH-D${c + 1}\n\nAlso ACH-${n + 1}.`;
      assert.deepEqual(issueKeysIn(text, codes), [`ACH-${n}`, `ACH-${n + 1}`]);
    }
  }
});
