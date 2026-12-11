import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AgentManager } from '../server/manager.ts';
import type { RestartCheckName, RestartSlotOptions, RestartState } from '../server/restartSlot.ts';
import type { SuperStore } from '../server/superAgent.ts';
import { FakeRunner, harness, projectDir, settle } from './helpers.ts';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { handProcessToRust, restartSlotInRust } from '../server/processCore.ts';

// ACH-215 (ACH-176 b): take_action restart arms the restart slot (server/restartSlot.ts, ACH-214) instead
// of a verifier an agent runs. The restart's one Decisions log entry follows the slot's state file in
// place: armed, building, waiting, restarting, checking, verified or failed with each check, and a
// failure names the last good build. The SuperAgent hears the end once. The slot is stood in throughout:
// no test starts a worker or restarts the real app.

const NAMES: RestartCheckName[] = ['target', 'build', 'bundle', 'idle', 'window_before', 'unlocked', 'backup', 'mail_before', 'restart', 'mail_after', 'served_commit', 'window_after', 'signature', 'render', 'grants'];
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const RUN = '11111111-2222-3333-4444-555555555555';
const status = (e: unknown) => (e as { status?: number }).status;

type Status = 'pending' | 'waiting' | 'passed' | 'failed';
function slotState(phase: RestartState['phase'], target?: string, checks: Partial<Record<RestartCheckName, readonly [Status, string]>> = {}): RestartState {
  return {
    version: 1, id: RUN, requestedAt: 1, updatedAt: 2, phase, ...(target ? { target } : {}), built: {}, history: [],
    checks: Object.fromEntries(NAMES.map(n => [n, { status: checks[n]?.[0] ?? 'pending', detail: checks[n]?.[1] ?? 'Not checked yet.', at: 1 }])),
  };
}
const allPassed = (): Partial<Record<RestartCheckName, readonly [Status, string]>> => Object.fromEntries(NAMES.map(n => [n, ['passed', n === 'backup' ? '/data/restart-slot/run/previous.app' : 'ok'] as const]));

async function team() {
  const h = harness();
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const dir = projectDir(h.dir, 'podcode');
  const repo = h.manager.addProject({ path: dir });
  await h.manager.create({ name: 'Ada', engine: 'claude', projectId: repo.id });
  const sup = await h.manager.createSuper();
  const slot = { state: null as RestartState | null, starts: [] as RestartSlotOptions[] };
  const standIn = (m: AgentManager) => {
    m.restartSlotPaths = () => ({ appPath: path.join(h.dir, 'PodCode.app'), runtime: '/usr/bin/true' });
    m.restartSlotStart = options => {
      slot.starts.push(options);
      if (!slot.state || slot.state.phase === 'complete' || slot.state.phase === 'needs_attention') slot.state = slotState('queued');
      return { state: slot.state };
    };
    m.restartSlotRead = () => slot.state;
  };
  standIn(h.manager);
  h.manager.send(sup.id, 'Go.');
  await settle();
  const token = h.runners.get(sup.id)!.at(-1)!.ctx.commsToken!;
  const restart = () => h.manager.commsTool(token, 'take_action', {
    kind: 'restart', summary: 'Restart PodCode onto main', why: 'The board is merged.', agent: 'Ada', project: repo.name, undo: 'Restart onto the backup app.',
  }) as Promise<Record<string, unknown>>;
  const superStore = (h.manager as unknown as { superStore: SuperStore }).superStore;
  const entries = () => superStore.view(null).log.filter(a => a.restartSlot);
  const pending = () => (h.manager as unknown as { watcher: { pending: { key: string; text: string }[] } }).watcher.pending.filter(e => e.key.startsWith('restart:'));
  const timer = () => (h.manager as unknown as { restartTimer: unknown }).restartTimer;
  return { ...h, repoDir: dir, repo, sup, slot, standIn, restart, superStore, entries, pending, timer };
}

