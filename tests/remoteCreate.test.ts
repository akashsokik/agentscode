import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { REMOTE_CAPABILITIES, REMOTE_CREATE_FIELDS, REMOTE_PROTOCOL, REMOTE_TOKEN_PROTOCOL_PREFIX, type RemoteFolderListing, type RemoteHello } from '../shared/remote.ts';
import type { Agent, CreateAgentRequest, Project, ServerEvent } from '../shared/types.ts';
import { gitEnv, tempDir } from './helpers.ts';

// ACH-92 (ACH-D127, ACH-D128, ACH-D129): a paired device creates and removes agents on this Mac
// and adds one of its folders as a project. The remote listener on 127.0.0.1 with the Host a
// paired device sends, as in tests/remoteServer.test.ts. The folder rules get a temporary home.

import { startRust, replaceStandIn } from './contract/target.ts';
import { pairingLink, turnOn, STANDS_FOR } from './contract/remoteDevice.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();
const SUPER_LOCAL_ROUTES = [
 ['get','/api/agents/:id/memory'], ['patch','/api/agents/:id/memory/:entryId'],
 ['delete','/api/agents/:id/memory/:entryId'], ['get','/api/agents/:id/dreams'],
 ['post','/api/agents/:id/dream'], ['post','/api/agents/:id/dreams/:dreamId/undo'],
 ['post','/api/agents/:id/soul-proposal'],
] as const;


const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });

/** A home folder like a Mac user's: projects, a hidden folder, Library, PodCode's data folder, a file, and links in and out. */
function makeHome(home: string) {
  home = fs.realpathSync(home);
  const outside = fs.realpathSync(tempDir('remote-outside'));
  for (const dir of ['Code/app', 'Code/plain', 'Documents', '.ssh', 'Library/Keychains']) fs.mkdirSync(path.join(home, dir), { recursive: true });
  fs.writeFileSync(path.join(home, 'notes.txt'), 'a file\n');
  fs.writeFileSync(path.join(home, '.ssh', 'config'), 'a hidden file\n');
  fs.symlinkSync(outside, path.join(home, 'Escape'));
  fs.symlinkSync(path.join(home, 'Code', 'app'), path.join(home, 'AppLink'));
  fs.symlinkSync(path.join(home, '.ssh'), path.join(home, 'Keys'));
  git(path.join(home, 'Code', 'app'), 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(home, 'Code', 'app', 'a.txt'), 'one\n');
  git(path.join(home, 'Code', 'app'), 'add', '.');
  git(path.join(home, 'Code', 'app'), 'commit', '-q', '-m', 'first');
  // The data folder is not a hidden one here (PODCODE_HOME can be anywhere): refused by its own rule.
  return { home, outside };
}

async function boot() {
  const t = await startRust({ env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR }, seed: (_data, run) => {
    // This test's original full create uses this model and Fast; advertise both in the isolated CLI.
    const fixture = path.join(run, 'claude-create-fixture.mjs');
    const source = fs.readFileSync(new URL('./contract/engine/stub.mjs', import.meta.url), 'utf8')
      .replace("const STUB_MODEL = 'stub-model';", "const STUB_MODEL = 'claude-opus-5-5';")
      .replace("supportedEffortLevels: ['low', 'medium', 'high']", "supportsFastMode: true, supportedEffortLevels: ['low', 'medium', 'high']");
    fs.writeFileSync(fixture, source);
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    replaceStandIn(run, 'claude', '#!/bin/sh\n. "$(dirname "$0")/hub.env"\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + ' claude "$@"\n');
  } });
  try {
    await t.api.call('POST', '/api/models/refresh');
    const {home, outside} = makeHome(path.join(t.run,'home'));
    const port = await turnOn(t);
    const link = await pairingLink(t);
    const paired = await call(port,'POST','/api/remote/pair',{body:{code:link.split('#')[1],name:'M3 laptop'}});
    assert.equal(paired.status,201);
    const app = await t.api.addProject({path:path.join(home,'Code','app')});
    const plain = await t.api.addProject({path:path.join(home,'Code','plain')});
    return {t,port,home,outside,app,plain,token:paired.body.token as string,deviceId:paired.body.device.id as string,
      close:async()=>{await t.stop();fs.rmSync(outside,{recursive:true,force:true});}};
  } catch(error) {await t.stop();throw error;}
}

