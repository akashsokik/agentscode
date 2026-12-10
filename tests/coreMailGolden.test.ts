import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { FakeDreamEngine, FakeRunner, tempDir } from './helpers.ts';

// ACH-342 (R11-4): the golden trace the core's paired-mail routes (rust/podcode-core/src/core/comms.rs)
// are tested against. Each step runs the TypeScript manager's own method (receivePaired, pairedStatus,
// peerMessage, peerPending, peerCollected) on a seeded home, with ids from a counter, a set clock and
// no agent ready for a turn (no turn loop under core=rust yet, so mail waits queued on both sides),
// and records its answer, then state.json and the transcripts as written. The Rust test starts from
// the state this test's manager had after init and replays the steps. If manager.ts or mailbox.ts
// change on purpose, regenerate it (PODCODE_WRITE_GOLDEN=1).

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'mail', 'core-mail-golden.json');
const NOW = 1_800_000_000_000;
const MACHINE = { id: 'mach_aaaaaaaa', name: 'Studio' };
const ENGINE = { available: true, path: '/usr/bin/false', version: '0.0.0' };

const SEED = {
  agents: [
    { id: 'a1', name: 'Ada', role: 'lead', engine: 'codex', projectIds: null, status: 'idle', autonomy: 'full', instructions: '', avatar: { shape: 'dome', color: 'rose', eyes: 'tall' } },
    { id: 'b2', name: 'Bo', role: 'dev', engine: 'codex', projectIds: null, status: 'idle', autonomy: 'full', instructions: '', avatar: { shape: 'disc', color: 'coral', eyes: 'round' } },
  ],
  projects: [],
  messages: [
    // Ada asked a paired Mac's agent (r1) for a review; that Mac answers m-ans below.
    { id: 'mach_aaaaaaaa--q1', conversationId: 'c-pair', fromAgentId: 'a1', fromName: 'Ada', toAgentId: 'mach_aaaaaaaa--r1', toName: 'Rex', text: 'Please review feat/x', expectsReply: true, ts: NOW - 60_000, status: 'delivering', delegation: { task: 'Review feat/x', context: '', acceptanceCriteria: '' } },
    // Ada answered a paired device's agent: it waits there to be collected.
    { id: 'p-wait', conversationId: 'c-dev', fromAgentId: 'a1', fromName: 'Ada', toAgentId: 'remote:d1:dv', toName: 'Dev', text: 'Here you go', expectsReply: false, ts: NOW - 30_000, status: 'queued' },
  ],
  conversations: [
    { id: 'c-pair', startedBy: 'a1', messageLimit: 0, stopped: false, createdAt: NOW - 60_000 },
    { id: 'c-dev', startedBy: 'remote:d1:dv', messageLimit: 0, stopped: false, createdAt: NOW - 40_000 },
  ],
};

const answer = (machine: unknown, message: Record<string, unknown>) => ({ op: 'receive', machine, message });
export const STEPS: Record<string, unknown>[] = [
  answer(MACHINE, { id: 'm-ans', fromAgentId: 'r1', fromName: 'Rex', toAgentId: 'remote:dev1:a1', replyTo: 'q1', text: '  Looks good  ', expectsReply: false, report: { outcome: 'passed', summary: 'All   checks\npass', evidence: 'npm test: 0 fail' } }),
  answer(MACHINE, { id: 'm-ans', fromAgentId: 'r1', toAgentId: 'remote:dev1:a1', replyTo: 'q1', text: 'again' }),
  answer(MACHINE, { id: 'm-x', fromAgentId: 'r1', toAgentId: 'remote:dev1:a1', replyTo: 'nope', text: 'no original' }),
  answer(MACHINE, { id: 'm-e', fromAgentId: 'r1', toAgentId: 'remote:dev1:a1', replyTo: 'q1', text: '   ' }),
  answer(MACHINE, { id: 'm-w', fromAgentId: 'r1', toAgentId: 'remote:dev1:b2', replyTo: 'q1', text: 'to Bo, who did not ask' }),
  answer(MACHINE, { id: 7, fromAgentId: 'r1', toAgentId: 'remote:dev1:a1', replyTo: 'q1', text: 'no id' }),
  { op: 'status', machine: MACHINE, message: { id: 'q1', status: 'delivered' } },
  { op: 'peerMessage', deviceId: 'd1', message: { id: 'dv-1', fromAgentId: 'dv', fromName: 'Dev', toAgentId: 'b2', text: 'Can you help with the build?', expectsReply: true } },
  { op: 'peerPending', deviceId: 'd1' },
  { op: 'peerCollected', deviceId: 'd1', id: 'p-wait', status: 'delivered' },
  { op: 'peerCollected', deviceId: 'd1', id: 'missing', status: 'delivered' },
];

