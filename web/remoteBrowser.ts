import { authenticatedSocket } from './browserAuth.ts';
/**
 * A paired Mac's agent browser tab on this Mac (ACH-96 S9.3, ACH-D131, ACH-D140). Its page is not a
 * native view here: that Mac's screencast sends frames over /ws/browser/:id, drawn into the pane,
 * and while none comes it falls back to a screenshot every 2 s (docs/ACH-96-remote-browser.md).
 * Only that Mac's agents' tabs come: its SuperAgent's and its user's own tabs never do (D140).
 *
 * The tab list comes on the feed (`browserTabs`, per machine): a tab an agent opens there opens
 * beside, as this Mac's agents' tabs do, and a tab closed there leaves the layout. Each pane that
 * shows a tab holds its socket open. You watch until you take over; only the Mac you took it over
 * from drives it, and that Mac decides: `tab.paused` here means "you are driving".
 */
import { useSyncExternalStore } from 'react';
import type { BrowserTabState } from '../shared/browser.ts';
import { splitRemoteId } from '../shared/machines.ts';
import type { Controller, HostMessage, RemoteInput } from '../shared/remoteBrowser.ts';
import type { ServerEvent } from '../shared/types.ts';
import { dropBrowserTab, getLayout, openToSide, updateBrowserTab } from './layout.ts';
import { onServerEvent, toast } from './store.ts';

/** How its pixels arrive now: waiting for the first frame, streaming, or a screenshot every 2 s. */
export type RemoteStream = 'connecting' | 'live' | 'screenshots';

export interface RemoteTab {
  /** As that Mac says, with this Mac's ids; `paused` is true only while this Mac drives it. */
  tab: BrowserTabState;
  /** The latest frame or screenshot (an object URL), null before the first. */
  frame: string | null;
  stream: RemoteStream;
  /** Who drives it, as that Mac told this one. */
  controller: Controller;
}

let tabs: Record<string, RemoteTab> = {};
const listeners = new Set<() => void>();
/** Machines whose list came at least once since the page loaded: only later tabs open beside. */
const heard = new Set<string>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function useRemoteTab(id: string): RemoteTab | undefined {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => tabs[id]);
}

function put(id: string, patch: { tab?: BrowserTabState; frame?: string | null; stream?: RemoteStream; controller?: Controller }): void {
  const was = tabs[id];
  const tab = patch.tab ?? was?.tab;
  if (!tab) return;
  const controller = patch.controller !== undefined ? patch.controller : was?.controller ?? null;
  tabs = { ...tabs, [id]: { tab: { ...tab, paused: controller === 'you' }, frame: patch.frame !== undefined ? patch.frame : was?.frame ?? null, stream: patch.stream ?? was?.stream ?? 'connecting', controller } };
  notify();
  if (tab.url && !tab.url.startsWith('about:')) updateBrowserTab(id, { url: tab.url, title: tab.title || undefined });
}

function forget(id: string): void {
  const was = tabs[id];
  if (!was) return;
  if (was.frame) URL.revokeObjectURL(was.frame);
  const next = { ...tabs };
  delete next[id];
  tabs = next;
  notify();
}

/** A machine's tab list: keep each tab's state, open an agent's new tab beside, drop tabs closed there. */
function onTabs(event: Extract<ServerEvent, { type: 'browserTabs' }>): void {
  const machineId = event.machineId;
  if (!machineId) return; // this Mac's own tabs are native views (web/browser.ts)
  const listed = new Set(event.tabs.map(tab => tab.id));
  for (const tab of event.tabs) {
    // A live socket's state is newer than the list's; the list only fills in before it.
    if (sockets.has(tab.id) && tabs[tab.id]) continue;
    put(tab.id, { tab });
  }
  for (const id of Object.keys(tabs)) if (splitRemoteId(id)?.machineId === machineId && !listed.has(id)) forget(id);
  for (const t of getLayout().tabs) {
    if (t.content.kind === 'browser' && splitRemoteId(t.content.id)?.machineId === machineId && !listed.has(t.content.id)) dropBrowserTab(t.id);
  }
  const opened = event.opened ? event.tabs.find(tab => tab.id === event.opened) : undefined;
  if (opened && heard.has(machineId) && !getLayout().tabs.some(t => t.content.kind === 'browser' && t.content.id === opened.id)) {
    openToSide({ kind: 'browser', id: opened.id, url: opened.url, agentId: opened.agentId });
  }
  heard.add(machineId);
}