test('take_action restart arms the slot with PodCode\'s paths, records one Decisions entry, and hands no agent a verifier', async () => {
  const t = await team();
  const messages = t.manager.snapshot().messages.length;
  const out = await t.restart();
  assert.equal(out.done, 'restart');
  assert.match(String(out.note), /restart slot builds the newest local main/);
  assert.equal(t.slot.starts.length, 1);
  // PodCode's own source (the project named), this data folder, the installed app and a Node outside it.
  assert.deepEqual({ ...t.slot.starts[0], origin: undefined }, { repo: t.repoDir, dataDir: t.store.dataDir, appPath: path.join(t.dir, 'PodCode.app'), runtime: '/usr/bin/true', origin: undefined });
  assert.match(t.slot.starts[0].origin!, /^http:\/\/127\.0\.0\.1:\d+$/);
  const [entry] = t.entries();
  assert.equal(t.entries().length, 1);
  assert.equal(entry.tool, 'take_action');
  assert.equal(entry.why, 'The board is merged.');
  assert.equal(entry.restartSlot?.id, RUN);
  assert.equal(entry.restartSlot?.repo, t.repoDir);
  assert.equal(entry.restartSlot?.done, false);
  assert.match(entry.summary, /^Restart to the newest main: armed\./);
  assert.equal((entry.undo as { how?: string } | undefined)?.how, 'Restart onto the backup app.');
  assert.equal(t.manager.snapshot().messages.length, messages, 'no task handed to an agent');
  assert.ok(t.timer(), 'the entry is followed');
});

test('asked again while it is armed: no second slot or entry; the slot takes the newest main itself', async () => {
  const t = await team();
  await t.restart();
  t.slot.state = slotState('building', A, { target: ['passed', A] });
  const again = await t.restart();
  assert.equal(t.slot.starts.length, 1, 'no second slot');
  assert.equal(t.entries().length, 1, 'no second entry');
  assert.match(String(again.note), /armed already\. It builds the newest local main by itself/);
  // main moves on: the slot retargets itself, and the same entry follows.
  t.slot.state = slotState('building', B, { target: ['passed', B] });
  t.manager.syncRestart();
  assert.equal(t.entries()[0].summary, 'Restart to bbbbbbb: building it.');
  // Once the restart itself is under way, a newer main waits for the next one.
  t.slot.state = slotState('restarting', B);
  const late = await t.restart();
  assert.equal(t.slot.starts.length, 1);
  assert.match(String(late.note), /under way now\. Ask again once it is verified/);
});

test('its one entry follows the slot in place, with each check, until verified; the SuperAgent hears it once', async () => {
  const t = await team();
  await t.restart();
  const id = t.entries()[0].id;
  const line = () => t.entries()[0].summary;
  t.slot.state = slotState('building', A, { target: ['passed', A] });
  t.manager.syncRestart();
  assert.equal(line(), 'Restart to aaaaaaa: building it.');
  t.slot.state = slotState('waiting', A, { target: ['passed', A], build: ['passed', 'built'], bundle: ['passed', 'one React'], idle: ['waiting', '2 agents mid-turn'] });
  t.manager.syncRestart();
  assert.equal(line(), 'Restart to aaaaaaa: built, waiting for no agent mid-turn (2 agents mid-turn).');
  const link = t.entries()[0].restartSlot!;
  assert.deepEqual(link.checks.map(c => c.name), NAMES, 'every check, in the slot\'s order');
  assert.deepEqual(link.checks.find(c => c.name === 'idle'), { name: 'idle', status: 'waiting', detail: '2 agents mid-turn' });
  t.slot.state = slotState('restarting', A);
  t.manager.syncRestart();
  assert.equal(line(), 'Restart to aaaaaaa: restarting PodCode.');
  t.slot.state = slotState('verifying', A, { target: ['passed', A], build: ['passed', ''], bundle: ['passed', ''], restart: ['passed', ''] });
  t.manager.syncRestart();
  assert.equal(line(), 'Restart to aaaaaaa: restarted, checking it (4 of 15 checks passed).');
  assert.equal(t.pending().length, 0, 'nothing told before it is final');
  t.slot.state = slotState('complete', A, allPassed());
  t.manager.syncRestart();
  assert.equal(t.entries().length, 1);
  assert.equal(t.entries()[0].id, id, 'the same entry, changed in place');
  assert.equal(line(), 'Restart to aaaaaaa: verified, all 15 checks passed.');
  assert.equal(t.entries()[0].restartSlot?.done, true);
  assert.equal(t.entries()[0].restartSlot?.backup, '/data/restart-slot/run/previous.app');
  assert.equal(t.pending().length, 1);
  assert.equal(t.pending()[0].text, 'Restart to aaaaaaa: verified, all 15 checks passed.');
  assert.equal(t.timer(), null, 'no longer followed');
  t.manager.syncRestart();
  assert.equal(t.pending().length, 1, 'told once');
  // A new restart after it is done: a new slot run and a new entry.
  await t.restart();
  assert.equal(t.slot.starts.length, 2);
  assert.equal(t.entries().length, 2);
});

