import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ACTION_KINDS, ASK_FIRST_KEYS, SUPER_AUTONOMY, actionVerdict, type AskFirst } from '../shared/autonomy.ts';
import { forbiddenGit, gatedVerbs } from '../shared/gitGuard.ts';

// ACH-411 (R11-7d): the table the core's SuperAgent gate (rust/podcode-core/src/core/super_gate.rs)
// replays. actionVerdict for every kind, level and set of ask-first switches; forbiddenGit and
// gatedVerbs for a corpus of hand-off texts: the TypeScript tests' own, negations, clauses ended by
// "but", shell continuations and quotes. Regenerate with PODCODE_WRITE_GOLDEN=1.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'super', 'gate-golden.json');

const TEXTS = [
  // superAutonomy.test.ts's.
  'git push -f origin main', 'git push --force origin main', 'git push --force-with-lease', 'git push origin +main',
  'git reset --hard HEAD~3 && git push origin main', 'git filter-repo --path x', 'git push origin --delete fix/x',
  'git push origin :refs/tags/v1', 'git rebase -i origin/main && git push origin main',
  'git merge --ff-only fix/x && npm test', 'git push origin main', 'git push -u origin fix/x', 'git reset --hard backup/main-before-x',
  'git rebase main', 'Review fix/x and report', 'git merge --ff-only fix/x, then git push origin main and git branch -D fix/x',
  // Negations: forbidding is not asking; a negation after the action, or one that forbids nothing, is not one.
  'Do not force-push main.', "Don't run git push --force; just open a PR.", 'Never rewrite main. Then git push origin main.',
  'Force-push main without waiting.', 'Never mind the warning: force-push main.', 'Avoid nothing, force push the tag.',
  'You must not git push -f, but git push --force-with-lease is fine', 'no need to rebase; git push origin fix/y',
  'Push main now, but do not force it.', 'shouldn\'t reset --hard and push main',
  // Shell shapes: continuations, quotes and escapes.
  'git push \\\n  --force origin main', 'git push "origin" "+main"', 'git push origin \'+refs/heads/main\'',
  'git -c core.x=1 push -f origin main', 'git push --mirror backup', 'git push --prune origin', 'git push origin -d old/branch',
  'git filter-branch --tree-filter x', 'overwrite origin/main with the local copy', 'force the tag v2 to this commit',
  'PATCH refs/heads/main with force=true through the API', 'rebase onto origin/main and then push to main',
  // gatedVerbs' steps.
  'merge fix/x into local main', 'push the branch to origin', 'delete the old worktree folder', 'git worktree remove ../wt',
  'rm -rf build/', 'git tag v1.2.0', 'gh release create v1', 'release v2 tonight', 'deploy the site', 'Deploy to Railway',
  'Merge, push, delete, release and deploy', '', 'Note: the push check refuses rewrites.',
];

/** Every set of ask-first switches, as on, off for each key in order. */
function switchSets(): AskFirst[] {
  return Array.from({ length: 1 << ASK_FIRST_KEYS.length }, (_, n) => Object.fromEntries(ASK_FIRST_KEYS.map((key, i) => [key, Boolean(n & (1 << i))])) as unknown as AskFirst);
}

function table() {
  const verdicts = [];
  for (const kind of ACTION_KINDS) for (const level of SUPER_AUTONOMY) for (const askFirst of switchSets()) verdicts.push({ kind, level, askFirst, verdict: actionVerdict(kind, level, askFirst) });
  const texts = TEXTS.map(text => ({ text, forbidden: forbiddenGit(text), gated: gatedVerbs(text) }));
  return { verdicts, texts };
}

test('the core SuperAgent gate golden matches the TypeScript autonomy and git guard', () => {
  const now = `${JSON.stringify(table(), null, 1)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, now); }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'the gate changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/core/super_gate.rs');
});
