import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Channels, type ChannelHost } from '../server/comms/channels.ts';
import { Mailbox, type Delivery } from '../server/comms/mailbox.ts';
import { HttpError } from '../server/errors.ts';
import { Store } from '../server/store.ts';
import { alignHints, findMentions, mentionContext, type MentionRef } from '../shared/mentions.ts';
import { rolePreset } from '../shared/roles.ts';
import type { Agent, PeerMessage } from '../shared/types.ts';
import { CHANNEL_SCENARIOS, CHANNEL_STATE, type ChannelHostScript, type ChannelScenario } from './fixtures/mail/channel-scenarios.ts';

// ACH-270 (R11a): the golden trace the Rust Channels (rust/podcode-core/src/state/channels.rs) is
// tested against: each scenario runs against the TypeScript Channels and Mailbox, wired as
// manager.ts wires them, with ids from a counter, a set clock and setImmediate queued, recording
// every host call as JSON when it was made, each step's result or refusal, and the channels, posts,
// post files and mail at the end. Mentions in user posts are the host's (shared/mentions.ts): the
// table of what they give for each post's text is recorded for the Rust host to answer with. If
// channels.ts changes on purpose, regenerate it (PODCODE_WRITE_GOLDEN=1).

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'mail', 'channels-golden.json');

function mentionTable(s: ChannelScenario) {
  if (!s.lookup) return {};
  const lookup = s.lookup as Parameters<typeof findMentions>[1];
  const texts = s.steps.filter(step => step.op === 'postAsUser').map(step => String(step.args?.[1] ?? '').trim());
  return Object.fromEntries(texts.map(text => {
    const mentions = findMentions(text, { ...lookup, channel: true, hints: alignHints(text, []) });
    const context = mentionContext(mentions, { ...lookup, channel: true, roleName: role => rolePreset(role as Agent['role']).name }, text);
    return [text, { mentions, context }];
  }));
}

async function run(s: ChannelScenario) {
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channels-golden-'));
  const settle = () => new Promise<void>(resolve => realImmediate(() => resolve()));
  let opened: Store | undefined;
  try {
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(CHANNEL_STATE));
    const store = new Store(dir);
    opened = store;
    store.load();
    let script: ChannelHostScript = { ...s.host };
    let trace: string[] = [];
    const record = (...call: unknown[]) => { trace.push(JSON.stringify(call)); };
    let channels!: Channels;
    const delivery: Delivery = {
      ready: id => { record('ready', id); return !(script.notReady ?? []).includes(id); },
      send: (id, text, task) => {
        record('send', id, text, task);
        if ((script.sendFails ?? []).includes(id)) throw new Error(`Could not start ${id}.`);
      },
      changed: m => { record('changed', m); channels.messageChanged(m); },
      conversationChanged: c => record('conversationChanged', c),
      inChannel: (channelId, agentId) => channels.isMember(channelId, agentId),
      channelPrompt: m => channels.mentionPrompt(m),
    };
    const mailbox = new Mailbox(store, delivery, () => clock);
    const host: ChannelHost = {
      broadcast: event => record('broadcast', event),
      startUserTask: (agentId, text, prompt, task, channel, images, mentions) => {
        record('startUserTask', agentId, text, prompt, task, channel, images, mentions);
        if ((script.startFails ?? []).includes(agentId)) throw new Error(`No workspace for ${agentId}.`);
      },
      ...(s.lookup ? { mentionLookup: () => { record('mentionLookup'); return s.lookup as ReturnType<NonNullable<ChannelHost['mentionLookup']>>; } } : {}),
    };
    channels = new Channels(store, mailbox, host);
    const allPosts = () => [...store.posts.values()].flat();
    const ref = (a: unknown): unknown => {
      if (typeof a !== 'string') return a;
      const newest = (text: string) => store.messages.findLast(m => m.text === text);
      if (a.startsWith('$text:')) return newest(a.slice(6))?.id ?? a;
      if (a.startsWith('$msg:')) return newest(a.slice(5)) ?? a;
      if (a.startsWith('$post:')) return allPosts().findLast(p => p.text === a.slice(6))?.id ?? a;
      if (a.startsWith('$chan:')) return [...store.channels.values()].find(c => c.name === a.slice(6))?.id ?? a;
      return a;
    };
    const refs = (a: unknown): unknown => (a && typeof a === 'object' && !Array.isArray(a) ? Object.fromEntries(Object.entries(a).map(([k, v]) => [k, ref(v)])) : ref(a));
    const results = [];
    for (const step of s.steps) {
      trace = [];
      const args = (step.args ?? []).map(refs) as any[];
      let result: unknown = null;
      try {
        switch (step.op) {
          case 'clock': clock = step.at!; break;
          case 'host': script = { ...step.host }; break;
          case 'create': result = channels.create(args[0]); break;
          case 'update': result = channels.update(args[0], args[1]); break;
          case 'remove': channels.remove(args[0]); break;
          case 'seen': channels.seen(args[0]); break;
          case 'posts': result = channels.posts(args[0], args[1]); break;
          case 'list': result = channels.list(); break;
          case 'userPost': result = channels.userPost(args[0], args[1]) ?? null; break;
          case 'postAsUser': result = channels.postAsUser(args[0], args[1], args[2], args[3], args[4], args[5], args[6]); break;
          case 'postAsAgent': result = channels.postAsAgent(args[0], args[1], args[2], args[3], args[4] ?? false, args[5]); break;
          case 'replyInChannel': result = channels.replyInChannel(args[0], args[1] as PeerMessage, args[2], args[3]); break;
          case 'forAgent': result = channels.forAgent(args[0]); break;
          case 'read': result = channels.read(args[0], args[1], args[2], args[3]); break;
          case 'turnStarted': channels.turnStarted(args[0], args[1] ?? undefined); break;
          case 'needsUser': channels.needsUser(args[0], args[1]); break;
          case 'turnEnded': channels.turnEnded(args[0], args[1], args[2], args[3]); break;
          case 'cancelled': channels.cancelled(args[0], args[1], args[2]); break;
          case 'sessionClosed': channels.sessionClosed(args[0], args[1]); break;
          case 'agentRemoved': channels.agentRemoved(args[0]); break;
          case 'recover': channels.recover(); break;
          case 'mentionPrompt': result = channels.mentionPrompt(args[0] as PeerMessage); break;
          case 'finish': mailbox.finish(args[0], args[1], args[2]); break;
          default: throw new Error(`unknown op ${step.op}`);
        }
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        result = { status: err.status, error: err.message };
      }
      const returned = JSON.stringify(result ?? null);
      await settle();
      while (immediates.length) { immediates.shift()!(); await settle(); }
      results.push({ result: returned, trace });
    }
    const files = Object.fromEntries(fs.readdirSync(path.join(dir, 'channels')).sort().map(f => [f, fs.readFileSync(path.join(dir, 'channels', f), 'utf8')]));
    return {
      name: s.name, host: s.host, lookup: s.lookup ?? null, mentionTable: mentionTable(s), steps: s.steps, results,
      channels: JSON.stringify([...store.channels.values()]), posts: JSON.stringify(Object.fromEntries(store.posts)), files,
      mail: JSON.stringify({ messages: store.messages, conversations: store.conversations }),
    };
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

test('the Channels golden trace matches what the TypeScript Channels do', async () => {
  const table = [];
  for (const s of CHANNEL_SCENARIOS) table.push(await run(s));
  const now = `${JSON.stringify({ state: JSON.stringify(CHANNEL_STATE), scenarios: table }, null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') fs.writeFileSync(GOLDEN, now);
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'channels.ts changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/state/channels.rs');
});
