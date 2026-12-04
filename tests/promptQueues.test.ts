import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Entry, EngineInfo, ServerEvent } from '../shared/types.ts';
import { AgentManager } from '../server/manager.ts';
import { PromptQueues, type PendingPrompt } from '../server/promptQueues.ts';
import { Store } from '../server/store.ts';
import { FakeDreamEngine, FakeRunner, projectDir, tempDir } from './helpers.ts';

// ACH-106: the user's prompts queued behind a turn survive a PodCode restart, and the turn that was
// running is marked cut, never run twice.

const ENGINE: EngineInfo = { available: true, path: '/usr/bin/false', version: '0.0.0' };

/** A PodCode on `dataDir`: a new Store and manager each time, as a restart makes them. */
function boot(dataDir: string) {
  const store = new Store(dataDir);
  store.load();
  const events: ServerEvent[] = [];
  const runners: FakeRunner[] = [];
  const manager = new AgentManager(store, { broadcast: event => events.push(event) }, { claude: ENGINE, codex: ENGINE, orcacode: ENGINE, antigravity: ENGINE }, {
    createRunner: ctx => { const r = new FakeRunner(ctx); runners.push(r); return r; },
    worktreesRoot: path.join(dataDir, '..', 'worktrees'),
    dreamEngine: new FakeDreamEngine().engine,
  });
  manager.init();
  return { store, manager, events, runners, sent: () => runners.flatMap(r => r.sent.map(s => s.text.split('\n')[0])) };
}

const queueFile = (dataDir: string) => path.join(dataDir, 'queued-prompts.json');
/** Saves are debounced (ACH-232): write the manager's queue now, as a periodic save or a close would, then read it back. */
const onDisk = (manager: AgentManager, dataDir: string) => { manager['queues'].flush(); return new PromptQueues(queueFile(dataDir)).load(); };
const notes = (entries: Entry[]) => entries.filter(e => e.kind === 'system').map(e => e.text);

async function withAgent() {
  const root = tempDir('queues');
  const dataDir = path.join(root, '.podcode');
  const first = boot(dataDir);
  const project = first.manager.addProject({ path: projectDir(root, 'app') });
  const agent = await first.manager.create({ name: 'Ada', engine: 'claude', projectIds: [project.id] });
  return { root, dataDir, first, agent };
}

test('the store: a prompt is queued, then running, then gone; written whole, for this user only', () => {
  const dir = tempDir('queue-store');
  const file = path.join(dir, 'queued-prompts.json');
  const queues = new PromptQueues(file);
  queues.load();
  const p = (entryId: string): PendingPrompt => ({ entryId, prompt: `do ${entryId}`, task: { summary: entryId, source: 'user', entryId }, images: [], state: 'queued', at: 1 });
  queues.add('a1', p('e1'));
  queues.add('a1', p('e2'));
  queues.flush();
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  assert.ok(!fs.existsSync(`${file}.tmp`), 'renamed into place');
  queues.started('a1', 'e1');
  queues.flush();
  let again = new PromptQueues(file).load();
  assert.deepEqual(again.get('a1')?.map(x => [x.entryId, x.state]), [['e1', 'running'], ['e2', 'queued']]);
  queues.ended('a1');
  queues.cancelled('a1', 'e2');
  queues.flush();
  again = new PromptQueues(file).load();
  assert.equal(again.size, 0);
  // Frozen (shutting down): nothing changes any more.
  queues.add('a1', p('e3'));
  queues.freeze();
  queues.started('a1', 'e3');
  queues.cancelled('a1', 'e3');
  queues.clear('a1');
  assert.deepEqual(new PromptQueues(file).load().get('a1')?.map(x => [x.entryId, x.state]), [['e3', 'queued']]);
});

test('a corrupt or odd file never stops PodCode: moved aside, unusable entries dropped', async () => {
  const dir = tempDir('queue-bad');
  const file = path.join(dir, 'queued-prompts.json');
  const lines: string[] = [];
  fs.writeFileSync(file, 'my secret plan {"version":1,"agents":{"a1":[{"entryId":"e1"');
  assert.equal(new PromptQueues(file, line => lines.push(line)).load().size, 0);
  assert.doesNotMatch(lines.join('\n'), /secret/, 'the parser quotes the file; the log never does');
  assert.ok(fs.readdirSync(dir).some(f => f.startsWith('queued-prompts.json.corrupt-')), 'kept for a look, out of the way');
  assert.match(lines[0], /could not be read/);
  assert.doesNotMatch(lines.join('\n'), /e1/, 'the log names the file, never its contents');
  fs.writeFileSync(file, JSON.stringify({ version: 1, agents: { a1: [{ entryId: 'e1' }, { entryId: 'e2', prompt: 'x', task: { summary: 'x', source: 'user' }, images: [], state: 'queued', at: 1 }], a2: 'nope' } }));
  assert.deepEqual([...new PromptQueues(file).load()].map(([id, list]) => [id, list.map(x => x.entryId)]), [['a1', ['e2']]]);

  // And a PodCode starting on a corrupt file starts.
  const { dataDir, first } = await withAgent();
  await first.manager.shutdown();
  fs.writeFileSync(queueFile(dataDir), 'not json');
  const next = boot(dataDir);
  assert.equal(next.manager.snapshot().agents.length, 1);
  assert.deepEqual(next.sent(), []);
});