interface Reply { status: number; body: any }

function call(port: number, method: string, url: string, options: { token?: string; body?: unknown; raw?: string } = {}): Promise<Reply> {
  const payload = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: url, agent: false,
      headers: { Host: `${STANDS_FOR}:${port}`, ...(payload ? { 'Content-Type': 'application/json' } : {}), ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}) },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('the ACH-92 routes need a device token: none, a wrong one or a revoked one is 401', async () => {
  const h = await boot();
  try {
    const routes: [string, string, unknown?][] = [
      ['POST', '/api/agents', { name: 'Remy', engine: 'claude', projectIds: [h.app.id] }],
      ['DELETE', '/api/agents/whatever'],
      ['POST', '/api/projects', { path: path.join(h.home, 'Documents') }],
      ['GET', '/api/remote/folders'],
    ];
    const flipped = h.token.slice(0, -1) + (h.token.endsWith('A') ? 'B' : 'A');
    for (const [method, url, body] of routes) {
      assert.equal((await call(h.port, method, url, { body })).status, 401, `${method} ${url} without a token`);
      assert.equal((await call(h.port, method, url, { body, token: flipped })).status, 401, `${method} ${url} with a wrong token`);
    }
    assert.equal((await h.t.http('DELETE', `/api/remote/devices/${h.deviceId}`)).status, 204);
    for (const [method, url, body] of routes) assert.equal((await call(h.port, method, url, { body, token: h.token })).status, 401, `${method} ${url} after revoke`);
    assert.equal((await h.t.api.state()).agents.length, 0, 'nothing was created');
    assert.equal((await h.t.api.state()).projects.length, 2, 'no project was added');
  } finally {
    await h.close();
  }
});

test('hello lists what this PodCode can do from another Mac', async () => {
  const h = await boot();
  try {
    const hello = (await call(h.port, 'GET', '/api/remote/hello', { token: h.token })).body as RemoteHello;
    assert.deepEqual(hello.capabilities, [...REMOTE_CAPABILITIES]);
  } finally {
    await h.close();
  }
});

