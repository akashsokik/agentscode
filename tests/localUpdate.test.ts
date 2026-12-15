import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { RestartCheckName, RestartSlotOptions, RestartState } from '../server/restartSlot.ts';
import type { SuperStore } from '../server/superAgent.ts';
import { DEV_SIGNER, isLocalUpdateActive, localUpdateFromSlot, localUpdateLabel, nameList } from '../shared/updates.ts';
import { startRust } from './contract/target.ts';
import { gitEnv, harness } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-239 (ACH-D195): "Update to X" on a local build (signed PodCode Dev, ACH-D139) has the restart slot
// build and install the newest local main, which keeps the build's signature and grants. The row shows
// each phase and whom it waits for. The slot is stood in: no test starts a worker or touches an app.

const NAMES: RestartCheckName[] = ['target', 'build', 'bundle', 'idle', 'window_before', 'unlocked', 'backup', 'mail_before', 'restart', 'mail_after', 'served_commit', 'window_after', 'signature', 'render', 'grants'];
const RUN = '11111111-2222-3333-4444-555555555555';
type Status = 'pending' | 'waiting' | 'passed' | 'failed';
function slotState(phase: RestartState['phase'], target?: string, checks: Partial<Record<RestartCheckName, readonly [Status, string]>> = {}, error?: string): RestartState {
  return {
    version: 1, id: RUN, requestedAt: 1, updatedAt: 2, phase, ...(target ? { target } : {}), built: {}, history: [], ...(error ? { error } : {}),
    checks: Object.fromEntries(NAMES.map(n => [n, { status: checks[n]?.[0] ?? 'pending', detail: checks[n]?.[1] ?? 'Not checked yet.', at: 1 }])),
  };
}
const view = (phase: string, checks: { name: string; status: string; detail: string }[] = [], summary = '') => ({ phase, target: 'abcdef1234567890abcdef1234567890abcdef12', checks, summary });

test('the row says each phase of a local update plainly, naming whom it waits for', () => {
  assert.deepEqual(localUpdateFromSlot(null, '0.4.3', [], 0), { phase: 'none', detail: '' });
  assert.equal(localUpdateFromSlot(view('queued'), '0.4.3', [], 0).detail, 'Building 0.4.3 from your local main (main abcdef1).');
  assert.equal(localUpdateFromSlot(view('building'), '0.4.3', [], 0).phase, 'building');
  const idle = [{ name: 'idle', status: 'waiting', detail: '2 agent(s) mid-turn, 0 queued message(s).' }];
  assert.deepEqual(localUpdateFromSlot(view('waiting', idle), '0.4.3', ['Ada', 'Bo'], 0), {
    phase: 'waiting', detail: 'Built. Waiting for Ada and Bo to finish their turns, then it installs and restarts.', waitingOn: ['Ada', 'Bo'], target: 'abcdef1234567890abcdef1234567890abcdef12',
  });
  assert.equal(localUpdateFromSlot(view('waiting', idle), '0.4.3', ['Ada'], 0).detail, 'Built. Waiting for Ada to finish its turn, then it installs and restarts.');
  assert.match(localUpdateFromSlot(view('waiting', idle), '0.4.3', ['Ada', 'Bo', 'Cy', 'Dee', 'Eli'], 0).detail, /Waiting for Ada, Bo, Cy and 2 more to finish their turns/);
  assert.equal(localUpdateFromSlot(view('waiting', idle), '0.4.3', [], 3).detail, 'Built. Waiting for 3 queued messages to go out, then it installs and restarts.');
  const window = [{ name: 'idle', status: 'passed', detail: 'ok' }, { name: 'window_before', status: 'waiting', detail: 'Current window not signed in.' }];
  assert.equal(localUpdateFromSlot(view('waiting', window), '0.4.3', [], 0).detail, 'Built. Waiting: Current window not signed in.');
  assert.equal(localUpdateFromSlot(view('restarting'), '0.4.3', [], 0).detail, 'Installing and restarting PodCode.');
  assert.equal(localUpdateFromSlot(view('verifying'), '0.4.3', [], 0).phase, 'restarting');
  assert.equal(localUpdateFromSlot(view('complete'), '0.4.3', [], 0).phase, 'done');
  assert.deepEqual(localUpdateFromSlot(view('needs_attention', [], 'Restart to abcdef1 failed: the build check failed: npm run dist exited 1.'), '0.4.3', [], 0).detail, 'Restart to abcdef1 failed: the build check failed: npm run dist exited 1.');
  // The label and whether the row stays busy.
  assert.equal(localUpdateLabel({ phase: 'building' }, '0.4.3'), 'Building 0.4.3…');
  assert.equal(localUpdateLabel({ phase: 'waiting' }, '0.4.3'), 'Ready to install');
  assert.equal(localUpdateLabel({ phase: 'restarting' }, '0.4.3'), 'Restarting…');
  for (const phase of ['none', 'current', 'done', 'failed'] as const) { assert.equal(localUpdateLabel({ phase }, '0.4.3'), null, phase); assert.equal(isLocalUpdateActive({ phase }), false, phase); }
  for (const phase of ['building', 'waiting', 'restarting'] as const) assert.equal(isLocalUpdateActive({ phase }), true, phase);
  assert.equal(nameList(['A', 'B', 'C']), 'A, B and C');
});