/** A file as written, with the run's own data folder as <HOME> (the Rust replay puts its own back). */
function read(dir: string, file: string): string | null {
  try { return fs.readFileSync(path.join(dir, file), 'utf8').replaceAll(dir, '<HOME>'); } catch { return null; }
}

async function run() {
  const dir = tempDir('core-mail');
  const data = path.join(dir, '.podcode');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify(SEED));
  const realUUID = crypto.randomUUID;
  const realNow = Date.now;
  let n = 0;
  crypto.randomUUID = (() => `u${++n}`) as typeof crypto.randomUUID;
  syncBuiltinESMExports();
  Date.now = () => NOW;
  try {
    const store = new Store(data);
    store.load();
    const manager = new AgentManager(store, new Hub(), { claude: ENGINE, codex: ENGINE, orcacode: ENGINE, antigravity: ENGINE }, {
      createRunner: ctx => new FakeRunner(ctx),
      worktreesRoot: path.join(dir, 'worktrees'),
      dreamEngine: new FakeDreamEngine().engine,
    });
    // No turn loop: no agent may start a turn, so mail waits queued (the core's default, ACH-342).
    (manager as unknown as { canStartTurn: () => boolean }).canStartTurn = () => false;
    manager.init();
    await new Promise(resolve => setImmediate(resolve));
    store.flush();
    const start = read(data, 'state.json');
    const startTranscripts = { a1: read(data, 'transcripts/a1.jsonl'), b2: read(data, 'transcripts/b2.jsonl') };
    n = 0;
    const steps = [];
    for (const step of STEPS) {
      let out: unknown;
      try {
        out = step.op === 'receive' ? manager.receivePaired(step.machine as never, step.message as never)
          : step.op === 'status' ? (manager.pairedStatus(step.machine as never, step.message as never), null)
          : step.op === 'peerMessage' ? manager.peerMessage(step.deviceId as string, step.message as never)
          : step.op === 'peerPending' ? manager.peerPending(step.deviceId as string)
          : manager.peerCollected(step.deviceId as string, step.id as string, step.status as never);
        // Copied now: a later step may change the same object (peerCollected marks what peerPending listed).
        out = { ok: out === undefined ? null : JSON.parse(JSON.stringify(out)) };
      } catch (err) {
        out = { status: (err as { status?: number }).status ?? 500, error: (err as Error).message };
      }
      for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
      store.flush();
      steps.push({ ...step, out, state: read(data, 'state.json'), transcripts: { a1: read(data, 'transcripts/a1.jsonl'), b2: read(data, 'transcripts/b2.jsonl') } });
    }
    await manager.shutdown();
    return { now: NOW, start, startTranscripts, steps };
  } finally {
    crypto.randomUUID = realUUID;
    syncBuiltinESMExports();
    Date.now = realNow;
  }
}

test('the core paired-mail golden matches what the TypeScript manager does', async () => {
  const now = `${JSON.stringify(await run(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, now); }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'manager.ts paired mail changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/core/comms.rs');
});