onServerEvent(event => { if (event.type === 'browserTabs') onTabs(event); });

// ---- The stream: one socket per tab while a pane shows it ----

interface Socket {
  ws: WebSocket | null;
  users: number;
  retry?: ReturnType<typeof setTimeout>;
  size: { w: number; h: number; dpr: number } | null;
  stopped: boolean;
}

const sockets = new Map<string, Socket>();
/** Closes that mean "do not try again": that Mac refused, is gone, or is too old. */
const FINAL = new Set([4403, 4404, 4409, 4429, 4503]);

async function connect(id: string, s: Socket): Promise<void> {
  let ws: WebSocket;
  try { ws = await authenticatedSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/browser/${encodeURIComponent(id)}`); }
  catch { if (!s.stopped) s.retry = setTimeout(() => { void connect(id, s); }, 10_000); return; }
  if (s.stopped) { ws.close(); return; }
  ws.binaryType = 'blob';
  s.ws = ws;
  ws.onopen = () => {
    if (s.size) ws.send(JSON.stringify({ t: 'size', ...s.size }));
  };
  ws.onmessage = message => {
    if (message.data instanceof Blob) {
      const was = tabs[id]?.frame;
      put(id, { frame: URL.createObjectURL(new Blob([message.data], { type: 'image/jpeg' })) });
      // The image already shows the new frame's URL; the last one can go.
      if (was) setTimeout(() => URL.revokeObjectURL(was), 1000);
      return;
    }
    let m: HostMessage;
    try { m = JSON.parse(String(message.data)) as HostMessage; } catch { return; }
    if (m.t === 'state') {
      const machineId = splitRemoteId(id)?.machineId;
      // That Mac's own ids: this Mac keeps its namespaced ones.
      const agentId = m.tab.agentId && machineId ? `${machineId}--${m.tab.agentId}` : null;
      put(id, { tab: { ...m.tab, id, agentId }, controller: m.controller, stream: m.stream });
    } else if (m.t === 'notice') {
      toast(m.text, 'info');
    }
  };
  ws.onclose = event => {
    if (s.ws === ws) s.ws = null;
    if (sockets.get(id) !== s || s.stopped || FINAL.has(event.code)) return;
    s.retry = setTimeout(() => { if (sockets.get(id) === s && !s.stopped) connect(id, s); }, 2000);
  };
}

/** A pane shows this tab: open its stream (shared by panes showing the same tab). Returns the release. */
export function watchRemoteTab(id: string): () => void {
  let s = sockets.get(id);
  if (!s) {
    s = { ws: null, users: 0, size: null, stopped: false };
    sockets.set(id, s);
    connect(id, s);
  }
  s.users++;
  const mine = s;
  return () => {
    mine.users--;
    if (mine.users > 0) return;
    mine.stopped = true;
    clearTimeout(mine.retry);
    sockets.delete(id);
    mine.ws?.close(1000);
  };
}

function send(id: string, message: RemoteInput | { t: 'take-over' } | { t: 'hand-back' } | { t: 'size'; w: number; h: number; dpr: number }): void {
  const ws = sockets.get(id)?.ws;
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

/** Input for the tab; that Mac drops it unless this Mac took the tab over. */
export function sendRemoteInput(id: string, input: RemoteInput): void {
  send(id, input);
}

/** The pane's size in CSS pixels, for the frame size there. */
export function sizeRemoteTab(id: string, w: number, h: number): void {
  const s = sockets.get(id);
  if (!s) return;
  const size = { w: Math.round(w), h: Math.round(h), dpr: window.devicePixelRatio || 1 };
  if (s.size && s.size.w === size.w && s.size.h === size.h && s.size.dpr === size.dpr) return;
  s.size = size;
  send(id, { t: 'size', ...size });
}

/** Take over or hand back: that Mac pauses its agent, exactly as on this Mac; the pane follows what it says. */
export function setRemoteDriving(id: string, paused: boolean): void {
  send(id, { t: paused ? 'take-over' : 'hand-back' });
}
