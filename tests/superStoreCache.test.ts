import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { SuperIssue } from '../shared/types.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-547: exercise the native store's on-disk format and external edits through the
// live core. Read/write counts, caller isolation and competing claims run in superstore/tests.rs.
async function seeded(ctx: test.TestContext) {
  const t = await startRust();
  ctx.after(() => t.stop());
  const project = await t.api.addProject({ path: t.dir('agent-comms-harness') });
  for (let i = 0; i < 12; i++) await t.api.addIssue({ text: `Issue ${i}: ${'detail '.repeat(40)}`, projectId: project.id });
  const issues = async (): Promise<SuperIssue[]> => (await t.api.superView()).issues;
  return { t, dir: t.home, project, issues };
}

test('the files are written as before: compact JSON and a newline, with the old-format copies', async ctx => {
  const { t, dir, project, issues: list } = await seeded(ctx);
  const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: project.id });
  await t.api.send(ada.id, 'Claim the second issue.');
  const turn = await t.engines.nextTurn({ text: 'Claim the second issue.' });
  assert.ok(turn.token);
  const claim = await t.api.comms(turn.token, 'claim_issue', { issue_id: (await list())[1].key });
  assert.equal(claim.status, 200, claim.text);
  for (const name of ['super.json', 'issues.json']) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.equal(text, `${JSON.stringify(JSON.parse(text))}\n`, `${name}: compact, one newline`);
  }
  const main = JSON.parse(fs.readFileSync(path.join(dir, 'super.json'), 'utf8'));
  assert.equal(main.issues.length, 12);
  assert.deepEqual(main.goals, main.issues, 'the pre-ACH-D38 copy too');
  const issues = JSON.parse(fs.readFileSync(path.join(dir, 'issues.json'), 'utf8'));
  assert.equal(issues.write, main.issuesWrite, 'one save id across both files');
  await turn.complete('Claimed.');
});

test('a change on disk by anyone else is seen at the next read: a hand edit, another process, an older build', async ctx => {
  const { dir, issues: list } = await seeded(ctx);
  const key = (await list())[2].key;
  const title = async () => (await list()).find(issue => issue.key === key)?.title;
  // Another process (a second server, a restore) rewrites issues.json.
  const issuesFile = path.join(dir, 'issues.json');
  const issues = JSON.parse(fs.readFileSync(issuesFile, 'utf8'));
  issues.issues = issues.issues.map((i: { key: string; title: string }) => (i.key === key ? { ...i, title: 'Renamed elsewhere' } : i));
  fs.writeFileSync(`${issuesFile}.tmp`, `${JSON.stringify(issues)}\n`);
  fs.renameSync(`${issuesFile}.tmp`, issuesFile);
  assert.equal(await title(), 'Renamed elsewhere');

  // A hand edit in place, the same size.
  const text = fs.readFileSync(issuesFile, 'utf8');
  fs.writeFileSync(issuesFile, text.replace('Renamed elsewhere', 'Renamed ELSEWHERE'));
  assert.equal(await title(), 'Renamed ELSEWHERE');

  // An older build edits super.json's old-format copy: reconciled, as before.
  const mainFile = path.join(dir, 'super.json');
  const main = JSON.parse(fs.readFileSync(mainFile, 'utf8'));
  main.issues = [...main.issues, { ...main.issues[0], id: 'older-build-1', key: undefined, text: 'Added by an older build', order: main.issues.length, createdAt: Date.now(), updatedAt: Date.now() }];
  delete main.goals;
  fs.writeFileSync(mainFile, `${JSON.stringify(main)}\n`);
  assert.ok((await list()).some(i => i.text === 'Added by an older build'), 'the older build\'s issue is kept');
  // And written back once, so the files agree again.
  assert.ok(JSON.parse(fs.readFileSync(issuesFile, 'utf8')).issues.some((i: { text: string }) => i.text === 'Added by an older build'));
});
