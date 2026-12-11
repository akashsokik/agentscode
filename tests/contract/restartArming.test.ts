// ACH-430: take_action restart under core=rust arms the restart slot's worker, and its Decisions entry
// follows the slot: across the core's own restart (a restart replaces it), until the run ends and the
// SuperAgent hears it once. Real processes, in a scratch folder of the test's own (ALL-D20): the core
// arms only with the run's own paths (PODCODE_CONTRACT_RESTART_SLOT), a scratch repository and app, and
// a stand-in Node that fails the build's first step, so nothing is built, quit, swapped or restarted.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { start, type Target } from './target.ts';

const rustCore = process.env.PODCODE_CONTRACT_TARGET === 'rust' && process.env.PODCODE_CONTRACT_CORE === 'rust';
const skip = process.platform !== 'darwin' ? 'the native restart slot is macOS only'
  : !rustCore ? 'core=rust only: under core=ts the TypeScript server arms the slot itself (ACH-215)' : false;

async function until<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function comms(t: Target, token: string, tool: string, args: Record<string, unknown>) {
  const response = await t.http('POST', '/api/comms', { tool, args }, { 'x-podcode-user': '', Authorization: `Bearer ${token}` });
  assert.equal(response.status, 200, `${tool}: ${response.text.slice(0, 1000)}`);
  return typeof response.json?.podcodeMidTurnMail === 'string' ? response.json.result : response.json;
}

/**
 * The TypeScript servers this run's core started (`node server/index.ts`, with the run's PODCODE_HOME
 * in their environment, which `ps -E` shows): one behind the core, none with "server": "none".
 */
function typescriptServers(t: Target): string[] {
  return execFileSync('ps', ['-AwwE', '-o', 'command='], { encoding: 'utf8' }).split('\n')
    .filter(line => /server\/index\.ts/.test(line) && line.includes(`PODCODE_HOME=${t.home} `));
}

/** No TypeScript server behind the front door: none started for this run, and the core passes nothing on (upstream 0). */
async function serverAlone(t: Target, alone: boolean): Promise<void> {
  const health = await t.http('GET', '/__core/health');
  assert.equal(health.status, 200);
  if (alone) {
    assert.equal(health.json.upstream, 0, 'no TypeScript server behind the front door (proxy.rs NO_TYPESCRIPT)');
    assert.deepEqual(typescriptServers(t), [], 'no TypeScript server process for this run');
  } else {
    assert.notEqual(health.json.upstream, 0);
    assert.equal(typescriptServers(t).length, 1, 'the one the core started (so the check above sees one when there is one)');
  }
}

for (const server of ['behind', 'none'] as const) test(server === 'behind'
  ? 'take_action restart arms the worker in a scratch home; its entry follows the slot across a restart and the report lands when it ends'
  : 'with rust.json "server": "none" (ACH-447, ACH-486), no TypeScript server at all: arming, the follower across a restart and the report the same', { skip: skip || (server === 'none' && process.env.PODCODE_CONTRACT_TS_SERVER === 'none' ? 'the stand-in already stands where TypeScript would be' : false), timeout: 240_000 }, async () => {
  const alone = server === 'none';
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-restart-arming-')));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => assert.equal(spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).status, 0, args.join(' '));
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  // A stand-in Node outside the app: the build's first step runs it, and it fails, so the run ends there.
  // It takes 5 s, so the run ends after the core's restart: only the new core can see it end.
  const node = path.join(root, 'node', 'bin', 'node');
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.writeFileSync(node, '#!/bin/sh\n[ "$1" = "--warm" ] && exit 0\nsleep 5\necho "stand-in node: no build here" >&2\nexit 1\n', { mode: 0o755 });
  spawnSync(node, ['--warm']); // its first exec, before any clock (ACH-N268)
  const app = path.join(root, 'Applications', 'PodCode.app');
  fs.mkdirSync(app, { recursive: true });
  const t = await start({
    env: { PODCODE_CONTRACT_RESTART_SLOT: JSON.stringify({ appPath: app, runtime: node }) },
    // The switch itself, as the user sets it; the harness adds front and core on Rust (seedRustCore).
    ...(alone ? { seed: (home: string) => fs.writeFileSync(path.join(home, 'rust.json'), `${JSON.stringify({ server: 'none' })}\n`) } : {}),
  });
  try {
    if (process.env.PODCODE_CONTRACT_TS_SERVER !== 'none') await serverAlone(t, alone);
    await t.api.settings({ superAutonomy: 'full' });
    const p = await t.api.addProject({ path: repo, name: 'PodCode' });
    await t.api.createAgent({ name: 'Bo', projectId: p.id, engine: 'antigravity', role: 'dev', autonomy: 'full', worktree: false });
    const sup = await t.api.createSuper();
    const prompt = `Contract turn for ${sup.id}`;
    await t.api.send(sup.id, prompt);
    const turn = await t.engines.nextTurn({ text: prompt });
    assert.ok(turn.token);
    const armed = await comms(t, turn.token!, 'take_action', {
      kind: 'restart', summary: 'Restart PodCode onto the newest main', why: 'Pick up the merged fixes.', agent: 'Bo',
      task: 'Restart PodCode onto the newest local main.', undo: 'Restart again onto the previous build.', project: 'PodCode',
    });
    assert.equal(armed.done, 'restart');
    assert.equal(armed.verdict, 'act');
    assert.equal(armed.receipt.restart, 'queued');
    const entryId = armed.receipt.entry as string;
    const first = (await t.api.superView()).log.find((a: { id: string }) => a.id === entryId);
    assert.equal(first.summary, 'Restart to the newest main: armed. The slot builds it, waits for no agent mid-turn and a signed-in window, then restarts PodCode and checks it.');
    assert.equal(first.restartSlot.repo, repo);
    await turn.complete('Armed.');

    // A restart replaces the core: the new one follows the entry again, from its start.
    await t.restart();
    if (process.env.PODCODE_CONTRACT_TS_SERVER !== 'none') await serverAlone(t, alone);
    assert.equal((await t.api.superView()).log.find((a: { id: string }) => a.id === entryId).restartSlot.done, false, 'still running when the core came back');
    const entry = await until('the restart entry to be final', async () => {
      const found = (await t.api.superView()).log.find((a: { id: string }) => a.id === entryId);
      return found?.restartSlot?.done ? found : undefined;
    }, 120_000);
    assert.equal(entry.restartSlot.phase, 'needs_attention');
    const sha = spawnSync('git', ['rev-parse', 'main'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
    assert.match(entry.summary, new RegExp(`^Restart to ${sha.slice(0, 7)} failed: the build check failed: .+\\. Nothing was replaced: the installed app is still the last good build\\.$`));
    assert.equal(entry.restartSlot.checks.find((c: { name: string }) => c.name === 'build').status, 'failed');
    // The SuperAgent hears it once, through the watcher, with each check that did not pass.
    const report = await until('the SuperAgent\'s report', () => {
      const state = JSON.parse(fs.readFileSync(path.join(t.home, 'state.json'), 'utf8'));
      return (state.superPending ?? []).find((e: { key: string }) => e.key === `restart:${entry.restartSlot.id}`);
    }, 15_000);
    assert.equal(report.agentId, 'restart_slot');
    assert.ok(report.text.startsWith(`${entry.summary} Checks not passed: build: failed`), report.text);
    // Nothing was swapped: the scratch app is as it was.
    assert.deepEqual(fs.readdirSync(app), []);
  } finally {
    await t.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
