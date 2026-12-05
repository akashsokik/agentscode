import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Mailbox, type Delivery, type SideAnswer } from '../server/comms/mailbox.ts';
import { HttpError } from '../server/errors.ts';
import { Store } from '../server/store.ts';
import type { Conversation, PeerMessage } from '../shared/types.ts';
import { BASE_STATE, SCENARIOS, type Host, type Scenario } from './fixtures/mail/scenarios.ts';

// ACH-270 (R11a): the golden trace the Rust Mailbox (rust/podcode-core/src/state/mailbox.rs) is
// tested against: each scenario's steps run against the TypeScript Mailbox with ids from a counter,
// a set clock and setImmediate queued, recording every host call (as JSON when it was made), each
// step's result or refusal and its writes of state.json, and the mail at the end. If mailbox.ts changes on
// purpose, regenerate it (PODCODE_WRITE_GOLDEN=1) and the Rust test shows what to port.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'mail', 'mailbox-golden.json');
const MESSAGE_OPS = new Set(['send', 'reply', 'mention', 'delegate', 'report', 'fromPeer']);

/** The scenario's state.json: the base, with its own keys (and settings) over it. */
function stateOf(s: Scenario): object {
  const own = (s.state ?? {}) as { settings?: object };
  return { ...BASE_STATE, ...own, settings: { ...BASE_STATE.settings, ...own.settings } };
}

