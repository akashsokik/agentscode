// ACH-265 / ACH-D205: the same public refs contract for TS and Rust. The files remain TS-owned.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import http from 'node:http';
import { start, type Target } from './target.ts';

const decisions = '# Decisions\n\n## TST-D1 Old layout\n- decided by: You\n- date: 2026-12-01\n- status: replaced by TST-D2\n\nOld body.\n\n## TST-D2 Continuous conversation\n- decided by: You\n- added by: Vic\n- date: 2026-12-05\n- why: Easier to read.\n- links: abc1234, tst-n1, docs/notes.md\n\nKeep **one** conversation.\n\\## A body heading\n\n## TST-D2 Duplicate skipped\nwrong\n## TST-D0 Zero skipped\n';
const notes = '# Notes\n\n## TST-N1 Mail delivery\n- author: Vic\n- date: 2026-12-04\n\nDeliver pending mail once.\n';
const startRefs = () => start({ seed(home) {
  fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { refs: 'rust' } }));
  const dir = path.join(home, 'projects', 'TST'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'decisions.md'), decisions); fs.writeFileSync(path.join(dir, 'notes.md'), notes);
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ name: 'Orphan refs' }));
  fs.writeFileSync(path.join(dir, '.ids.json'), '{"D":2,"N":1}\n');
} });
const files = (t: Target) => Object.fromEntries(['decisions.md', 'notes.md', '.ids.json'].map(name => [name, fs.readFileSync(path.join(t.home, 'projects', 'TST', name), 'utf8')]));