test('a failed check says so plainly and names the last good build', async () => {
  const t = await team();
  await t.restart();
  // Before anything was replaced: the installed app is the last good build.
  t.slot.state = { ...slotState('needs_attention', A, { target: ['passed', A], build: ['failed', 'npm run dist exited 1'] }), error: 'npm run dist exited 1' };
  t.manager.syncRestart();
  assert.equal(t.entries()[0].summary, 'Restart to aaaaaaa failed: the build check failed: npm run dist exited 1. Nothing was replaced: the installed app is still the last good build.');
  assert.match(t.pending()[0].text, /Checks not passed: .*build: failed \(npm run dist exited 1\)/);
  // After the swap: the backup is the last good build.
  await t.restart();
  const checks: Partial<Record<RestartCheckName, readonly [Status, string]>> = { ...allPassed(), signature: ['failed', 'Authority changed from PodCode Dev'], render: ['pending', 'Not checked yet.'], grants: ['pending', 'Not checked yet.'] };
  t.slot.state = slotState('needs_attention', B, checks);
  t.manager.syncRestart();
  assert.equal(t.entries()[0].summary, 'Restart to bbbbbbb failed: the signature check failed: Authority changed from PodCode Dev. The last good build is the backup at /data/restart-slot/run/previous.app.');
  assert.equal(t.entries()[0].restartSlot?.done, true);
});

test('a restarted server picks the open entry up again; a slot record that is gone ends it plainly', async () => {
  const t = await team();
  await t.restart();
  const id = t.entries()[0].id;
  // The restart replaces this server: a new one on the same data finds the open entry at start-up.
  const fresh = new AgentManager(t.store, { broadcast: () => {} }, {
    claude: { available: true, path: '/usr/bin/false', version: '0' }, codex: { available: true, path: '/usr/bin/false', version: '0' },
    orcacode: { available: true, path: '/usr/bin/false', version: '0' }, antigravity: { available: true, path: '/usr/bin/false', version: '0' },
  }, { createRunner: ctx => new FakeRunner(ctx), worktreesRoot: path.join(t.dir, 'worktrees-2') });
  t.standIn(fresh);
  t.slot.state = slotState('verifying', A, { restart: ['passed', 'restarted'] });
  fresh.init();
  const freshStore = (fresh as unknown as { superStore: SuperStore }).superStore;
  const entry = () => freshStore.view(null).log.find(a => a.id === id)!;
  assert.equal(entry().summary, 'Restart to aaaaaaa: restarted, checking it (1 of 15 checks passed).');
  assert.ok((fresh as unknown as { restartTimer: unknown }).restartTimer, 'followed again');
  // Its record is gone (or another run replaced it): said once, and no longer followed.
  t.slot.state = { ...slotState('queued'), id: '99999999-2222-3333-4444-555555555555' };
  fresh.syncRestart();
  assert.match(entry().summary, /^Restart: its slot record is gone or replaced by another run, so it is no longer followed\. Check PodCode by hand\.$/);
  assert.equal(entry().restartSlot?.done, true);
  assert.equal((fresh as unknown as { restartTimer: unknown }).restartTimer, null);
});