/** PodCode's own source as a git repository: main with a release tag, the restart slot's files beside it. */
function podcodeRepo(dir: string) {
  const repo = path.join(dir, 'podcode');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'server'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'scripts', 'restart-desktop.sh'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(repo, 'server', 'restartSlot.ts'), '// stand-in\n');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@podcode.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: repo, env: gitEnv(), encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (message: string) => { fs.appendFileSync(path.join(repo, 'log.txt'), `${message}\n`); git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
  return { repo, git, commit };
}

async function setup() {
  const h = harness();
  const fixture = podcodeRepo(h.dir);
  const old = fixture.commit('the build that is installed');
  const release = fixture.commit('chore(release): 0.4.3');
  fixture.git('tag', 'v0.4.3', release);
  const project = h.manager.addProject({ path: fixture.repo });
  const slot = { state: null as RestartState | null, starts: [] as RestartSlotOptions[] };
  h.manager.restartSlotPaths = () => ({ appPath: path.join(h.dir, 'PodCode.app'), runtime: '/usr/bin/true' });
  h.manager.restartSlotStart = options => { slot.starts.push(options); slot.state = slotState('queued'); return { state: slot.state }; };
  h.manager.restartSlotRead = () => slot.state;
  let installed: string | undefined = old.slice(0, 7);
  h.manager.buildInfo = () => ({ version: '0.4.2', commit: installed });
  const superStore = (h.manager as unknown as { superStore: SuperStore }).superStore;
  const entries = () => superStore.view(null).log.filter(a => a.restartSlot);
  const log = () => { try { return fs.readFileSync(path.join(h.store.dataDir, 'logs', 'updater.log'), 'utf8'); } catch { return ''; } };
  return { ...h, ...fixture, project, old, release, slot, entries, log, setInstalled: (c: string | undefined) => { installed = c; } };
}

