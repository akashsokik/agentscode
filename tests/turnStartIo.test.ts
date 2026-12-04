import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ensurePushGuard, installPushGuard } from '../server/pushGuard.ts';
import { PromptQueues, type PendingPrompt } from '../server/promptQueues.ts';
import { tempDir } from './helpers.ts';

// ACH-232: the stall profile's top functions were synchronous writes and chmods on every turn start
// (the push guard's ensurePushGuard and the prompt queue's save). These pin the cheaper behaviour.

const files = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name)).sort();

test('push guard: before a turn, unchanged files are neither written nor chmodded; a changed one is put back', () => {
  const dir = tempDir('guard-io');
  installPushGuard(dir, { url: '', realGit: '/usr/bin/git' });
  const all = files(dir);
  assert.ok(all.length >= 8, 'hooks, shim, env.sh and zsh files were written');
  const before = new Map(all.map(f => [f, fs.statSync(f).ctimeMs]));
  // A chmod, even to the same mode, moves ctime: so an unchanged ctime means no write and no chmod.
  for (let i = 0; i < 3; i++) assert.deepEqual(ensurePushGuard(), []);
  for (const f of all) assert.equal(fs.statSync(f).ctimeMs, before.get(f), `${path.relative(dir, f)} was touched`);

  // A hook whose mode changed is put back, and said.
  const prePush = path.join(dir, 'pre-push');
  fs.chmodSync(prePush, 0o644);
  assert.deepEqual(ensurePushGuard(), ['pre-push']);
  assert.equal((fs.statSync(prePush).mode & 0o777).toString(8), '755');
  // A file whose content changed (same size or not) is rewritten, and said.
  const envSh = path.join(dir, 'env.sh');
  const good = fs.readFileSync(envSh, 'utf8');
  fs.writeFileSync(envSh, 'x'.repeat(Buffer.byteLength(good)));
  assert.deepEqual(ensurePushGuard(), ['env.sh']);
  assert.equal(fs.readFileSync(envSh, 'utf8'), good);
  fs.writeFileSync(envSh, 'short');
  assert.deepEqual(ensurePushGuard(), ['env.sh']);
  assert.equal(fs.readFileSync(envSh, 'utf8'), good);
  assert.deepEqual(ensurePushGuard(), []);
});

const prompt = (entryId: string): PendingPrompt => ({ entryId, prompt: `do ${entryId}`, task: { summary: entryId, source: 'user', entryId }, images: [], state: 'queued', at: 1 });
const ids = (file: string) => (new PromptQueues(file).load().get('a1') ?? []).map(p => [p.entryId, p.state]);

test('prompt queues: changes are saved later, together, off the turn; the last state wins', async () => {
  const dir = tempDir('queue-debounce');
  const file = path.join(dir, 'queued-prompts.json');
  const queues = new PromptQueues(file, () => {}, { delayMs: 30 });
  queues.load();
  queues.add('a1', prompt('e1'));
  queues.add('a1', prompt('e2'));
  queues.started('a1', 'e1');
  assert.ok(!fs.existsSync(file), 'nothing written synchronously by the change itself');
  await queues.idle();
  assert.deepEqual(ids(file), [['e1', 'running'], ['e2', 'queued']]);
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  assert.ok(!fs.readdirSync(dir).some(f => f.includes('.tmp')), 'no temporary file left');
  queues.ended('a1');
  queues.cancelled('a1', 'e2');
  await queues.idle();
  assert.equal(new PromptQueues(file).load().size, 0);
});

test('prompt queues: a change made while a save is under way is saved after it, in order', async () => {
  const dir = tempDir('queue-single-flight');
  const file = path.join(dir, 'queued-prompts.json');
  const queues = new PromptQueues(file, () => {}, { delayMs: 30 });
  queues.load();
  queues.add('a1', prompt('e1'));
  const first = (queues as unknown as { writeLater(): Promise<void> }).writeLater(); // the write is under way now
  queues.add('a1', prompt('e2'));
  await first;
  await queues.idle();
  assert.deepEqual(ids(file), [['e1', 'queued'], ['e2', 'queued']]);
});

test('prompt queues: a flush during a save wins; the older save never lands over it', async () => {
  const dir = tempDir('queue-generation');
  const file = path.join(dir, 'queued-prompts.json');
  const queues = new PromptQueues(file, () => {}, { delayMs: 30 });
  queues.load();
  queues.add('a1', prompt('e1'));
  const older = (queues as unknown as { writeLater(): Promise<void> }).writeLater(); // writes [e1]
  queues.add('a1', prompt('e2'));
  queues.flush(); // writes [e1, e2] now
  assert.deepEqual(ids(file), [['e1', 'queued'], ['e2', 'queued']]);
  await older;
  await queues.idle();
  assert.deepEqual(ids(file), [['e1', 'queued'], ['e2', 'queued']], 'the older write was dropped, not renamed over the flush');
  assert.ok(!fs.readdirSync(dir).some(f => f.includes('.tmp')), 'its temporary file was removed');
});

test('prompt queues: closing (freeze) writes what waits at once, and nothing after', async () => {
  const dir = tempDir('queue-freeze');
  const file = path.join(dir, 'queued-prompts.json');
  const queues = new PromptQueues(file, () => {}, { delayMs: 10_000 });
  queues.load();
  queues.add('a1', prompt('e1'));
  queues.freeze();
  assert.deepEqual(ids(file), [['e1', 'queued']], 'on disk at once, without waiting for the debounce');
  queues.add('a1', prompt('e2'));
  queues.started('a1', 'e1');
  queues.flush();
  await queues.idle();
  assert.deepEqual(ids(file), [['e1', 'queued']]);
});