test('a crash mid-queue: the running turn is marked cut, the queued prompts run again in order, once', async () => {
  const { dataDir, first, agent } = await withAgent();
  first.manager.send(agent.id, 'first task');
  first.manager.send(agent.id, 'second task');
  first.manager.send(agent.id, 'third task');
  assert.deepEqual(first.sent(), ['first task'], 'one turn at a time');
  assert.equal(first.manager.snapshot().agents[0].queued, 2);
  first.store.flush(); // the state as a periodic save left it; then the process dies (no shutdown)
  first.manager['queues'].flush();

  const second = boot(dataDir);
  assert.deepEqual(second.sent(), ['second task'], 'the queue runs again; the cut turn does not');
  const after = second.manager.snapshot().agents[0];
  assert.equal(after.queued, 1, 'third waits behind second, as /api/health counts it');
  assert.ok(notes(second.manager.entries(agent.id)).includes('PodCode restarted; this turn was cut. The messages queued behind it run next.'));
  assert.equal(second.manager.entries(agent.id).filter(e => e.kind === 'user').length, 3, 'no user entry added twice');

  // Another crash while "second" runs: it is cut too, and only "third" runs.
  second.store.flush();
  second.manager['queues'].flush();
  const third = boot(dataDir);
  assert.deepEqual(third.sent(), ['third task']);
  third.runners[0].complete();
  assert.equal(third.manager.snapshot().agents[0].queued, 0);
  assert.equal(onDisk(third.manager, dataDir).size, 0, 'nothing left once it ran');
  // Every prompt ran exactly once across the three runs.
  assert.deepEqual([...first.sent(), ...second.sent(), ...third.sent()], ['first task', 'second task', 'third task']);
  const fourth = boot(dataDir);
  assert.deepEqual(fourth.sent(), [], 'and a later start replays nothing');
});

test('a clean quit keeps the queue too: no "cancelled" notes, the running turn cut on start', async () => {
  const { dataDir, first, agent } = await withAgent();
  first.manager.send(agent.id, 'first task');
  first.manager.send(agent.id, 'second task');
  await first.manager.shutdown();
  assert.ok(!notes(first.manager.entries(agent.id)).some(t => t.startsWith('Queued message cancelled')), 'waiting, not cancelled');
  const next = boot(dataDir);
  assert.deepEqual(next.sent(), ['second task']);
  assert.ok(notes(next.manager.entries(agent.id)).includes('PodCode restarted; this turn was cut. The messages queued behind it run next.'));
});

test('a stop, a finished turn and a removed agent leave nothing to replay; a missing image is left out', async () => {
  const { root, dataDir, first, agent } = await withAgent();
  first.manager.send(agent.id, 'first task');
  first.manager.send(agent.id, 'second task');
  await first.manager.stop(agent.id);
  assert.equal(onDisk(first.manager, dataDir).size, 0, 'stopped: the queued prompt was cancelled');
  first.manager.send(agent.id, 'third task');
  first.runners.at(-1)!.complete();
  assert.equal(onDisk(first.manager, dataDir).size, 0, 'finished');

  // A queued prompt with an image whose file is gone by the restart.
  first.manager.send(agent.id, 'fourth task');
  const image = first.manager.saveAttachment(agent.id, Buffer.from('iVBORw0KGgo=', 'base64'), 'shot.png');
  first.manager.send(agent.id, 'fifth task', [image.id]);
  const saved = onDisk(first.manager, dataDir).get(agent.id)!;
  assert.equal(saved[1].images.length, 1, 'kept as its file path, not its bytes');
  assert.ok(!JSON.stringify(saved).includes('iVBORw0KGgo'));
  fs.rmSync(saved[1].images[0].path);
  first.store.flush();
  const next = boot(dataDir);
  assert.deepEqual(next.sent(), ['fifth task']);
  assert.equal(next.runners[0].sent[0].images, undefined, 'the missing image is left out, the prompt still runs');

  // Removed: its queue goes with it.
  next.manager.send(agent.id, 'sixth task');
  await next.manager.remove(agent.id);
  assert.equal(onDisk(next.manager, dataDir).size, 0);
  void root;
});

test('a .tmp left by a crash with wider permissions still ends up readable by this user only', () => {
  const dir = tempDir('queue-tmp');
  const file = path.join(dir, 'queued-prompts.json');
  fs.writeFileSync(`${file}.tmp`, 'left over', { mode: 0o644 });
  assert.equal((fs.statSync(`${file}.tmp`).mode & 0o777).toString(8), '644');
  const queues = new PromptQueues(file);
  queues.load();
  queues.add('a1', { entryId: 'e1', prompt: 'do it', task: { summary: 'do it', source: 'user', entryId: 'e1' }, images: [], state: 'queued', at: 1 });
  queues.flush();
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  assert.ok(!fs.existsSync(`${file}.tmp`));
});