test('a local build behind the release: the click arms the restart slot once and the row follows it to the end', async () => {
  const t = await setup();
  try {
    const first = await t.manager.localUpdate('0.4.3');
    assert.equal(first.phase, 'building');
    assert.equal(t.slot.starts.length, 1);
    assert.equal(t.slot.starts[0].repo, t.repo, 'it builds PodCode\'s own source');
    assert.equal(t.entries().length, 1, 'one Decisions entry follows it');
    assert.match(t.entries()[0].why, /clicked "Update to 0\.4\.3" on a local build/);
    assert.match(t.log(), /info: local update to 0\.4\.3: restart slot armed \(11111111-2222-3333-4444-555555555555\)/);
    // A second click while it runs: no second slot.
    assert.equal((await t.manager.localUpdate('0.4.3')).phase, 'building');
    assert.equal(t.slot.starts.length, 1);
    assert.match(t.log(), /a restart is armed already; following it/);
    // Built and waiting for the agents at work, named.
    const ada = await t.manager.create({ name: 'Ada', engine: 'claude', projectId: t.project.id });
    t.store.agents.get(ada.id)!.status = 'working';
    t.slot.state = slotState('waiting', 'a'.repeat(40), { target: ['passed', 'a'.repeat(40)], build: ['passed', '/tmp/PodCode.app'], idle: ['waiting', '1 agent(s) mid-turn, 0 queued message(s).'] });
    t.manager.syncRestart();
    const waiting = t.manager.localUpdateStatus('0.4.3');
    assert.equal(waiting.phase, 'waiting');
    assert.deepEqual(waiting.waitingOn, ['Ada']);
    assert.equal(waiting.detail, 'Built. Waiting for Ada to finish its turn, then it installs and restarts.');
    t.store.agents.get(ada.id)!.status = 'idle';
    t.slot.state = slotState('restarting', 'a'.repeat(40), { idle: ['passed', 'No agent mid-turn and no queued mail.'] });
    t.manager.syncRestart();
    assert.equal(t.manager.localUpdateStatus('0.4.3').phase, 'restarting');
    t.slot.state = slotState('complete', 'a'.repeat(40), Object.fromEntries(NAMES.map(n => [n, ['passed', 'ok'] as const])));
    t.manager.syncRestart();
    assert.equal(t.manager.localUpdateStatus('0.4.3').phase, 'done');
  } finally {
    await t.manager.shutdown();
  }
});

test('a failed run shows its reason (and the row offers the download); the next click starts a new run', async () => {
  const t = await setup();
  try {
    await t.manager.localUpdate('0.4.3');
    t.slot.state = slotState('needs_attention', 'a'.repeat(40), { target: ['passed', 'a'.repeat(40)], build: ['failed', 'npm run dist exited 1'] }, 'npm run dist exited 1');
    t.manager.syncRestart();
    const failed = t.manager.localUpdateStatus('0.4.3');
    assert.equal(failed.phase, 'failed');
    assert.match(failed.detail, /the build check failed: npm run dist exited 1\. Nothing was replaced/);
    assert.equal((await t.manager.localUpdate('0.4.3')).phase, 'building');
    assert.equal(t.slot.starts.length, 2, 'a finished run does not block the next');
  } finally {
    await t.manager.shutdown();
  }
});

/** A native core whose installed build is `installed` (dist/build.json), with PodCode's own source as a project. */
async function nativeWithSource(dir: string, repo: string, installed: () => string) {
  const assets = { dist: path.join(dir, 'dist'), public: path.join(dir, 'public'), demos: path.join(dir, 'demos') };
  for (const folder of Object.values(assets)) fs.mkdirSync(folder, { recursive: true });
  const setInstalled = () => fs.writeFileSync(path.join(assets.dist, 'build.json'), JSON.stringify({ version: '0.4.2', commit: installed(), date: '2026-12-11T00:00:00Z' }));
  setInstalled();
  const t = await startRust({ assets });
  await t.api.addProject({ path: repo });
  const update = async (version: string) => (await t.http('POST', '/api/update/local', { version })).json as { phase: string; detail: string };
  const log = () => { try { return fs.readFileSync(path.join(t.home, 'logs', 'updater.log'), 'utf8'); } catch { return ''; } };
  return { t, update, log, setInstalled };
}

