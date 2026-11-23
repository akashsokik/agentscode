import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { ChangedFile } from '../shared/types.ts';
import { changeLetter, changesHeading, changesSections, commitsWords, groupByFolder, renamedFrom, TOP_FOLDER } from '../web/right/changesModel.ts';

// ACH-78 (ACH-77, ACH-D107): the Changes tab groups uncommitted files by folder, shows a rename's old
// name, and keeps "Not committed yet" apart from "Committed on this branch". Read only.

const file = (path: string, status: string, added = 0, removed = 0, from?: string): ChangedFile => ({ path, status, added, removed, ...(from ? { from } : {}) });
const NINE: ChangedFile[] = [
  file('docs/keyboard.md', 'D', 0, 5),
  file('package.json', 'M', 1, 1),
  file('src/index/search-index.worker.ts', 'R', 0, 0, 'src/index/worker.ts'),
  file('src/search/EmptyState.tsx', '??', 26),
  file('src/search/SearchResultsVirtualList.tsx', 'M', 9, 8),
  file('src/search/SearchView.tsx', 'M', 30, 6),
  file('src/styles/search.css', 'M', 1),
  file('tests/search/fixtures/long-result-list.json', '??', 32),
  file('tests/search/keyboardSelection.test.ts', 'A', 48),
];

test('files group by folder: folders by name with the top folder last, files by name inside', () => {
  const groups = groupByFolder(NINE);
  assert.deepEqual(groups.map(g => g.label), ['docs', 'src/index', 'src/search', 'src/styles', 'tests/search', 'tests/search/fixtures', TOP_FOLDER]);
  assert.deepEqual(groups.find(g => g.folder === 'src/search')!.files.map(f => f.path), ['src/search/EmptyState.tsx', 'src/search/SearchResultsVirtualList.tsx', 'src/search/SearchView.tsx']);
  assert.equal(groups.at(-1)!.folder, '');
  assert.deepEqual(groupByFolder([]), []);
});

test('letters lead each row: every new file is A, renames R, conflicts U', () => {
  assert.deepEqual(['M', ' M', 'MM', 'A', '??', 'D', ' D', 'R', 'C', 'UU', 'AA'].map(changeLetter), ['M', 'M', 'M', 'A', 'A', 'D', 'D', 'R', 'C', 'U', 'U']);
});

test('a rename says what it was: the old name in the same folder, the old path when it moved', () => {
  assert.equal(renamedFrom(file('src/index/search-index.worker.ts', 'R', 0, 0, 'src/index/worker.ts')), 'worker.ts');
  assert.equal(renamedFrom(file('lib/worker.ts', 'R', 0, 0, 'src/index/worker.ts')), 'src/index/worker.ts');
  assert.equal(renamedFrom(file('a.ts', 'M')), null);
});

test('one heading that never wraps, and the quiet commit count', () => {
  assert.equal(changesHeading(9), '9 files changed');
  assert.equal(changesHeading(1), '1 file changed');
  assert.equal(changesHeading(0), 'No uncommitted changes');
  assert.equal(commitsWords(1), '1 commit on this branch');
  assert.equal(commitsWords(2), '2 commits on this branch');
  const src = fs.readFileSync(new URL('../web/right/ChangesView.tsx', import.meta.url), 'utf8');
  assert.match(src, /flex h-7 min-w-0 items-center gap-2 whitespace-nowrap/, 'the heading row never wraps');
});

const COMMITS = [
  { hash: 'dc69958aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', subject: 'Keep the selected result in view while scrolling', at: 1_000_000 },
  { hash: 'a41c2e0bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', subject: 'Wrap arrow-key selection at both ends of the list', at: 900_000 },
];
const SRC = fs.readFileSync(new URL('../web/right/ChangesView.tsx', import.meta.url), 'utf8');

test('both sections: "Not committed yet" by folder, then "Committed on this branch"', () => {
  const sections = changesSections(NINE, COMMITS);
  assert.equal(sections.uncommitted?.length, 7);
  assert.equal(sections.committed?.length, 2);
  // The tab draws them in that order, each with its count, the commits folding.
  const uncommitted = SRC.indexOf('<SectionLabel label="Not committed yet" count={files.length} />');
  const committed = SRC.indexOf('<SectionLabel label="Committed on this branch" count={committed.length} folded={commitsFolded}');
  assert.ok(uncommitted > 0 && committed > uncommitted);
  assert.match(SRC, /\{was \? <span[^>]*>was \{was\}<\/span> : null\}/, 'the old name follows the new one');
  assert.match(SRC, /letter === 'D' \? '[^']*line-through/, 'a deleted file is struck through');
  // At 280px the old name stays whole and the new name is cut first (the approved demo).
  assert.match(SRC, /'min-w-0 shrink-\[100\] truncate text-\[13px\]'/);
  assert.match(SRC, /max-w-\[60%\] shrink-0 truncate whitespace-nowrap text-\[11px\] text-content\/40">was \{was\}/);
  assert.match(SRC, /commit\.hash\.slice\(0, 7\)/);
  assert.doesNotMatch(SRC, /shadow-|rounded-xl border|bg-content\/3 /, 'flat: no shadows, no boxed cards');
});

test('the empty state: nothing uncommitted, and the branch commits still listed', () => {
  const sections = changesSections([], COMMITS.slice(0, 1));
  assert.equal(sections.uncommitted, null);
  assert.equal(sections.committed?.length, 1);
  assert.deepEqual(changesSections([], []), { uncommitted: null, committed: null }, 'no commits, no section');
  assert.match(SRC, /Nothing left uncommitted<\/p>/);
  assert.match(SRC, /\{agent\.name\}'s folder matches its last commit\./);
});

test('read only: rows open a diff or a commit; nothing stages, discards or commits', () => {
  assert.doesNotMatch(SRC, /\b(stage|discard|commit\()/i);
  assert.match(SRC, /open\(\{ kind: 'diff', root, path: file\.path \}\)/);
  assert.match(SRC, /openCommit\(agent, commit\.hash\)/);
});
