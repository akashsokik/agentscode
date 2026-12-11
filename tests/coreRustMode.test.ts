import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentHomes } from '../server/agentHome.ts';
import { callCore, CoreUnavailable } from '../server/coreClient.ts';
import { CoreWriteRefused, enterCoreRustMode, leaveCoreRustMode, rustOwnsCore, type ProcessProbe } from '../server/coreMode.ts';
import { PromptQueues } from '../server/promptQueues.ts';
import { Store } from '../server/store.ts';
import { SuperStore } from '../server/superAgent.ts';
import { seedHome } from './contract/homes/homes.ts';
import { freePort, start } from './contract/target.ts';
import type { Agent } from '../shared/types.ts';

// ACH-355 (R11-12): under "core": "rust" the TypeScript server reads the core files and never writes
// them; the Rust core is their one writer (PLAN.md section 4.5 rule 1). "core": "ts" is unchanged.

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `core-rust-${name}-`));

/** Every file under a folder: its size, mtime and content hash, by path. */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const stat = fs.statSync(full);
        out.set(path.relative(dir, full), `${stat.size} ${stat.mtimeMs} ${createHash('sha1').update(fs.readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(dir);
  return out;
}

/** What changed between two snapshots: added, removed or different files. */
function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [file, stamp] of after) if (before.get(file) !== stamp) out.push(`${before.has(file) ? 'changed' : 'added'} ${file}`);
  for (const file of before.keys()) if (!after.has(file)) out.push(`removed ${file}`);
  return out.sort();
}

test('the core is Rust\'s when rust.json says so, or a running core\'s lock lists "core"', () => {
  const dir = tmp('owns');
  assert.equal(rustOwnsCore(dir), false, 'no rust.json, no lock');
  fs.writeFileSync(path.join(dir, 'rust.json'), JSON.stringify({ front: 'rust', core: 'rust' }));
  assert.equal(rustOwnsCore(dir), true);
  fs.writeFileSync(path.join(dir, 'rust.json'), JSON.stringify({ front: 'rust', families: { files: 'rust' } }));
  assert.equal(rustOwnsCore(dir), false, 'families alone are not the core');
  const lock = (pid: number, owns: string[]) => fs.writeFileSync(path.join(dir, 'rust-core.lock'), JSON.stringify({ pid, owns }));
  // The pid's program, as ps or tasklist would name it (ACH-359: only a podcode-core holds the lock).
  const core: ProcessProbe = pid => (pid === process.pid ? { name: 'podcode-core' } : null);
  lock(process.pid, ['files', 'core']);
  assert.equal(rustOwnsCore(dir, core), true, 'a live core\'s lock');
  lock(process.pid, ['files']);
  assert.equal(rustOwnsCore(dir, core), false, 'a lock without "core"');
  lock(2 ** 22 + 12345, ['core']);
  assert.equal(rustOwnsCore(dir, core), false, 'a lock left by a process that is gone');
  fs.writeFileSync(path.join(dir, 'rust-core.lock'), '{"pid":');
  assert.equal(rustOwnsCore(dir, core), false, 'a half-written lock');
});

test('in core=rust mode every core writer refuses and leaves its file as it was; core=ts writes as before', () => {
  const dir = tmp('writers');
  const store = new Store(dir);
  store.load();
  store.agents.set('a1', { id: 'a1', name: 'Pia', role: 'dev', engine: 'claude', projectIds: [], instructions: 'Be brief.' } as unknown as Agent);
  store.flush();
  const superStore = new SuperStore(dir);
  superStore.addRoutine({ name: 'Morning', instruction: 'Say hello.', projectId: null, schedule: { kind: 'daily', at: '09:00' } }, 'user');
  const queues = new PromptQueues(path.join(dir, 'queued-prompts.json'));
  const homes = new AgentHomes(path.join(dir, 'agents'));
  const agent = store.agents.get('a1')!;
  homes.ensure(agent);
  const before = snapshot(dir);

  enterCoreRustMode(dir);
  try {
    const refused = (what: string, write: () => unknown) => assert.throws(write, (err: unknown) => err instanceof CoreWriteRefused && (err as CoreWriteRefused).status === 503, what);
    refused('Store.save', () => store.save());
    refused('Store.flush', () => store.flush());
    refused('a transcript entry', () => store.appendEntry({ id: 'e1', agentId: 'a1', kind: 'system', text: 'x', ts: 1 } as never));
    refused('a transcript removed', () => store.deleteTranscript('a1'));
    refused('a channel post', () => store.savePost({ id: 'p1', channelId: 'c1', text: 'x' } as never));
    refused('super.json and issues.json', () => superStore.addRoutine({ name: 'Evening', instruction: 'Say bye.', projectId: null, schedule: { kind: 'daily', at: '18:00' } }, 'user'));
    refused('queued-prompts.json', () => queues.add('a1', { entryId: 'x', prompt: 'p', state: 'queued', images: [] } as never));
    refused('soul.md', () => homes.writeSoul(agent, 'New soul'));
    refused('memory.md', () => homes.remember(agent, 'a fact'));
    refused('a new agent\'s home', () => homes.ensure({ ...agent, id: 'a2' }));
    refused('an archive', () => homes.archive({ id: 'a1', name: 'Pia', role: 'dev', engine: 'claude', projectId: null }));
    assert.equal(homes.readSoul(agent), 'Be brief.', 'reading an existing home writes nothing');
    assert.ok(superStore.view(null), 'super.json and issues.json still read');
    // A Store that loads in core=rust mode makes no folders and removes nothing.
    fs.writeFileSync(path.join(dir, 'state.json.tmp-async'), 'leftover');
    const reloaded = new Store(dir);
    reloaded.load();
    assert.equal(reloaded.agents.get('a1')?.name, 'Pia');
    assert.ok(fs.existsSync(path.join(dir, 'state.json.tmp-async')), 'the leftover is the core\'s to clear');
    fs.rmSync(path.join(dir, 'state.json.tmp-async'));
    assert.deepEqual(changes(before, snapshot(dir)), [], 'nothing written');
  } finally {
    leaveCoreRustMode(dir);
  }
  // core=ts: the same calls write.
  store.flush();
  homes.writeSoul(agent, 'New soul');
  assert.ok(changes(before, snapshot(dir)).length >= 2, 'core=ts writes as before');
});

test('the core client takes only the core\'s own answers, and a 503 or anything else means try later', async () => {
  let reply = { status: 200, core: true, body: '{"result":"delivered"}' };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.core ? { 'x-podcode-core': 'rust' } : {}), 'x-seen': `${req.method} ${req.url} ${req.headers['x-podcode-user']} ${body}` });
      res.end(reply.body);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const options = { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, key: () => 'k'.repeat(64) };
  try {
    assert.deepEqual(await callCore(options, 'POST', '/api/core/paired-mail/receive', { a: 1 }), { result: 'delivered' });
    reply = { status: 200, core: false, body: '{"result":"delivered"}' };
    await assert.rejects(callCore(options, 'POST', '/api/core/paired-mail/receive', {}), (err: unknown) => err instanceof CoreUnavailable && (err as CoreUnavailable).retryLater, 'an answer without the core\'s marker is not the core\'s');
    reply = { status: 503, core: true, body: '{"error":"core route not ported"}' };
    await assert.rejects(callCore(options, 'POST', '/api/core/peer-message', {}), (err: unknown) => err instanceof CoreUnavailable && /not ported/.test((err as Error).message));
    reply = { status: 404, core: true, body: '{"error":"No agent with that id."}' };
    await assert.rejects(callCore(options, 'GET', '/api/core/peer-pending?deviceId=d'), (err: unknown) => !(err instanceof CoreUnavailable) && (err as { status: number }).status === 404 && /No agent/.test((err as Error).message));
  } finally {
    server.close();
  }
  await assert.rejects(callCore({ ...options, timeoutMs: 2_000 }, 'GET', '/api/core/peer-pending'), (err: unknown) => err instanceof CoreUnavailable, 'no core at all');
});

test('a server started in core=rust mode on a recorded home reads it, refuses core writes, and leaves every core file as it was', async () => {
  const previous = process.env.PODCODE_CONTRACT_TARGET;
  process.env.PODCODE_CONTRACT_TARGET = 'ts';
  let before = new Map<string, string>();
  let data = '';
  const t = await start({
    seed: (home, run) => {
      seedHome('2026-12-05')(home, run);
      fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', core: 'rust' }));
      data = home;
      before = snapshot(home);
    },
  });
  try {
    // The core's routes are not this server's: even a read goes to the core (here, 503).
    assert.equal((await t.http('GET', '/api/state')).status, 503);
    const agentId = (JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8')) as { agents: { id: string }[] }).agents[0].id;
    for (const [method, route, body] of [
      ['POST', '/api/projects', { path: path.join(t.run, 'files'), name: 'New' }],
      ['PATCH', '/api/settings', { superWake: false }],
      ['POST', `/api/agents/${agentId}/messages`, { text: 'hello' }],
      ['POST', '/api/super/issues', { title: 'A new issue', text: 'x' }],
    ] as const) {
      const res = await t.http(method, route, body);
      assert.equal(res.status, 503, `${method} ${route}: ${res.text}`);
      assert.match(res.json?.error ?? '', /Rust core answers this route/);
    }
    // Its own lane still answers: paired machines, remote access settings, its health.
    for (const route of ['/api/machines', '/api/remote', '/api/health']) assert.equal((await t.http('GET', route)).status, 200, route);
    // The minute tick does nothing here: the core runs it.
    assert.equal((await t.http('POST', '/__contract/tick')).status, 200);
    await t.idle();
    // A shutdown and a second start (SIGTERM, then the same data dir) write nothing of the core's either.
    await t.restart();
    assert.equal((await t.http('GET', '/api/health')).status, 200);
    await new Promise(resolve => setTimeout(resolve, 400));
    // What this server keeps for itself under core=rust: its logs, the bridge token, the push-guard hooks.
    const own = (change: string) => /^(added|changed) (logs\/|browser-bridge\.token$|git-hooks\/)/.test(change);
    const changed = changes(before, snapshot(data));
    assert.deepEqual(changed.filter(c => !own(c)), [], `every core file byte-identical and untouched; all changes: ${changed.join(', ')}`);
  } finally {
    await t.stop();
    if (previous === undefined) delete process.env.PODCODE_CONTRACT_TARGET;
    else process.env.PODCODE_CONTRACT_TARGET = previous;
  }
});

/** server/index.ts on a scratch home with no rust.json, behind a front door's port or on its own (ACH-350). */
async function serveWithoutSwitches(behind: boolean) {
  const home = tmp(behind ? 'default-behind' : 'default-alone');
  const port = await freePort();
  const key = 'a'.repeat(64);
  const env: NodeJS.ProcessEnv = {
    // node alone on PATH: no engine of the user's is ever asked (detectEngine finds none).
    PATH: path.dirname(process.execPath), HOME: home, PODCODE_HOME: path.join(home, 'podcode'), PORT: String(port),
    PODCODE_CONTRACT: '1', PODCODE_CONTRACT_KEY: key,
    ...(behind ? { PODCODE_PUBLIC_PORT: String(await freePort()) } : {}),
  };
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'server', 'index.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { out += chunk; });
  // The kill lands asynchronously: wait for the exit before removing the folder, or a last write of
  // the server's can land mid-removal (ENOTEMPTY, ACH-499's merge gate); retries cover the rest.
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  // ACH-509: a failed start must release its pipes and scratch home too.
  try {
    const until = Date.now() + 30_000;
    while (!/PodCode is open at/.test(out)) {
      assert.ok(Date.now() < until && child.exitCode === null, `the server started: ${out}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } catch (error) {
    await stop();
    throw error;
  }
  const write = () => fetch(`http://127.0.0.1:${port}/api/settings`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-podcode-user': key, origin: `http://127.0.0.1:${port}` }, body: JSON.stringify({ superWake: false }) });
  return { data: env.PODCODE_HOME!, out: () => out, write, stop };
}