// R14-E4 (ACH-531): on the native core over HTTP. The slot is never reached: nothing may start.
test('a build that already includes the release says so and builds nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-update-current-'));
  const fixture = podcodeRepo(dir);
  fixture.commit('the build that is installed');
  const release = fixture.commit('chore(release): 0.4.3');
  fixture.git('tag', 'v0.4.3', release);
  let installed = release;
  const n = await nativeWithSource(dir, fixture.repo, () => installed);
  try {
    assert.deepEqual(await n.update('0.4.3'), { phase: 'current', detail: 'This build already includes 0.4.3.' });
    installed = fixture.commit('a later local commit');
    n.setInstalled();
    assert.equal((await n.update('0.4.3')).phase, 'current', 'past it counts too');
    assert.equal(fs.existsSync(path.join(n.t.home, 'restart-slot')), false, 'no slot was started');
    assert.deepEqual((await n.t.api.superView()).log, []);
    assert.match(n.log(), /already includes it/);
  } finally { await n.t.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// R14-E4 (ACH-531): the two refusals of the next test that need no stand-in slot, on the native core.
test('on the native core: a main without the release, and a host with no restart slot, refuse and say why', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-update-refuse-'));
  const fixture = podcodeRepo(dir);
  const old = fixture.commit('the build that is installed');
  const release = fixture.commit('chore(release): 0.4.3');
  fixture.git('tag', 'v0.4.3', release);
  fixture.git('checkout', '-q', '-b', 'side');
  fixture.git('tag', 'v0.4.4', fixture.commit('released from another branch'));
  fixture.git('checkout', '-q', 'main');
  const n = await nativeWithSource(dir, fixture.repo, () => old);
  try {
    assert.deepEqual(await n.update('0.4.4'), { phase: 'failed', detail: 'Your local main does not include 0.4.4 yet. Pull main first, or download the release.' });
    assert.deepEqual(await n.update('0.4.3'), { phase: 'failed', detail: 'The restart slot runs only in the PodCode app; it is not set up here.' });
    assert.equal(fs.existsSync(path.join(n.t.home, 'restart-slot')), false);
    assert.match(n.log(), /warn: local update to 0\.4\.4 not started: Your local main does not include 0\.4\.4 yet/);
  } finally { await n.t.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the update does not start, and says why, when it cannot do what was asked', async () => {
  const t = await setup();
  try {
    // Local main without the release (it was cut elsewhere): building main would not get it.
    t.git('checkout', '-q', '-b', 'side');
    const elsewhere = t.commit('released from another branch');
    t.git('tag', 'v0.4.4', elsewhere);
    t.git('checkout', '-q', 'main');
    const behind = await t.manager.localUpdate('0.4.4');
    assert.deepEqual(behind, { phase: 'failed', detail: 'Your local main does not include 0.4.4 yet. Pull main first, or download the release.' });
    // No slot in this host (a dev server, tests).
    t.manager.restartSlotStart = null;
    assert.deepEqual(await t.manager.localUpdate('0.4.3'), { phase: 'failed', detail: 'The restart slot runs only in the PodCode app; it is not set up here.' });
    // No Node outside the app for the worker.
    t.manager.restartSlotStart = () => { throw new Error('unused'); };
    t.manager.restartSlotPaths = () => ({ appPath: '/Applications/PodCode.app', runtime: null });
    assert.match((await t.manager.localUpdate('0.4.3')).detail, /^The restart slot did not start: The restart slot needs Node installed outside PodCode/);
    assert.equal(t.slot.starts.length, 0);
    assert.match(t.log(), /warn: local update to 0\.4\.4 not started: Your local main does not include 0\.4\.4 yet/);
  } finally {
    await t.manager.shutdown();
  }
});

test('without PodCode\'s own source among the projects there is nothing to build', async () => {
  const t = await startRust();
  try {
    assert.deepEqual((await t.http('POST', '/api/update/local', { version: '0.4.3' })).json, { phase: 'failed', detail: 'PodCode\'s own source is not one of the projects here, so it cannot build the update.' });
    assert.deepEqual((await t.http('GET', '/api/update/local?version=0.4.3')).json, { phase: 'none', detail: '' });
  } finally { await t.stop(); }
});

test('the row sends a local build\'s click to the restart slot and shows its phase inline; a release build installs', () => {
  const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const row = read('web/sidebar/SidebarUpdate.tsx');
  assert.match(row, /const local = !snapshot\.canInstall && snapshot\.signer === DEV_SIGNER;/);
  assert.match(row, /setStatus\(await api\.localUpdate\(version\)\.catch\(/);
  assert.match(row, /<p className="text-\[11px\] leading-snug text-content\/55">\{status\.detail\}<\/p>\s*\{status\.phase === 'failed' \? \(\s*<SecondaryButton onClick=\{\(\) => window\.open\(downloadUrl\(version\), '_blank'\)\}>/);
  assert.match(row, /\{busy \? <StatusMark state="pending"/, 'the dots-engine mark while it goes');
  // The route and the installed build's commit (dist/build.json) are the native core's: the two cases
  // above and tests/contract/localUpdate.test.ts, where this read server/app.ts and server/index.ts.
  assert.equal(DEV_SIGNER, 'PodCode Dev');
});
