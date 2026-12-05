// ACH-262 (ACH-D206): the stateless files family through the same HTTP routes on every target.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { start, type Target } from './target.ts';

const filesTarget = () => start({ seed(home) {
  fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { files: 'rust' } }));
} });
const route = (name: string, project: string, file = '') => `/api/${name}?project=${project}&path=${encodeURIComponent(file)}`;
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Contract', '-c', 'user.email=contract@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
}
async function raw(t: Target, url: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = http.get(t.base + url, { headers }, res => { res.resume(); resolve(res.statusCode!); });
    req.once('error', reject);
  });
}

test('files: tree, bounded text/binary reads, listing and realpath containment', async () => {
  const t = await filesTarget();
  try {
    const root = t.dir('files');
    fs.mkdirSync(path.join(root, 'src'));
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.writeFileSync(path.join(root, 'src/main.ts'), 'hello\n');
    fs.writeFileSync(path.join(root, 'binary'), Buffer.from([0, 1, 2]));
    fs.writeFileSync(path.join(root, 'large'), 'x'.repeat(1024 * 1024 + 1));
    fs.writeFileSync(path.join(root, 'space name'), 'space');
    fs.writeFileSync(path.join(root, '..', 'outside'), 'secret');
    fs.symlinkSync('../outside', path.join(root, 'escape'));
    fs.symlinkSync('src/main.ts', path.join(root, 'inside'));
    const p = await t.api.addProject({ path: root });
    await t.idle();
    const tree = await t.http('GET', route('files/tree', p.id));
    assert.equal(tree.status, 200);
    assert.equal(tree.json.root, p.path);
    assert.equal(tree.json.path, '');
    assert.deepEqual(tree.json.entries.map((e: { name: string }) => e.name), ['src', 'binary', 'escape', 'inside', 'large', 'space name']);
    assert.deepEqual((await t.http('GET', route('files/read', p.id, 'src/main.ts'))).json,
      { path: 'src/main.ts', size: 6, binary: false, truncated: false, text: 'hello\n' });
    const cached = await t.http('GET', route('files/read', p.id, 'src/main.ts'));
    const expected = JSON.stringify({ path: 'src/main.ts', size: 6, binary: false, truncated: false, text: 'hello\n' });
    assert.equal(cached.text, expected);
    const etag = `W/"${Buffer.byteLength(expected).toString(16)}-${createHash('sha1').update(expected).digest('base64').slice(0, 27)}"`;
    assert.equal(cached.headers.get('etag'), etag);
    assert.equal(await raw(t, route('files/read', p.id, 'src/main.ts'), { 'x-podcode-user': t.key, 'If-None-Match': etag }), 304);
    assert.equal((await t.http('GET', route('files/read', p.id, 'inside'))).json.path, 'src/main.ts');
    assert.deepEqual((await t.http('GET', route('files/read', p.id, 'binary'))).json,
      { path: 'binary', size: 3, binary: true, truncated: false, text: '' });
    const large = (await t.http('GET', route('files/read', p.id, 'large'))).json;
    assert.equal(large.truncated, true); assert.equal(large.text.length, 1024 * 1024); assert.equal(large.size, 1024 * 1024 + 1);
    for (const file of ['escape', '../outside', path.join(root, '..', 'outside')]) {
      const response = await t.http('GET', route('files/read', p.id, file));
      assert.equal(response.status, 403); assert.deepEqual(response.json, { error: 'That path is outside the workspace.' });
    }
    for (const file of ['missing', '../missing']) assert.equal((await t.http('GET', route('files/read', p.id, file))).status, 404);
    assert.equal((await t.http('GET', route('files/read', p.id, 'src'))).status, 400);
    assert.equal((await t.http('GET', route('files/tree', p.id, 'binary'))).status, 400);
    assert.deepEqual((await t.http('GET', route('files/list', p.id))).json,
      { files: ['binary', 'large', 'src/main.ts'], truncated: false });
    const head = await t.http('HEAD', route('files/read', p.id, 'src/main.ts'));
    assert.equal(head.status, 200); assert.equal(head.text, '');
  } finally { await t.stop(); }
});