test('refs index, detail, search, hand edits, malformed ids and authentication', async () => {
  const t = await startRefs();
  try {
    if (t.kind === 'rust') assert.equal((await t.http('GET', '/__core/health')).json.keyed, true);
    const before = files(t);
    const index = await t.http('GET', '/api/refs'); assert.equal(index.status, 200);
    assert.deepEqual(index.json.projects.find((p: any) => p.code === 'TST'), { code: 'TST', name: 'Orphan refs', decisions: 1, notes: 1, replaced: 1 });
    assert.deepEqual(index.json.entries.filter((e: any) => e.code === 'TST').map((e: any) => e.id), ['TST-D2', 'TST-D1', 'TST-N1']);
    const detail = await t.http('GET', '/api/refs/tst-d0002'); assert.equal(detail.status, 200);
    assert.deepEqual(detail.json, { id: 'TST-D2', code: 'TST', kind: 'D', num: 2, title: 'Continuous conversation', state: 'active', status: 'active', replaces: 'TST-D1', by: 'You', addedBy: 'Vic', date: '2026-12-05', gist: 'Keep one conversation. A body heading', mentions: 0, body: 'Keep **one** conversation.\n## A body heading', why: 'Easier to read.', links: ['abc1234', 'tst-n1', 'docs/notes.md'], commits: ['abc1234'], related: ['TST-N1'], otherLinks: ['docs/notes.md'], citations: [] });
    for (const [query, field, id] of [['conversation', 'title', 'TST-D2'], ['pending', 'body', 'TST-N1'], ['Easier', 'why', 'TST-D2'], ['abc1234', 'other', 'TST-D2']]) {
      const search = await t.http('GET', `/api/refs/search?q=${query}&code=TST`);
      assert.equal(search.status, 200); assert.equal(search.json.hits[0].entry.id, id); assert.equal(search.json.hits[0].field, field);
    }
    assert.deepEqual((await t.http('GET', '/api/refs/search?q=missing')).json, { hits: [] });
    assert.equal((await t.http('GET', '/api/refs/search?q=mail&code=../bad')).status, 400);
    assert.equal((await t.http('GET', '/api/refs/not-an-id')).status, 400);
    assert.equal((await t.http('GET', '/api/refs/TST-D99')).status, 404);
    assert.equal((await fetch(t.base + '/api/refs')).status, 401);
    const badHost = await new Promise<number>((resolve, reject) => {
      const req = http.get(t.base + '/api/refs', { headers: { host: 'evil.example', 'x-podcode-user': t.key } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
      req.on('error', reject);
    });
    assert.equal(badHost, 403);
    assert.deepEqual(files(t), before, 'reads change no file, including counters');
    fs.appendFileSync(path.join(t.home, 'projects', 'TST', 'notes.md'), '\n## TST-N2 Hand edit\nBody after startup.\n');
    assert.equal((await t.http('GET', '/api/refs/TST-N2')).json.body, 'Body after startup.');
  } finally { await t.stop(); }
});

test('Bearer ref reads and TS-owned writes preserve counters, replacements and attribution', async () => {
  const t = await startRefs();
  try {
    const agent = await t.api.createAgent({ name: 'Vic', engine: 'antigravity', projectId: null, autonomy: 'full' });
    await t.api.send(agent.id, 'Read and add refs: TST-D2');
    const turn = await t.engines.nextTurn({ engine: 'agy', text: 'Read and add refs: TST-D2' });
    const call = async (tool: string, args: unknown, token = turn.token!) => {
      const res = await fetch(t.base + '/api/comms', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ tool, args }) });
      return { status: res.status, json: await res.json() as any };
    };
    const cited = await t.http('GET', '/api/refs/TST-D2');
    assert.ok(cited.json.mentions >= 1); assert.ok(cited.json.citations.some((c: any) => c.open?.agentId === agent.id));
    const foreign = await fetch(t.base + '/api/comms', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.token}`, origin: 'https://evil.example' }, body: JSON.stringify({ tool: 'ref_get', args: { id: 'TST-N1' } }) });
    assert.equal(foreign.status, 403); await foreign.body?.cancel();
    const ownOrigin = await t.http('POST', '/api/comms', { tool: 'ref_get', args: { id: 'TST-N1' } }, { authorization: `Bearer ${turn.token}` });
    assert.equal(ownOrigin.status, 200);
    const before = files(t);
    const read = await call('ref_get', { id: 'tst-n1' });
    assert.deepEqual(read, { status: 200, json: { id: 'TST-N1', title: 'Mail delivery', body: 'Deliver pending mail once.', author: 'Vic', date: '2026-12-04', status: 'note', links: [] } });
    assert.deepEqual((await call('ref_search', { query: 'pending mail', project: 'tst' })).json.results.map((e: any) => e.id), ['TST-N1']);
    assert.deepEqual(files(t), before);
    assert.equal((await call('ref_get', { id: 'TST-N1' }, 'expired')).status, 401);
    assert.equal((await call('ref_get', { id: 'TST-N99' })).status, 404);
    assert.equal((await call('ref_get', {})).status, 400);
    assert.equal((await call('ref_search', { query: 'mail', project: 'missing project' })).status, 404);
    const note = await call('note_add', { project: 'TST', title: 'Corrected mail', body: 'New body.', replaces: 'TST-N1' });
    assert.equal(note.status, 200); assert.equal(note.json.added.id, 'TST-N2'); assert.equal(note.json.added.added_by, 'Vic');
    const decision = await call('decision_add', { project: 'TST', title: 'Next layout', decision: 'Continue plainly.', why: 'User choice.', decided_by: 'You', replaces: 'TST-D2' });
    assert.equal(decision.status, 200); assert.equal(decision.json.added.id, 'TST-D3');
    assert.equal((await call('ref_get', { id: 'TST-D2' })).json.status, 'replaced by TST-D3');
    assert.equal((await t.http('GET', '/api/refs/TST-N1')).json.state, 'replaced');
    assert.deepEqual(JSON.parse(files(t)['.ids.json']), { D: 3, N: 2 });
    assert.equal(files(t)['notes.md'], notes.replace('- date: 2026-12-04\n', '- date: 2026-12-04\n- status: outdated by TST-N2\n') + `\n## TST-N2  Corrected mail\n- author: Vic\n- date: ${note.json.added.date}\n- added by: Vic\n- links:\n\nNew body.\n`);
    assert.equal(files(t)['decisions.md'], decisions.replace('- links: abc1234, tst-n1, docs/notes.md\n', '- links: abc1234, tst-n1, docs/notes.md\n- status: replaced by TST-D3\n') + `\n## TST-D3  Next layout\n- decided by: You\n- date: ${decision.json.added.date}\n- added by: Vic\n- why: User choice.\n- status: active\n- links:\n\nContinue plainly.\n`);
    assert.equal((await call('note_add', { project: 'TST', title: '', body: 'Invalid' })).status, 400);
    assert.deepEqual(JSON.parse(files(t)['.ids.json']), { D: 3, N: 2 }, 'failed writes spend no id');
    await turn.complete('Done.');
  } finally { await t.stop(); }
});
