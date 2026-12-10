import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { coreOwnership, lockIsLive, programName, rustOwnsCore, type ProcessProbe } from '../server/coreMode.ts';
import { start } from './contract/target.ts';
import { tempDir } from './helpers.ts';

// ACH-359 (Ivy's M1 and L1 on ACH-355): a rollback to core=ts must not be blocked by a crashed core's
// lock whose pid now belongs to another process, and a core write reached outside a request under
// core=rust is logged and skipped, never the end of the server.

const lockFile = (dir: string, lock: object) => fs.writeFileSync(path.join(dir, 'rust-core.lock'), JSON.stringify(lock));
const unix = process.platform !== 'win32';

/** A real process whose program is named podcode-core: a symlink to node, as ps names a process by the path it ran. */
async function fakeCore(): Promise<{ child: ChildProcess; startedAt: number }> {
  const dir = tempDir('fake-core-bin');
  const bin = path.join(dir, 'podcode-core');
  fs.symlinkSync(process.execPath, bin);
  const startedAt = Date.now();
  const child = spawn(bin, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await new Promise(resolve => setTimeout(resolve, 300));
  return { child, startedAt };
}

test('a lock counts only while its pid is the podcode-core that took it; a reused pid is stale', { skip: !unix }, async () => {
  const dir = tempDir('core-lock-live');
  const { child, startedAt } = await fakeCore();
  try {
    lockFile(dir, { pid: child.pid, startedAt: startedAt + 100, owns: ['core'] });
    assert.deepEqual(coreOwnership(dir), { rust: true, why: `rust-core.lock lists "core" and podcode-core pid ${child.pid} holds it` });
    lockFile(dir, { pid: child.pid, owns: ['core'] });
    assert.equal(rustOwnsCore(dir), true, 'an older lock without startedAt: the name alone');

    // The crashed core's pid, reused by another program (here, this test's node).
    lockFile(dir, { pid: process.pid, startedAt: Date.now(), owns: ['core'] });
    const reused = coreOwnership(dir);
    assert.equal(reused.rust, false);
    assert.match(reused.why, new RegExp(`stale: pid ${process.pid} is \\S+, not podcode-core`));

    // A podcode-core that started well after the lock was taken is not the one that took it.
    lockFile(dir, { pid: child.pid, startedAt: startedAt - 60_000, owns: ['core'] });
    assert.match(coreOwnership(dir).why, /started after the lock was taken/);
    assert.equal(rustOwnsCore(dir), false);
  } finally {
    child.kill('SIGKILL');
  }
  await new Promise(resolve => setTimeout(resolve, 200));
  lockFile(dir, { pid: child.pid, startedAt, owns: ['core'] });
  assert.match(coreOwnership(dir).why, /stale: pid \d+ is not running/);
});

test('the lock check, with the process probe stubbed: name, start time and a missing process', () => {
  const probe = (info: ReturnType<ProcessProbe>): ProcessProbe => () => info;
  const lock = { pid: 42, startedAt: 1_000_000, owns: ['core'] };
  assert.equal(lockIsLive(lock, probe({ name: 'podcode-core', startedAt: 999_000 })).live, true);
  assert.equal(lockIsLive(lock, probe({ name: 'podcode-core', startedAt: 1_001_500 })).live, true, 'within the slack ps leaves');
  assert.equal(lockIsLive(lock, probe({ name: 'podcode-core', startedAt: 1_010_000 })).live, false);
  assert.equal(lockIsLive(lock, probe({ name: 'podcode-core' })).live, true, 'Windows: the name only');
  assert.equal(lockIsLive(lock, probe({ name: 'Safari', startedAt: 999_000 })).live, false);
  assert.equal(lockIsLive(lock, probe(null)).live, false);
  const dir = tempDir('core-lock-stub');
  fs.writeFileSync(path.join(dir, 'rust.json'), JSON.stringify({ front: 'rust', core: 'rust' }));
  assert.deepEqual(coreOwnership(dir, probe(null)), { rust: true, why: 'rust.json says "core": "rust"' }, 'rust.json decides without a lock');
});

/** Runs a short script in a child node with the core write guard on; its exit code, stdout and stderr. */
function guarded(body: string): { status: number | null; stdout: string; stderr: string } {
  const dir = tempDir('core-guard');
  const script = `
    import { CoreWriteRefused, enterCoreRustMode, guardCoreWrites, refuseCoreWrite } from ${JSON.stringify(path.resolve('server/coreMode.ts'))};
    const dir = ${JSON.stringify(dir)};
    enterCoreRustMode(dir);
    guardCoreWrites();
    ${body}
  `;
  const file = path.join(dir, 'guard.mts');
  fs.writeFileSync(file, script);
  const out = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 20_000 });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

