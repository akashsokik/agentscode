import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HttpError } from '../server/errors.ts';
import { ProjectRefs } from '../server/projectRefs.ts';
import { harness, projectDir, settle, tempDir } from './helpers.ts';

const status = (e: unknown) => (e instanceof HttpError ? e.status : 0);

test('agents add, read and search notes through the tools, and see the index in their instructions', async () => {
  const h = harness();
  fs.mkdirSync(path.join(h.store.dataDir, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(h.store.dataDir, 'projects', 'codes.json'), JSON.stringify({ 'acme-web': 'ACM', backend: 'BKE' }));
  const web = h.manager.addProject({ path: projectDir(h.dir, 'acme-web') });
  const other = h.manager.addProject({ path: projectDir(h.dir, 'backend') });
  assert.equal(web.code, 'ACM');
  assert.equal(other.code, 'BKE');
  h.manager.renameProject(web.id, { name: 'Web' });
  assert.equal(h.manager.project(web.id).code, 'ACM', 'a rename keeps the code');

  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const nova = await h.manager.create({ name: 'Nova', engine: 'codex', projectId: null });
  const boss = await h.manager.createSuper();
  for (const agent of [ada, nova, boss]) h.manager.send(agent.id, 'Go.');
  await settle();
  const runner = (id: string) => h.runner(id);
  for (const agent of [ada, nova, boss]) runner(agent.id).ctx.instructions!();
  const call = (id: string, tool: string, args: Record<string, unknown>) => h.manager.commsTool(runner(id).ctx.commsToken!, tool, args);

  const added = await call(ada.id, 'decision_add', { project: 'acm', title: 'No shadows', decision: 'No shadows anywhere in the UI.', why: 'The user asked.', decided_by: 'You' }) as { added: { id: string } };
  assert.equal(added.added.id, 'ACM-D1');
  const replaced = await call(ada.id, 'decision_add', { project: 'Web', title: 'Soft shadows on menus only', decision: 'Menus may cast a faint shadow.', why: 'The user changed their mind.', decided_by: 'You', replaces: 'ACM-D1' }) as { added: { id: string }; replaced: string };
  assert.equal(replaced.added.id, 'ACM-D2');
  assert.equal(replaced.replaced, 'ACM-D1');
  const noted = await call(nova.id, 'note_add', { project: 'BKE', title: 'Build needs Node 24', body: 'Older Node fails on import attributes.' }) as { added: { id: string; author: string } };
  assert.deepEqual([noted.added.id, noted.added.author], ['BKE-N1', 'Nova']);
  await call(nova.id, 'decision_add', { project: 'ALL', title: 'Reviewer before the user', decision: 'Every dev task goes through a reviewer.', why: 'Standing approval.', decided_by: 'You' });

  assert.equal((await call(nova.id, 'ref_get', { id: 'acm-d1' }) as { status: string }).status, 'replaced by ACM-D2');
  await assert.rejects(call(nova.id, 'ref_get', { id: 'ACM-D9' }), e => status(e) === 404);
  const found = await call(nova.id, 'ref_search', { query: 'shadow', project: 'ACM' }) as { results: { id: string }[] };
  assert.deepEqual(found.results.map(r => r.id), ['ACM-D2', 'ACM-D1']);
  assert.deepEqual((await call(nova.id, 'ref_search', { query: 'node' }) as { results: { id: string }[] }).results.map(r => r.id), ['BKE-N1']);
  await assert.rejects(call(nova.id, 'note_add', { project: 'nowhere', title: 'x', body: 'y' }), e => status(e) === 404);
  await assert.rejects(call(nova.id, 'decision_add', { project: 'ACM', title: 'No why', decision: 'x', decided_by: 'You' }), e => status(e) === 400);

  // Ada, on the project: its index and ALL's; not BKE's.
  const adaText = runner(ada.id).ctx.instructions!();
  assert.match(adaText, /Web \(ACM\):\n- ACM-D2 Soft shadows on menus only \(active; decided by You, added by Ada\)\n- ACM-D1 No shadows \(replaced by ACM-D2; decided by You, added by Ada\)/);
  assert.match(adaText, /All projects \(ALL\):\n- ALL-D1 Reviewer before the user \(active; decided by You, added by Nova\)/);
  assert.doesNotMatch(adaText, /BKE-N1/);
  // Nova, across projects: ALL's index and counts per project.
  const novaText = runner(nova.id).ctx.instructions!();
  assert.match(novaText, /ALL-D1 Reviewer before the user/);
  assert.match(novaText, /- Web \(ACM\): 1 active decision \(2 in all\), 0 notes/);
  assert.match(novaText, /- backend \(BKE\): 0 active decisions \(0 in all\), 1 note/);
  assert.doesNotMatch(novaText, /ACM-D2/);
  // The SuperAgent: every index.
  const bossText = runner(boss.id).ctx.instructions!();
  for (const id of ['ALL-D1', 'ACM-D2', 'ACM-D1', 'BKE-N1']) assert.ok(bossText.includes(id), id);

  // A new entry reaches the others on their next turn, once; the writer already knows.
  await call(boss.id, 'note_add', { project: 'ACM', title: 'Shadow audit done', body: 'Checked every panel.' });
  assert.doesNotMatch(runner(boss.id).ctx.preparePrompt!('Next.'), /Shadow audit done/);
  assert.match(runner(ada.id).ctx.preparePrompt!('Next.'), /ACM-N1 Shadow audit done \(note; added by SuperAgent\)/);
  assert.doesNotMatch(runner(ada.id).ctx.preparePrompt!('Again.'), /Shadow audit done/);

  // The files are where agent memory lives, under the data folder.
  assert.ok(fs.existsSync(path.join(h.store.dataDir, 'projects', 'ACM', 'decisions.md')));
  assert.ok(fs.existsSync(path.join(h.store.dataDir, 'projects', 'BKE', 'notes.md')));
});

test('codes are assigned on load to projects from before codes, and a seed file in the data folder is applied once', async () => {
  const dir = tempDir('state');
  const dataDir = path.join(dir, '.podcode');
  fs.mkdirSync(path.join(dataDir, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'projects', 'codes.json'), JSON.stringify({ 'docs-site': 'DOC' }));
  const projects = ['acme-web-app', 'docs-site', 'lonely'].map((name, i) => ({ id: `p${i}`, name, path: projectDir(dir, name), createdAt: 0, exists: true, isGit: false }));
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ version: 1, agents: [], projects, settings: {}, messages: [], conversations: [] }));
  fs.writeFileSync(path.join(dataDir, 'projects', 'seed.json'), JSON.stringify([
    { key: 'x', project: 'AWA', type: 'decision', title: 'Seeded', decision: 'Seeded once.', decided_by: 'You', date: '2026-11-09' },
  ]));
  const { Store } = await import('../server/store.ts');
  const { AgentManager } = await import('../server/manager.ts');
  const boot = () => {
    const store = new Store(dataDir);
    store.load();
    const available = { available: true, path: '/usr/bin/false', version: '0.0.0' };
    const manager = new AgentManager(store, { broadcast: () => {} }, { claude: available, codex: available, orcacode: available, antigravity: available }, { createRunner: () => { throw new Error('no runs'); }, worktreesRoot: path.join(dir, 'worktrees') });
    manager.init();
    store.flush();
    return { store, manager };
  };
  const first = boot();
  assert.deepEqual([...first.store.projects.values()].map(p => p.code), ['AWA', 'DOC', 'LON']);
  const second = boot();
  assert.deepEqual([...second.store.projects.values()].map(p => p.code), ['AWA', 'DOC', 'LON'], 'codes are kept');
  const refs = new ProjectRefs(path.join(dataDir, 'projects'));
  assert.deepEqual(refs.entries('AWA', 'D').map(e => e.id), ['AWA-D1']);
});
