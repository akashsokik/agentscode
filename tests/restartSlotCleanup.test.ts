import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { KEEP_BACKUPS, nativeRestartDependencies, readRestartState, restartSlotLeftovers, RestartSlot, type RestartCommand, type RestartDependencies, type RestartSlotOptions } from '../server/restartSlot.ts';
import { tempDir } from './helpers.ts';

// ACH-224 (Ivy's note on ACH-214): the restart slot cleans up after itself. Once a run is final it keeps
// the newest build worktree and the backups of the newest three runs, and removes the older ones it
// made. It touches nothing it did not make, never a run still under way and never the installed app,
// and it logs what it removed.

const sha = (c: string) => c.repeat(40);
const run = (n: number) => `0000000${n}-1111-2222-3333-444444444444`;

function fixture() {
  const root = tempDir('restart-cleanup');
  const options: RestartSlotOptions = { repo: path.join(root, 'repo'), dataDir: path.join(root, 'data'), appPath: path.join(root, 'installed.app'), runtime: process.execPath };
  for (const dir of [options.repo, options.appPath]) fs.mkdirSync(dir, { recursive: true });
  const slot = path.join(options.dataDir, 'restart-slot');
  /** A folder the slot would make, `age` minutes old. */
  const make = (rel: string, age: number) => {
    const file = path.join(slot, rel);
    fs.mkdirSync(file, { recursive: true });
    const at = new Date(Date.now() - age * 60_000);
    fs.utimesSync(file, at, at);
    return file;
  };
  return { root, options, slot, make };
}

test('it keeps the newest build and the newest three runs\' backups, and picks only the older ones the slot made', () => {
  const f = fixture();
  // Five finished runs, oldest (5) to newest (1), each with its builds and backups.
  for (let n = 1; n <= 5; n++) {
    f.make(`${run(n)}/build-${sha(String(n))}`, n * 10);
    f.make(`${run(n)}/previous.app`, n * 10);
    if (n % 2) f.make(`${run(n)}/script-previous.app`, n * 10);
  }
  f.make(`${run(1)}/build-${sha('f')}`, 5); // run 1 retargeted: its later build is the newest of all
  // Things the slot did not make, or must not lose, in the same folders.
  f.make('notes/previous.app', 90);
  f.make(`${run(5)}/build-not-a-sha`, 90);
  fs.writeFileSync(path.join(f.slot, run(4), 'worker.log'), 'kept');
  fs.symlinkSync(f.options.appPath, path.join(f.slot, run(4), 'script-previous.app'), 'dir');
  fs.mkdirSync(path.join(f.root, 'elsewhere'));
  fs.symlinkSync(path.join(f.root, 'elsewhere'), path.join(f.slot, run(3), `build-${sha('e')}`), 'dir');
  const found = restartSlotLeftovers(f.options);
  const names = (files: string[]) => files.map(file => path.relative(f.slot, file)).sort();
  assert.equal(KEEP_BACKUPS, 3);
  assert.deepEqual(names(found.builds), [1, 2, 3, 4, 5].map(n => `${run(n)}/build-${sha(String(n))}`), 'every build but the newest (run 1\'s retarget)');
  assert.deepEqual(names(found.backups), [`${run(4)}/previous.app`, `${run(5)}/previous.app`, `${run(5)}/script-previous.app`], 'runs 4 and 5: past the newest three; run 4\'s link to the installed app is left alone');
  // A run still under way is never touched.
  assert.ok(!restartSlotLeftovers(f.options, run(5)).backups.some(file => file.includes(run(5))));
  assert.ok(!restartSlotLeftovers(f.options, run(5)).builds.some(file => file.includes(run(5))));
  // Nothing there at all: nothing to do.
  assert.deepEqual(restartSlotLeftovers({ ...f.options, dataDir: path.join(f.root, 'empty') }), { builds: [], backups: [] });
});

test('a final run cleans up: builds through git\'s worktree removal, backups deleted, the rest kept, and it is logged', async () => {
  const f = fixture();
  for (let n = 1; n <= 5; n++) {
    f.make(`${run(n)}/build-${sha(String(n))}`, n * 10);
    f.make(`${run(n)}/previous.app`, n * 10);
  }
  // The run that just finished is the newest one (run 1); its state is final.
  fs.writeFileSync(path.join(f.slot, 'state.json'), JSON.stringify({ version: 1, id: run(1), requestedAt: 1, updatedAt: 2, phase: 'complete', built: {}, checks: {}, history: [] }));
  const worktrees: string[] = [];
  const deps = { now: () => 5, removeWorktree: async (dir: string) => { worktrees.push(dir); fs.rmSync(dir, { recursive: true }); } } as unknown as RestartDependencies;
  await new RestartSlot(f.options, deps).run();
  assert.deepEqual(worktrees.map(d => path.basename(d)).sort(), [2, 3, 4, 5].map(n => `build-${sha(String(n))}`), 'older builds go as worktrees');
  assert.ok(fs.existsSync(path.join(f.slot, run(1), `build-${sha('1')}`)), 'the newest build stays');
  for (const n of [1, 2, 3]) assert.ok(fs.existsSync(path.join(f.slot, run(n), 'previous.app')), `run ${n}'s backup stays`);
  for (const n of [4, 5]) assert.ok(!fs.existsSync(path.join(f.slot, run(n), 'previous.app')), `run ${n}'s backup goes`);
  assert.ok(fs.existsSync(f.options.appPath), 'the installed app is untouched');
  const logged = readRestartState(f.options)!.history.at(-1)!;
  assert.equal(logged.phase, 'complete');
  assert.match(logged.detail, /^Removed older restart builds and backups: .*build-2{40}.*previous\.app\.$/);
  // Run again: nothing left to remove, nothing more logged.
  await new RestartSlot(f.options, deps).run();
  assert.equal(readRestartState(f.options)!.history.length, 1);
});

test('a run still under way cleans nothing', async () => {
  const f = fixture();
  f.make(`${run(2)}/build-${sha('2')}`, 20);
  f.make(`${run(1)}/build-${sha('1')}`, 10);
  // run() cleans only once its run is final, and the planner leaves an active run's folder alone.
  const source = fs.readFileSync(new URL('../server/restartSlot.ts', import.meta.url), 'utf8');
  assert.match(source, /finally \{\n\s+if \(state && terminal\(state\.phase\)\) await this\.clean\(state\)\.catch\(\(\) => \{\}\);\n\s+release\(\);/);
  assert.deepEqual(restartSlotLeftovers(f.options, run(2)).builds, [], 'the other run\'s build is the newest left');
});

test('the native removal uses git worktree remove, and falls back to deleting the folder and pruning', async () => {
  const f = fixture();
  const dir = f.make(`${run(1)}/build-${sha('a')}`, 1);
  const calls: string[] = [];
  let code = 0;
  const execute: RestartCommand = async (bin, args, cwd) => { calls.push(`${bin} ${args.join(' ')} @${path.basename(cwd)}`); return { code, stdout: '', stderr: code ? 'not a worktree' : '' }; };
  const deps = nativeRestartDependencies(f.options, execute);
  await deps.removeWorktree!(dir);
  assert.deepEqual(calls, [`git worktree remove --force ${dir} @repo`]);
  assert.ok(fs.existsSync(dir), 'git does the removing');
  calls.length = 0;
  code = 1;
  await deps.removeWorktree!(dir);
  assert.deepEqual(calls, [`git worktree remove --force ${dir} @repo`, 'git worktree prune @repo']);
  assert.ok(!fs.existsSync(dir), 'removed by hand when git cannot, then pruned');
});