test('create takes every field a local create takes (ACH-D129), checked as locally; any other key is 403', async () => {
  const h = await boot();
  try {
    // Exactly the keys of a local create.
    const local: Record<keyof CreateAgentRequest, true> = {
      name: true, engine: true, projectIds: true, projectId: true, model: true, effort: true, serviceTier: true, autonomy: true,
      useMcp: true, role: true, instructions: true, avatar: true, worktree: true, branch: true, task: true, mentionHints: true,
    };
    assert.deepEqual([...REMOTE_CREATE_FIELDS].sort(), Object.keys(local).sort());

    // Full settings: bypass autonomy, a role, instructions, MCP, a worktree on its own branch, a first task.
    const full = await call(h.port, 'POST', '/api/agents', {
      token: h.token,
      body: {
        name: 'Remy', engine: 'claude', projectIds: [h.app.id], model: 'claude-opus-5-5', effort: 'high', serviceTier: 'fast',
        autonomy: 'full', role: 'reviewer', instructions: 'Review it all.', useMcp: true, avatar: { shape: 'disc', color: 'teal', eyes: 'round' },
        worktree: true, branch: 'remy/review', task: 'Look at a.txt', mentionHints: [],
      },
    });
    assert.equal(full.status, 201, JSON.stringify(full.body));
    const remy = full.body as Agent;
    assert.equal(remy.autonomy, 'full');
    assert.equal(remy.role, 'reviewer');
    assert.equal(remy.instructions, 'Review it all.');
    assert.equal(remy.useMcp, true);
    assert.equal(remy.serviceTier, 'fast', 'the service tier is set at create');
    assert.equal(remy.model, 'claude-opus-5-5');
    assert.equal(remy.worktree?.branch, 'remy/review');
    assert.deepEqual(remy.avatar, { shape: 'disc', color: 'teal', eyes: 'round' });
    assert.match((await h.t.engines.nextTurn({text:'Look at a.txt'})).prompt, /Look at a\.txt/, 'the first task went out');

    // No project: all of this Mac's projects, as locally.
    const all = await call(h.port, 'POST', '/api/agents', { token: h.token, body: { name: 'Ally', engine: 'claude', projectIds: null } });
    assert.equal(all.status, 201, JSON.stringify(all.body));
    assert.equal((all.body as Agent).projectIds, null);

    // Defaults: what a local create gives.
    const plain = await call(h.port, 'POST', '/api/agents', { token: h.token, body: { name: 'Dev', engine: 'claude', projectIds: [h.plain.id] } });
    assert.equal(plain.status, 201);
    assert.equal((plain.body as Agent).role, 'dev');
    assert.equal((plain.body as Agent).autonomy, 'edits');
    assert.equal((plain.body as Agent).useMcp, false);

    // Anything that is not a field of a local create: 403, before anything is made.
    const before = (await h.t.api.state()).agents.length;
    const base = { name: 'X', engine: 'claude', projectIds: [h.app.id] };
    for (const [label, raw] of [
      ['an unknown key', JSON.stringify({ ...base, home: '/tmp' })],
      ['permissionMode, which no local create has', JSON.stringify({ ...base, permissionMode: 'bypassPermissions' })],
      ['__proto__', `{"name":"X","engine":"claude","projectIds":["${h.app.id}"],"__proto__":{"role":"super"}}`],
      ['constructor', JSON.stringify({ ...base, constructor: { prototype: {} } })],
      ['machineId, which only this Mac\'s own client reads', JSON.stringify({ ...base, machineId: 'mach_00000000' })],
    ] as const) {
      const refused = await call(h.port, 'POST', '/api/agents', { token: h.token, raw });
      assert.equal(refused.status, 403, label);
      assert.equal(refused.body.code, 'field-not-allowed', label);
      assert.doesNotMatch(refused.body.error, /this (Mac|machine)/i, label);
    }
    assert.equal((await call(h.port, 'POST', '/api/agents', { token: h.token, raw: '[1,2]' })).status, 400, 'not an object');

    // The local checks still hold.
    const checks: [string, Record<string, unknown>][] = [
      ['a project that is not here', { ...base, projectIds: ['nope'] }],
      ['a worktree in a folder that is not git', { ...base, projectIds: [h.plain.id], worktree: true }],
      ['a worktree with no project', { ...base, projectIds: null, worktree: true }],
      ['the SuperAgent\'s role', { ...base, role: 'super' }],
      ['an engine that is not one', { ...base, engine: 'gpt' }],
    ];
    for (const [label, body] of checks) assert.equal((await call(h.port, 'POST', '/api/agents', { token: h.token, body })).status, 400, label);
    assert.equal((await h.t.api.state()).agents.length, before, 'nothing made by a refused create');
  } finally {
    await h.close();
  }
});

