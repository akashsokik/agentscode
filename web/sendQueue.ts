/**
 * The page's outbox (web/outbox.ts, ACH-228, ACH-D190): every composer sends through here, so a
 * message shows at once and goes out in the background, in order, with retries, and outlives a
 * reload. Each window kind keeps its own line (the quick window's sends are its own), and the Web
 * Locks API keeps two tabs of the same kind from sending the same line at once.
 */
import { useSyncExternalStore } from 'react';
import type { MentionHint } from '../shared/mentions.ts';
import { api } from './api.ts';
import { Outbox, queueKey, type PendingSend, type SendPayload, type SendTarget } from './outbox.ts';
import { loadEntries, loadPosts, onServerEvent } from './store.ts';

function windowKind(): 'quick' | 'main' {
  return typeof location !== 'undefined' && /quick\.html$/.test(location.pathname) ? 'quick' : 'main';
}

async function deliver(send: PendingSend, signal: AbortSignal): Promise<{ taken: boolean }> {
  const { target, payload } = send;
  if (target.kind === 'agent') {
    const answer = await api.send(target.agentId, payload.text, payload.images, payload.mentionHints, send.id, signal);
    return { taken: answer?.id === send.id };
  }
  const post = await api.post(target.channelId, payload.text, payload.recipients ?? [], target.threadId, payload.images, payload.mentionHints, send.id, signal);
  return { taken: post?.id === send.id };
}

function storage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
const prefix = `podcode:outbox:${windowKind()}:`;

export const outbox = new Outbox({
  deliver,
  storage: storage(),
  prefix,
  newId: () => crypto.randomUUID(),
  lock: locks ? (name, run) => locks.request(name, run) : undefined,
  // A paired Mac on an older PodCode picks its own ids: show its list as it is.
  untaken: send => void (send.target.kind === 'agent' ? loadEntries(send.target.agentId, true) : loadPosts(send.target.channelId, true)),
});

if (typeof window !== 'undefined') {
  // Another tab of this kind changed a send: show it, and send what that tab left (it may be gone).
  window.addEventListener('storage', event => {
    if (event.key !== null && !event.key.startsWith(prefix)) return;
    outbox.load();
    outbox.resume();
  });
  // What a reload cut off goes on now.
  setTimeout(() => outbox.resume(), 0);
}

// The real rows have arrived: the pending ones give way. After the store has them, so nothing blinks.
onServerEvent(event => {
  // Every (re)connection starts with a snapshot: the server is reachable again.
  if (event.type === 'snapshot') outbox.reconnected();
  else if (event.type === 'entry' && event.entry.kind === 'user') queueMicrotask(() => outbox.settle([event.entry.id]));
  else if (event.type === 'post' && event.post.from === 'user') queueMicrotask(() => outbox.settle([event.post.id]));
  else if (event.type === 'agentRemoved') outbox.dropTarget(queueKey({ kind: 'agent', agentId: event.id }));
  else if (event.type === 'channelRemoved') outbox.dropTarget(queueKey({ kind: 'channel', channelId: event.id }));
});

/** Send to an agent: it shows at once, marked, and goes in the background (ACH-228). */
export function sendToAgent(agentId: string, payload: SendPayload): PendingSend {
  return outbox.enqueue({ kind: 'agent', agentId }, payload);
}

/**
 * `api.send`'s shape, through the outbox: for code that is handed an api (the quick composer's and
 * Home's sendQuick). It resolves at once; the message shows and goes in the background.
 */
export function queuedSend(agentId: string, text: string, _images?: undefined, mentionHints?: MentionHint[]): Promise<void> {
  sendToAgent(agentId, { text, ...(mentionHints?.length ? { mentionHints } : {}) });
  return Promise.resolve();
}

/** Post in a channel, or in one of its threads, the same way. */
export function postToChannel(channelId: string, threadId: string | undefined, payload: SendPayload): PendingSend {
  return outbox.enqueue({ kind: 'channel', channelId, ...(threadId ? { threadId } : {}) }, payload);
}

/** The sends to one target, in line; re-renders when they change. */
export function usePendingSends(target: SendTarget): readonly PendingSend[] {
  const key = queueKey(target);
  return useSyncExternalStore(outbox.subscribe, () => outbox.list(key));
}