test('files: known agents resolve their workspace, and unknown selectors and missing keys stay refused', async () => {
  const t = await filesTarget();
  try {
    const agent = await t.api.createAgent({ name: 'Files', engine: 'claude', projectIds: null });
    const root = path.join(agent.home, 'workspace');
    fs.writeFileSync(path.join(root, 'note'), 'agent workspace');
    await t.idle();
    const url = `/api/files/read?agent=${agent.id}&path=note`;
    assert.equal((await t.http('GET', url)).json.text, 'agent workspace');
    assert.equal((await t.http('GET', '/api/files/read?agent=missing&path=note')).status, 404);
    assert.equal((await t.http('GET', '/api/files/read?project=missing&path=note')).status, 404);
    assert.equal((await t.http('GET', '/api/files/read?path=note')).status, 400);
    assert.equal(await raw(t, url, {}), 401);
    assert.equal(await raw(t, url, { 'x-podcode-user': 'wrong' }), 401);
    assert.equal(await raw(t, url, { Host: 'evil.example', 'x-podcode-user': t.key }), 403);
    assert.equal((await t.http('GET', '/API/files/read')).status, 404);
  } finally { await t.stop(); }
});

test('files: folder picker and mkdir preserve lexical paths, hidden flags and project markers', async () => {
  const t = await filesTarget();
  try {
    const root = t.dir('picker');
    fs.mkdirSync(path.join(root, 'project'));
    fs.writeFileSync(path.join(root, 'project', 'Cargo.toml'), '');
    fs.mkdirSync(path.join(root, '.hidden'));
    fs.symlinkSync('project', path.join(root, 'linked'));
    const get = (dir: string, hidden = false) => t.http('GET', `/api/fs?path=${encodeURIComponent(dir)}${hidden ? '&hidden=1' : ''}`);
    const listed = await get(root);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json, { path: root, parent: path.dirname(root), dirs: [
      { name: 'linked', path: path.join(root, 'linked'), isProject: true },
      { name: 'project', path: path.join(root, 'project'), isProject: true },
    ] });
    assert.equal((await get(root, true)).json.dirs.length, 3);
    assert.equal((await get(path.join(root, 'linked'))).json.path, path.join(root, 'linked'));
    const made = await t.http('POST', '/api/fs/mkdir', { path: path.join(root, 'new', 'nested') });
    assert.equal(made.status, 201); assert.deepEqual(made.json, { path: path.join(root, 'new', 'nested') });
    assert.ok(fs.statSync(made.json.path).isDirectory());
    assert.equal((await t.http('POST', '/api/fs/mkdir', {})).status, 400);
    const denied = path.join(root, 'denied');
    assert.equal((await t.http('POST', '/api/fs/mkdir', { path: denied }, { Origin: 'https://evil.example' })).status, 403);
    assert.ok(!fs.existsSync(denied));
    assert.equal((await get(path.join(root, 'missing'))).status, 400);
  } finally { await t.stop(); }
});

test('files: Git preserves rename, untracked counts, literal paths and subtree paths without running filters', async () => {
  const t = await filesTarget();
  try {
    const root = t.dir('git');
    git(root, 'init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'sub/old'), 'one\ntwo\n');
    fs.writeFileSync(path.join(root, 'sub/tracked'), 'before\n');
    fs.writeFileSync(path.join(root, '.gitattributes'), '* filter=contract\n');
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'base');
    git(root, 'mv', 'sub/old', 'sub/renamed');
    fs.writeFileSync(path.join(root, 'sub/tracked'), 'after\n');
    fs.writeFileSync(path.join(root, 'sub/:!literal'), 'new\nsecond\n');
    const marker = path.join(root, 'filter-ran');
    git(root, 'config', 'filter.contract.clean', `touch '${marker}'; cat`);
    git(root, 'config', 'filter.contract.required', 'true');
    const p = await t.api.addProject({ path: path.join(root, 'sub') });
    await t.idle();
    const response = await t.http('GET', route('git/status', p.id));
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, { root: p.path, isRepo: true, branch: 'main', files: [
      { path: 'renamed', status: 'R', added: 0, removed: 0, from: 'old' },
      { path: 'tracked', status: 'M', added: 1, removed: 1 },
      { path: ':!literal', status: '??', added: 2, removed: 0 },
    ], added: 3, removed: 1, commits: null });
    const diff = await t.http('GET', route('git/diff', p.id, ':!literal'));
    assert.equal(diff.status, 200); assert.equal(diff.json.status, '??'); assert.match(diff.json.diff, /\+new\n\+second/);
    assert.equal((await t.http('GET', route('git/diff', p.id, '../.gitattributes'))).status, 403);
    assert.ok(!fs.existsSync(marker), 'status/diff must not execute a repository filter');
    assert.deepEqual((await t.http('GET', route('files/list', p.id))).json.files, [':!literal', 'renamed', 'tracked']);
  } finally { await t.stop(); }
});