test('delete: keep by default, remove or discard as locally; never the SuperAgent', async () => {
  const h = await boot();
  try {
    const make = async (name: string) => (await h.t.api.createAgent({ name, engine: 'claude', projectIds: [h.app.id], worktree: true })).id;
    const kept = await make('Kept');
    const keptPath = (await h.t.api.state()).agents.find((a: { id: string; worktree?: { path: string } }) => a.id === kept)!.worktree!.path;
    assert.equal((await call(h.port, 'DELETE', `/api/agents/${kept}`, { token: h.token })).status, 204);
    assert.ok(fs.existsSync(keptPath), 'the worktree is kept by default');
    const removed = await make('Removed');
    const removedPath = (await h.t.api.state()).agents.find((a: { id: string; worktree?: { path: string } }) => a.id === removed)!.worktree!.path;
    assert.equal((await call(h.port, 'DELETE', `/api/agents/${removed}?worktree=remove`, { token: h.token })).status, 204);
    assert.ok(!fs.existsSync(removedPath));
    const discarded = await make('Discarded');
    const discardedPath = (await h.t.api.state()).agents.find((a: { id: string; worktree?: { path: string } }) => a.id === discarded)!.worktree!.path;
    fs.writeFileSync(path.join(discardedPath, 'a.txt'), 'uncommitted\n');
    assert.equal((await call(h.port, 'DELETE', `/api/agents/${discarded}?worktree=remove`, { token: h.token })).status, 409, 'remove stops at uncommitted changes, as locally');
    assert.equal((await call(h.port, 'DELETE', `/api/agents/${discarded}?worktree=discard`, { token: h.token })).status, 204);
    assert.ok(!fs.existsSync(discardedPath));
    assert.equal((await call(h.port, 'DELETE', `/api/agents/${await make('Odd')}?worktree=shred`, { token: h.token })).status, 400);
    assert.equal((await call(h.port, 'DELETE', '/api/agents/nope', { token: h.token })).status, 404);

    const sup = await h.t.api.createSuper();
    const refused = await call(h.port, 'DELETE', `/api/agents/${sup.id}`, { token: h.token });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'super-not-allowed');
    assert.doesNotMatch(refused.body.error, /this (Mac|machine)/i);
    assert.ok((await h.t.api.state()).agents.some((a: { id: string }) => a.id === sup.id), 'the SuperAgent stays');
  } finally {
    await h.close();
  }
});

test('add a project: an existing folder in the home, by its real path; never created, never hidden, Library or the data folder', async () => {
  const h = await boot();
  try {
    const add = (body: unknown) => call(h.port, 'POST', '/api/projects', { token: h.token, body });
    const refusals: [string, unknown, number, string][] = [
      ['a relative path', { path: 'Documents' }, 400, 'path-not-absolute'],
      ['a ~ path', { path: '~/Documents' }, 400, 'path-not-absolute'],
      ['no path', {}, 400, 'path-not-absolute'],
      ['a path that is not text', { path: ['/'] }, 400, 'path-not-absolute'],
      ['a folder that does not exist', { path: path.join(h.home, 'Nope') }, 404, 'folder-not-found'],
      ['a file', { path: path.join(h.home, 'notes.txt') }, 400, 'not-a-folder'],
      ['a link out of the home', { path: path.join(h.home, 'Escape') }, 400, 'folder-outside-home'],
      ['a folder outside the home', { path: h.outside }, 400, 'folder-outside-home'],
      ['.. out of the home', { path: path.join(h.home, 'Code', '..', '..') }, 400, 'folder-outside-home'],
      // Outside the home it is the same 400 on every platform, whether a folder, a file or nothing is
      // there: macOS's system folders, Linux's, a file, and folders that do not exist (ACH-172).
      ['a system folder', { path: '/System' }, 400, 'folder-outside-home'],
      ['/private/etc', { path: '/private/etc' }, 400, 'folder-outside-home'],
      ['/Library', { path: '/Library' }, 400, 'folder-outside-home'],
      ['/etc', { path: '/etc' }, 400, 'folder-outside-home'],
      ['/usr/bin', { path: '/usr/bin' }, 400, 'folder-outside-home'],
      ['/', { path: '/' }, 400, 'folder-outside-home'],
      ['a folder outside the home that does not exist', { path: '/no-such-folder-ach172' }, 400, 'folder-outside-home'],
      ['a missing folder next to the home', { path: path.join(path.dirname(h.home), 'no-such-sibling-ach172') }, 400, 'folder-outside-home'],
      ['a missing folder through a link out of the home', { path: path.join(h.home, 'Escape', 'no-such-folder-ach172') }, 400, 'folder-outside-home'],
      ['a file outside the home', { path: '/etc/hosts' }, 400, 'folder-outside-home'],
      ['the home itself', { path: h.home }, 400, 'folder-is-home'],
      ['a hidden folder', { path: path.join(h.home, '.ssh') }, 400, 'folder-hidden'],
      ['a link to a hidden folder', { path: path.join(h.home, 'Keys') }, 400, 'folder-hidden'],
      ['~/Library', { path: path.join(h.home, 'Library', 'Keychains') }, 400, 'folder-library'],
      ['~/library, another case of it', { path: path.join(h.home, 'library') }, 400, 'folder-library'],
      // Reserved by name, in any case, before whether anything is there: the same 400 on a disk that
      // ignores case (macOS) and on one that does not (Linux, where ~/library is not ~/Library) (ACH-192).
      ['~/LIBRARY, in capitals', { path: path.join(h.home, 'LIBRARY', 'Keychains') }, 400, 'folder-library'],
      ['a missing folder in ~/library', { path: path.join(h.home, 'library', 'no-such-ach192') }, 400, 'folder-library'],
      ['a missing hidden folder', { path: path.join(h.home, '.no-such-ach192') }, 400, 'folder-hidden'],
      ['a missing folder in a hidden one', { path: path.join(h.home, '.ssh', 'no-such-ach192') }, 400, 'folder-hidden'],
      ['a missing folder through a link to a hidden one', { path: path.join(h.home, 'Keys', 'no-such-ach192') }, 400, 'folder-hidden'],
      ['a file in a hidden folder', { path: path.join(h.home, '.ssh', 'config') }, 400, 'folder-hidden'],
    ];
    for (const [label, body, status, code] of refusals) {
      const refused = await add(body);
      assert.equal(refused.status, status, label);
      assert.equal(refused.body.code, code, label);
      assert.doesNotMatch(refused.body.error, /this (Mac|machine)/i, `${label}: the other Mac's page shows it as it is`);
    }
    // create, or any other key: 403, and no folder is made.
    const created = await add({ path: path.join(h.home, 'Fresh'), create: true });
    assert.equal(created.status, 403);
    assert.equal(created.body.code, 'field-not-allowed');
    assert.ok(!fs.existsSync(path.join(h.home, 'Fresh')));
    assert.equal((await h.t.api.state()).projects.length, 2, 'no project was added by a refusal');

    const docs = await add({ path: path.join(h.home, 'Documents'), name: 'Docs' });
    assert.equal(docs.status, 201, JSON.stringify(docs.body));
    assert.equal((docs.body as Project).path, path.join(h.home, 'Documents'));
    assert.equal((docs.body as Project).name, 'Docs');
    // A link inside the home is added as the folder it points to.
    const linked = await add({ path: path.join(h.home, 'AppLink') });
    assert.equal(linked.status, 409, 'it is Code/app, already a project');
    assert.equal((await add({ path: path.join(h.home, 'Documents'), name: 42 })).status, 400);
  } finally {
    await h.close();
  }
});