test('a restart needs its project and a Node outside PodCode; the slot failing to start is said plainly', async () => {
  const t = await team();
  await assert.rejects(t.manager.commsTool((t.runners.get(t.sup.id)!.at(-1)!.ctx.commsToken!), 'take_action', { kind: 'restart', summary: 'Restart', why: 'x', agent: 'Ada', undo: 'Back.' }), e => status(e) === 400 && /names its project/.test((e as Error).message));
  t.manager.restartSlotPaths = () => ({ appPath: '/Applications/PodCode.app', runtime: null });
  await assert.rejects(t.restart(), e => status(e) === 409 && /needs Node installed outside PodCode/.test((e as Error).message));
  t.manager.restartSlotPaths = () => ({ appPath: '/Applications/PodCode.app', runtime: '/usr/bin/true' });
  t.manager.restartSlotStart = () => { throw new Error('The native desktop restart slot currently supports macOS only.'); };
  await assert.rejects(t.restart(), e => status(e) === 409 && /did not start: The native desktop restart slot currently supports macOS only/.test((e as Error).message));
  assert.equal(t.entries().length, 0, 'no entry for a restart that never started');
});

test('only the real server can start the slot; with no project named, PodCode\'s own source is the one', async () => {
  const t = await team();
  // Made outside server/index.ts (as every test manager is): no real worker can start.
  t.manager.restartSlotStart = null;
  await assert.rejects(t.restart(), e => status(e) === 409 && /runs only in the PodCode app/.test((e as Error).message));
  assert.equal(t.entries().length, 0);
  // Wired where the server starts: podcode-core launches it when it owns the "process" family (ACH-408).
  assert.match(fs.readFileSync(new URL('../server/index.ts', import.meta.url), 'utf8'), /^manager\.restartSlotStart = contract \? null : processInRust\(\) \? restartSlotInRust : launchRestartWorker;$/m, 'wired where the server starts');
  // No project named: the one project holding PodCode's restart scripts.
  t.standIn(t.manager);
  for (const file of ['scripts/restart-desktop.sh', 'server/restartSlot.ts']) {
    fs.mkdirSync(path.join(t.repoDir, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(t.repoDir, file), '');
  }
  const token = t.runners.get(t.sup.id)!.at(-1)!.ctx.commsToken!;
  await t.manager.commsTool(token, 'take_action', { kind: 'restart', summary: 'Restart', why: 'x', agent: 'Ada', undo: 'Back.' });
  assert.equal(t.slot.starts.at(-1)?.repo, t.repoDir);
});

/** A stand-in podcode-core for the restart worker's start: records each request, answers as `answer` says. */
async function restartCore(answer: (body: RestartSlotOptions) => { status: number; json: unknown }) {
  const seen: { path: string; body: RestartSlotOptions }[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      const body = JSON.parse(text || '{}') as RestartSlotOptions;
      seen.push({ path: req.url ?? '', body });
      const out = answer(body);
      res.writeHead(out.status, { 'content-type': 'application/json' }).end(JSON.stringify(out.json));
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

test('ACH-408: with the process family on Rust, podcode-core starts the worker: the options the manager settled, its state on the entry, its refusal word for word', async () => {
  const t = await team();
  const queued = slotState('queued');
  let refuse = false;
  const core = await restartCore(() => refuse ? { status: 409, json: { error: 'Use a stable Node runtime outside the replaceable app bundle.' } } : { status: 200, json: { pid: 4242, state: queued } });
  handProcessToRust({ url: core.url, key: 'the-key' });
  t.manager.restartSlotStart = restartSlotInRust;
  try {
    const armed = await t.restart();
    assert.equal((armed.receipt as { restart: string }).restart, 'queued');
    assert.equal(t.entries().length, 1, 'one Decisions entry follows it');
    assert.equal(core.seen[0].path, '/__core/process/restart-slot/start');
    assert.deepEqual(Object.keys(core.seen[0].body), ['repo', 'dataDir', 'appPath', 'runtime', 'origin'], 'the paths the manager settled, never an agent\'s');
    assert.equal(core.seen[0].body.appPath, path.join(t.dir, 'PodCode.app'));
    // Done since: a new run, and the core's refusal comes back as the slot's own would.
    t.slot.state = slotState('needs_attention');
    refuse = true;
    await assert.rejects(t.restart(), (e: unknown) => (e as { status?: number }).status === 409 && (e as Error).message === 'The restart slot did not start: Use a stable Node runtime outside the replaceable app bundle.');
    // The core unreachable: an error, never a worker started here instead.
    await core.close();
    await assert.rejects(restartSlotInRust(core.seen[0].body), /did not start the restart worker/);
  } finally {
    handProcessToRust(null);
  }
});