// ACH-350 (R11-11): with no rust.json, a server behind podcode-core takes the core to be Rust's, as the
// core does, and refuses the core's writes; the same server on its own (no core in front to own the
// files) keeps the TypeScript core and writes them. A server that took the default on its own, or
// missed it behind the core, fails one half.
test('with no rust.json, a server behind podcode-core refuses the core\'s writes, and one on its own still makes them (ACH-350)', { timeout: 90_000 }, async () => {
  const behind = await serveWithoutSwitches(true);
  try {
    assert.match(behind.out(), /\[core\] "core": "rust" \(behind podcode-core the core is Rust's by default \(ACH-350\)/);
    const refused = await behind.write();
    assert.equal(refused.status, 503, await refused.text());
    assert.equal(fs.existsSync(path.join(behind.data, 'state.json')), false, 'nothing written: the core files are the core\'s');
  } finally { await behind.stop(); }
  const alone = await serveWithoutSwitches(false);
  try {
    assert.doesNotMatch(alone.out(), /\[core\] "core": "rust"/);
    const written = await alone.write();
    assert.equal(written.status, 200, await written.text());
    const until = Date.now() + 5_000;
    while (!fs.existsSync(path.join(alone.data, 'state.json'))) {
      assert.ok(Date.now() < until, 'the TypeScript core saves state.json');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  } finally { await alone.stop(); }
});