test('the folder picker: folders only, inside the home, without hidden ones, Library, the data folder or links out', async () => {
  const h = await boot();
  try {
    const list = (query = '') => call(h.port, 'GET', `/api/remote/folders${query}`, { token: h.token });
    const top = await list();
    assert.equal(top.status, 200);
    const listing = top.body as RemoteFolderListing;
    assert.equal(listing.path, h.home);
    assert.equal(listing.parent, null);
    assert.deepEqual(listing.dirs.map(d => d.name), ['AppLink', 'Code', 'Documents'], 'no file, hidden folder, Library, data folder or link out');
    assert.equal(listing.dirs.find(d => d.name === 'AppLink')?.path, path.join(h.home, 'Code', 'app'), 'a link shows its real path');
    assert.equal(listing.truncated, false);

    const code = (await list(`?path=${encodeURIComponent(path.join(h.home, 'Code'))}`)).body as RemoteFolderListing;
    assert.deepEqual(code.dirs.map(d => d.name), ['app', 'plain']);
    assert.equal(code.parent, h.home);

    for (const [label, query, status, expected] of [
      ['outside', h.outside, 400, 'folder-outside-home'],
      ['a link out', path.join(h.home, 'Escape'), 400, 'folder-outside-home'],
      ['/', '/', 400, 'folder-outside-home'],
      ['hidden', path.join(h.home, '.ssh'), 400, 'folder-hidden'],
      ['Library', path.join(h.home, 'Library'), 400, 'folder-library'],
      ['library, another case of it', path.join(h.home, 'library'), 400, 'folder-library'],
      ['relative', 'Code', 400, 'path-not-absolute'],
      ['missing', path.join(h.home, 'Nope'), 404, 'folder-not-found'],
      ['a file', path.join(h.home, 'notes.txt'), 400, 'not-a-folder'],
    ] as const) {
      const refused = await list(`?path=${encodeURIComponent(query)}`);
      assert.equal(refused.status, status, label);
      assert.equal(refused.body.code, expected, label);
      assert.doesNotMatch(refused.body.error, /this (Mac|machine)/i, label);
    }
    assert.equal((await list('?path=a&path=b')).status, 400, 'one path only');

    // The custom cap and in-home data-dir vectors are in r14_ach555/remote_create.rs.

  } finally {
    await h.close();
  }
});