test('core=rust: a core write outside a request is logged and skipped, and the server stays up', () => {
  const out = guarded(`
    setTimeout(() => refuseCoreWrite(dir + '/state.json'), 10);
    Promise.reject(new CoreWriteRefused(dir + '/super.json'));
    setTimeout(() => console.log('still up'), 200);
  `);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /still up/);
  assert.match(out.stderr, /skipped a write to state\.json outside a request \(a timer or event\)/);
  assert.match(out.stderr, /skipped a write to super\.json outside a request \(a rejected promise\)/);
});

test('core=rust: any other uncaught error or rejection still ends the server, as before', () => {
  const thrown = guarded(`setTimeout(() => { throw new Error('boom from a timer'); }, 10); setTimeout(() => console.log('still up'), 300);`);
  assert.equal(thrown.status, 1);
  assert.match(thrown.stderr, /boom from a timer/);
  assert.doesNotMatch(thrown.stdout, /still up/);
  const rejected = guarded(`Promise.reject(new Error('rejected for real')); setTimeout(() => console.log('still up'), 300);`);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /rejected for real/);
  assert.doesNotMatch(rejected.stdout, /still up/);
});

test('a server started on a data dir with a stale core lock runs as core=ts and says why', { skip: !unix }, async () => {
  const previous = process.env.PODCODE_CONTRACT_TARGET;
  process.env.PODCODE_CONTRACT_TARGET = 'ts';
  // The crashed core's lock, its pid now this test's node.
  const t = await start({ seed: home => lockFile(home, { pid: process.pid, startedAt: Date.now(), owns: ['files', 'core'] }) });
  try {
    assert.equal((await t.http('GET', '/api/state')).status, 200, 'the core routes are this server\'s');
    const log = fs.readFileSync(path.join(t.run, 'server.log'), 'utf8');
    assert.match(log, new RegExp(`\\[core\\] "core": "ts": rust-core\\.lock lists "core" but is stale: pid ${process.pid} is \\S+, not podcode-core`));
  } finally {
    await t.stop();
    if (previous === undefined) delete process.env.PODCODE_CONTRACT_TARGET;
    else process.env.PODCODE_CONTRACT_TARGET = previous;
  }
});

test('the program name: comm, or argv[0] where a thread name hides it (Linux Node: MainThread); never an argument', () => {
  assert.equal(programName('/Applications/PodCode.app/Contents/Resources/podcode-core', '/Applications/PodCode.app/Contents/Resources/podcode-core'), 'podcode-core');
  assert.equal(programName('podcode-core', 'podcode-core --port 4320'), 'podcode-core', 'a Rust binary on Linux');
  assert.equal(programName('MainThread', '/tmp/bin/podcode-core -e x'), 'podcode-core', 'a node stand-in on Linux');
  assert.equal(programName('MainThread', 'node server/index.ts'), 'MainThread');
  assert.equal(programName('vim', '/usr/bin/vim /tmp/podcode-core'), 'vim');
  assert.equal(programName('/usr/bin/node', 'node /srv/podcode-core-tools/run.js'), 'node');
});