/** preparePrompt's time is the wall clock's in TypeScript; both sides write it as <time>. */
const timeless = (text: string) => text.replace(/snapshot at \S+ \(/, 'snapshot at <time> (');

async function run(s: Scenario) {
  const realUUID = crypto.randomUUID;
  const realNow = Date.now;
  const realImmediate = globalThis.setImmediate;
  let n = 0;
  let clock = 0;
  const immediates: (() => void)[] = [];
  crypto.randomUUID = (() => `u${++n}`) as typeof crypto.randomUUID;
  syncBuiltinESMExports();
  Date.now = () => clock;
  globalThis.setImmediate = ((fn: () => void) => { immediates.push(fn); }) as unknown as typeof setImmediate;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-golden-'));
  const settle = () => new Promise<void>(resolve => realImmediate(() => resolve()));
  let opened: Store | undefined;
  try {
    const state = stateOf(s);
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
    const store = new Store(dir);
    opened = store;
    store.load();
    let flushes = 0;
    const flush = store.flush.bind(store);
    store.flush = () => { flushes++; flush(); };
    let script: Host = { ...s.host };
    let trace: string[] = [];
    const record = (...call: unknown[]) => { trace.push(JSON.stringify(call)); };
    const answers = new Map<string, (answer: SideAnswer) => void>();
    const host: Delivery = {
      ready: id => { record('ready', id); return !(script.notReady ?? []).includes(id); },
      send: (id, text, task) => {
        record('send', id, timeless(text), task);
        if ((script.sendFails ?? []).includes(id)) throw new Error(`Could not start ${id}.`);
      },
      changed: m => record('changed', m),
      conversationChanged: c => record('conversationChanged', c),
      inChannel: (channel, id) => { record('inChannel', channel, id); return (script.channels?.[channel] ?? []).includes(id); },
      hold: (id, m) => { record('hold', id, m.id); return script.hold?.[m.text] ?? null; },
      userTurn: id => { record('userTurn', id); return (script.userTurn ?? []).includes(id); },
      sideSettled: (id, m, reply, reason) => record('sideSettled', id, m, reply, reason),
      urgent: (id, m) => { record('urgent', id, m.id); return (script.urgentFrom ?? []).includes(m.fromAgentId); },
      issueNews: (m, keys) => { record('issueNews', m.id, keys); return script.news ? `NEWS about ${keys.join(', ')}` : null; },
      queued: m => record('queued', m.id),
      ...(s.host.channelPrompt ? { channelPrompt: (m: PeerMessage) => { record('channelPrompt', m.id); return `CHANNEL ${m.channelId} ${m.id}\n${m.text}`; } } : {}),
      ...(s.host.answersBeside ? {
        side: (id: string, m: PeerMessage) => {
          record('side', id, m.id);
          if (!(script.sideFor ?? []).includes(id)) return null;
          return new Promise<SideAnswer>(resolve => answers.set(m.id, resolve));
        },
      } : {}),
    };
    const mailbox = new Mailbox(store, host, () => clock);
    const ref = (a: unknown): unknown => {
      if (typeof a !== 'string') return a;
      const newest = (text: string) => store.messages.findLast(m => m.text === text);
      if (a.startsWith('$text:')) return newest(a.slice(6))?.id ?? a;
      if (a.startsWith('$conv:')) return newest(a.slice(6))?.conversationId ?? a;
      if (a.startsWith('$starts:')) return store.messages.findLast(m => m.text.startsWith(a.slice(8)))?.id ?? a;
      return a;
    };
    const refs = (a: unknown): unknown => (a && typeof a === 'object' && !Array.isArray(a) ? Object.fromEntries(Object.entries(a).map(([k, v]) => [k, ref(v)])) : ref(a));
    const results = [];
    for (const step of s.steps) {
      trace = [];
      const before = flushes;
      const args = (step.args ?? []).map(refs) as any[];
      let result: unknown = null;
      let note: string | null | undefined;
      try {
        switch (step.op) {
          case 'clock': clock = step.at!; break;
          case 'host': script = { ...step.host, channelPrompt: s.host.channelPrompt, answersBeside: s.host.answersBeside }; break;
          case 'send': result = mailbox.send(args[0], args[1], args[2], args[3], args[4]); break;
          case 'reply': result = mailbox.reply(args[0], args[1], args[2], args[3]); break;
          case 'mention': result = mailbox.mention(args[0], args[1], args[2], args[3], args[4], args[5]); break;
          case 'delegate': result = mailbox.delegate(args[0], args[1], args[2], args[3]); break;
          case 'report': result = mailbox.report(args[0], args[1], args[2]); break;
          case 'fromPeer': result = mailbox.fromPeer(args[0], args[1]); break;
          case 'drain': mailbox.drain(args[0]); break;
          case 'drainAll': mailbox.drainAll(); break;
          case 'recover': mailbox.recover(); break;
          case 'finish': mailbox.finish(args[0], args[1], args[2]); break;
          case 'supersede': mailbox.supersede(args[0], args[1]); break;
          case 'takeUrgent': result = mailbox.takeUrgent(args[0]); break;
          case 'takeSideAnswers': result = mailbox.takeSideAnswers(args[0], args[1]); break;
          case 'settleSide': answers.get(args[1])?.(args[2]); break;
          case 'stop': mailbox.stop(args[0]); break;
          case 'stopConversation': result = mailbox.stopConversation(args[0]); break;
          case 'cancelChannel': mailbox.cancelChannel(args[0], args[1], args[2]); break;
          case 'forget': mailbox.forget(args[0]); break;
          case 'shutdown': mailbox.shutdown(); break;
          case 'userTask': mailbox.userTask(args[0]); break;
          case 'collected': result = mailbox.collected(args[0], args[1], args[2]); break;
          case 'cancelForDevice': mailbox.cancelForDevice(args[0]); break;
          case 'pendingFor': result = mailbox.pendingFor(args[0]); break;
          case 'copy': result = mailbox.copy(args[0] as PeerMessage, args[1] as Conversation, args[2]); break;
          case 'mirror': mailbox.mirror(args[0], args[1], args[2]); break;
          case 'history': result = mailbox.history(args[0]); break;
          case 'pending': result = mailbox.pending(args[0]); break;
          case 'delegations': result = mailbox.delegations(args[0]); break;
          case 'openRequest': result = mailbox.openRequest(args[0], args[1], args[2]) ?? null; break;
          case 'teammates': result = mailbox.teammates(args[0]); break;
          case 'preparePrompt': result = timeless(mailbox.preparePrompt(args[0], args[1])); break;
          case 'sees': result = mailbox.sees(args[0], store.agents.get(args[1])!); break;
          case 'activeMessage': result = mailbox.activeMessage(args[0]) ?? null; break;
          default: throw new Error(`unknown op ${step.op}`);
        }
        if (MESSAGE_OPS.has(step.op)) note = mailbox.receiptNote(result as PeerMessage) ?? null;
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        result = { status: err.status, error: err.message };
      }
      // The receipt as the caller got it, before the drains it scheduled change the message.
      const returned = JSON.stringify(result ?? null);
      // What setImmediate and the side answers' promises would run next, in order.
      await settle();
      while (immediates.length) { immediates.shift()!(); await settle(); }
      results.push({
        result: returned, ...(note !== undefined ? { note } : {}), trace, flushes: flushes - before,
      });
    }
    // The mail as the scenario leaves it (each change on the way is in the trace, as `changed`).
    const mail = JSON.stringify({ messages: store.messages, conversations: store.conversations });
    return { name: s.name, state: JSON.stringify(state), host: s.host, steps: s.steps, results, mail };
  } finally {
    // The Store's 150 ms save would write the folder back after it is removed (ALL-N33): let a
    // write under way end, and write now, which cancels the one waiting.
    if (opened) {
      await (opened as unknown as { writing: Promise<unknown> | null }).writing;
      Store.prototype.flush.call(opened);
    }
    crypto.randomUUID = realUUID;
    syncBuiltinESMExports();
    Date.now = realNow;
    globalThis.setImmediate = realImmediate;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the Mailbox golden trace matches what the TypeScript Mailbox does', async () => {
  const table = [];
  for (const s of SCENARIOS) table.push(await run(s));
  const now = `${JSON.stringify(table, null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') fs.writeFileSync(GOLDEN, now);
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'mailbox.ts changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/state/mailbox.rs');
});