test('the SuperAgent\'s memory, dreams and soul stay on its own Mac: each route is 403 for it, and its events never reach a paired socket', async () => {
  const h = await boot();
  try {
    const sup = await h.t.api.createSuper();
    const agent = await h.t.api.createAgent({ name: 'Ivy', engine: 'claude', projectIds: [h.app.id] });
    const fill = (route: string, id: string) => route.replace(':id', id).replace(/:(\w+)/g, 'x');
    assert.equal(SUPER_LOCAL_ROUTES.length, 7);
    for (const [method, route] of SUPER_LOCAL_ROUTES) {
      const reply = await call(h.port, method.toUpperCase(), fill(route, sup.id), { token: h.token, body: method === 'get' ? undefined : { text: 'x', action: 'accept' } });
      assert.equal(reply.status, 403, `${method} ${route}`);
      assert.equal(reply.body.code, 'super-not-allowed', `${method} ${route}`);
      assert.doesNotMatch(reply.body.error, /this (Mac|machine)/i);
    }
    // Other agents: as before (ACH-100).
    assert.equal((await call(h.port, 'GET', `/api/agents/${agent.id}/memory`, { token: h.token })).status, 200);
    assert.equal((await call(h.port, 'GET', `/api/agents/${agent.id}/dreams`, { token: h.token })).status, 200);
    // Without a token it is still 401, before any of this.
    assert.equal((await call(h.port, 'GET', `/api/agents/${sup.id}/memory`)).status, 401);

    // Exact memory/soulProposal Hub filtering is asserted by the native remote_create test.

  } finally {
    await h.close();
  }
});

// ACH-555: keep the original mocked dream-list/undo HTTP assertions on native routes as well as
// the literal projection test (which retains the original undoneAt=2 value).
test('remote dream list and undo succeed without leaking the host profile', async () => {
  const h=await boot();
  try {
    const agent=await h.t.api.createAgent({name:'Dee',engine:'claude',projectIds:[h.app.id]});
    const record={id:'dream-1',agentId:agent.id,at:1,reason:'manual',status:'applied',ops:[],diary:'x',metrics:{},profile:[{text:'The user lives in London.',why:'said so',evidence:['d1'],result:'applied'}]};
    const folder=path.join(h.t.home!,'agents',agent.id);fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'dreams.jsonl'),JSON.stringify(record)+'\n');
    const listed=await call(h.port,'GET',`/api/agents/${agent.id}/dreams`,{token:h.token});
    assert.equal(listed.status,200);assert.equal(listed.body.dreams[0].id,'dream-1');assert.equal('profile' in listed.body.dreams[0],false);assert.doesNotMatch(JSON.stringify(listed.body),/London/);
    const undone=await call(h.port,'POST',`/api/agents/${agent.id}/dreams/dream-1/undo`,{token:h.token});
    assert.equal(undone.status,200,JSON.stringify(undone.body));
    assert.equal('profile' in undone.body,false);assert.doesNotMatch(JSON.stringify(undone.body),/London/);
    const kept=JSON.parse(fs.readFileSync(path.join(folder,'dreams.jsonl'),'utf8').trim().split('\n').at(-1)!);
    assert.equal(undone.body.undoneAt,kept.undoneAt);
  } finally {await h.close();}
});
