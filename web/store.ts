import { authenticatedSocket } from './browserAuth.ts';
import { useSyncExternalStore } from 'react';
import { refsHeard } from './notes/refsState.ts';
import { memoryHere } from './remote/machines.ts';
import type { Agent, AgentDreams, Approval, Channel, ChannelPost, Conversation, DreamStatsReport, EngineKind, EngineUsage, Entry, MemoryEntry, PeerMessage, Project, ServerEvent, Snapshot, TerminalInfo } from '../shared/types.ts';
import { api } from './api.ts';
import { newerSuperVersion, receiveSuperPatch } from '../shared/superPatch.ts';
import { mergeResumed, reconnectPlan, resumeAnchor, ShownTranscripts } from './transcriptResume.ts';

export interface Toast {
  id: number;
  tone: 'error' | 'info';
  text: string;
}

export interface AppState {
  connection: 'connecting' | 'open' | 'closed';
  snapshot: Snapshot | null;
  /** Transcripts for agents whose pane has been opened, kept live by entry events. */
  entries: Record<string, Entry[]>;
  /** Posts for channels whose pane has been opened, kept live by post events. */
  posts: Record<string, ChannelPost[]>;
  /** Open terminals in every project, kept live by terminals events. */
  terminals: TerminalInfo[];
  /** What each agent remembered, oldest first, for agents whose memory has been shown; kept live by memory events. */
  memory: Record<string, MemoryEntry[]>;
  /** Each shown agent's dreams (newest first), its numbers and any soul change waiting for the user; kept live by dream events. */
  dreams: Record<string, AgentDreams>;
  /** Dreaming numbers for every agent and for the agents with dreaming on and off, once asked for. */
  dreamStats: DreamStatsReport | null;
  toasts: Toast[];
  /**
   * Subscription usage as last read, per engine on this Mac ("claude") or on a paired Mac
   * ("<machine id>:claude"): the footer polls it (UsageFooter), the composer reads it (ACH-183).
   */
  usage: Record<string, UsageReading>;
  /** The build of the page the server now serves (the 'build' event); undefined until it says (web/staleBuild.ts). */
  serverBuild?: string | null;
}

let state: AppState = { connection: 'connecting', snapshot: null, entries: {}, posts: {}, terminals: [], memory: {}, dreams: {}, dreamStats: null, toasts: [], usage: {} };
const listeners = new Set<() => void>();

function setState(update: (current: AppState) => AppState): void {
  state = update(state);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Read a slice of app state. Selectors must return stable references (state slices, not new objects). */
export function useApp<T>(selector: (s: AppState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}

export function getState(): AppState {
  return state;
}

// ---- usage (ACH-183) --------------------------------------------------------

/** One engine's usage as last read, and whether a read is under way. */
export interface UsageReading {
  usage?: EngineUsage;
  fetching: boolean;
}

/** Where a reading is kept: by engine on this Mac, by machine and engine for a paired Mac's. */
export function usageKey(machineId: string | undefined, engine: EngineKind): string {
  return machineId ? `${machineId}:${engine}` : engine;
}

export function setUsageReading(key: string, update: (current: UsageReading | undefined) => UsageReading): void {
  setState(s => ({ ...s, usage: { ...s.usage, [key]: update(s.usage[key]) } }));
}

// ---- toasts ---------------------------------------------------------------

let toastId = 0;
export function toast(text: string, tone: Toast['tone'] = 'error'): void {
  const id = ++toastId;
  setState(s => ({ ...s, toasts: [...s.toasts, { id, tone, text }].slice(-4) }));
  setTimeout(() => dismissToast(id), tone === 'error' ? 7000 : 3500);
}

export function dismissToast(id: number): void {
  setState(s => ({ ...s, toasts: s.toasts.filter(t => t.id !== id) }));
}

/** Run an API call and surface its error as a toast. Resolves undefined on failure. */
export async function attempt<T>(action: () => Promise<T>): Promise<T | undefined> {
  try {
    return await action();
  } catch (error) {
    toast((error as Error).message || 'Something went wrong.');
    return undefined;
  }
}

// ---- terminals ------------------------------------------------------------

/** Change the terminal list ahead of the server's own update, so a new or closed tab shows at once. */
export function updateTerminals(update: (list: TerminalInfo[]) => TerminalInfo[]): void {
  setState(s => ({ ...s, terminals: update(s.terminals) }));
}

// ---- transcripts ----------------------------------------------------------

/** Live entry events that arrive while an agent's history is being fetched, applied once it lands. */
const buffers = new Map<string, Entry[]>();

export async function loadEntries(agentId: string, force = false): Promise<void> {
  if ((!force && state.entries[agentId]) || buffers.has(agentId)) return;
  buffers.set(agentId, []);
  try {
    // Server order is first-seen order; replaying the buffered events in arrival order ends on
    // the newest version of each entry, because the server writes before it broadcasts.
    let list = await api.entries(agentId);
    for (const entry of buffers.get(agentId) ?? []) list = upsertEntry(list, entry);
    setState(s => ({ ...s, entries: { ...s.entries, [agentId]: list } }));
  } catch (error) {
    toast((error as Error).message);
  } finally {
    buffers.delete(agentId);
  }
}

/** Transcripts on screen now (ACH-238): a reconnect resumes these and forgets the rest. */
const shown = new ShownTranscripts();

/** A view (an agent pane, the quick composer's reply) shows this transcript until the returned function is called. */
export function showTranscript(agentId: string): () => void {
  return shown.show(agentId);
}

/**
 * After a reconnect, only what changed (ACH-238): the server sends the transcript from an entry this
 * window has (RESUME_OVERLAP back) as it is now, and the entries before it stay. A gone anchor is a load.
 */
async function resumeEntries(agentId: string): Promise<void> {
  const anchor = resumeAnchor(state.entries[agentId] ?? []);
  if (!anchor) return loadEntries(agentId, true);
  if (buffers.has(agentId)) return;
  buffers.set(agentId, []);
  try {
    const answer = await api.entriesFrom(agentId, anchor);
    let list = mergeResumed(state.entries[agentId] ?? [], anchor, answer);
    for (const entry of buffers.get(agentId) ?? []) list = upsertEntry(list, entry);
    setState(s => ({ ...s, entries: { ...s.entries, [agentId]: list } }));
  } catch (error) {
    toast((error as Error).message);
  } finally {
    buffers.delete(agentId);
  }
}

// ---- memory ---------------------------------------------------------------

/** Agents whose memory is being fetched; a memory event meanwhile is newer than the fetch. */
const memoryLoads = new Map<string, { overtaken: boolean }>();

/** A paired Mac's SuperAgent keeps its memory, dreams and soul there (memoryHere): never asked for. */
const keptElsewhere = (agentId: string) => {
  const agent = state.snapshot?.agents.find(a => a.id === agentId);
  return agent !== undefined && !memoryHere(agent);
};

export async function loadMemory(agentId: string, force = false): Promise<void> {
  if (keptElsewhere(agentId)) return;
  if ((!force && state.memory[agentId]) || memoryLoads.has(agentId)) return;
  const load = { overtaken: false };
  memoryLoads.set(agentId, load);
  try {
    const list = await api.memory(agentId);
    if (!load.overtaken) setState(s => ({ ...s, memory: { ...s.memory, [agentId]: list } }));
  } catch (error) {
    toast((error as Error).message);
  } finally {
    memoryLoads.delete(agentId);
  }
}

// ---- dreams ---------------------------------------------------------------

/** Fetches in flight; one asked for again meanwhile runs once more when it lands, so the numbers end current. */
const dreamLoads = new Map<string, { again: boolean }>();

export async function loadDreams(agentId: string, force = false): Promise<void> {
  if (keptElsewhere(agentId)) return;
  const running = dreamLoads.get(agentId);
  if (running) { if (force) running.again = true; return; }
  if (!force && state.dreams[agentId]) return;
  const load = { again: false };
  dreamLoads.set(agentId, load);
  try {
    const { dreams, stats, proposal } = await api.dreams(agentId);
    setState(s => ({ ...s, dreams: { ...s.dreams, [agentId]: { dreams, stats, proposal } } }));
  } catch (error) {
    toast((error as Error).message);
  } finally {
    dreamLoads.delete(agentId);
  }
  if (load.again) void loadDreams(agentId, true);
}

let teamLoad: { again: boolean } | null = null;

export async function loadDreamStats(force = false): Promise<void> {
  if (teamLoad) { if (force) teamLoad.again = true; return; }
  if (!force && state.dreamStats) return;
  const load = { again: false };
  teamLoad = load;
  try {
    const stats = await api.dreamStats();
    setState(s => ({ ...s, dreamStats: stats }));
  } catch (error) {
    toast((error as Error).message);
  } finally {
    teamLoad = null;
  }
  if (load.again) void loadDreamStats(true);
}

// ---- channel posts --------------------------------------------------------

/** Post events that arrive while a channel's history is being fetched, applied once it lands. */
const postBuffers = new Map<string, ChannelPost[]>();

export async function loadPosts(channelId: string, force = false): Promise<void> {
  if ((!force && state.posts[channelId]) || postBuffers.has(channelId)) return;
  postBuffers.set(channelId, []);
  try {
    let list = await api.channelPosts(channelId);
    for (const post of postBuffers.get(channelId) ?? []) list = upsertById(list, post);
    setState(s => ({ ...s, posts: { ...s.posts, [channelId]: list } }));
  } catch (error) {
    toast((error as Error).message);
  } finally {
    postBuffers.delete(channelId);
  }
}

function upsertEntry(list: Entry[], entry: Entry): Entry[] {
  const index = list.findIndex(e => e.id === entry.id);
  if (index === -1) return [...list, entry];
  const next = list.slice();
  next[index] = { ...next[index], ...entry, ts: next[index].ts };
  return next;
}

// ---- snapshot reducer -----------------------------------------------------

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const index = list.findIndex(x => x.id === item.id);
  if (index === -1) return [...list, item];
  const next = list.slice();
  next[index] = item;
  return next;
}

function apply(snapshot: Snapshot, event: ServerEvent): Snapshot {
  switch (event.type) {
    case 'agent':
      return { ...snapshot, agents: upsertById<Agent>(snapshot.agents, event.agent) };
    case 'agentRemoved':
      return {
        ...snapshot,
        agents: snapshot.agents.filter(a => a.id !== event.id),
        approvals: snapshot.approvals.filter(a => a.agentId !== event.id),
      };
    case 'project':
      return { ...snapshot, projects: upsertById<Project>(snapshot.projects, event.project) };
    case 'projectRemoved':
      return { ...snapshot, projects: snapshot.projects.filter(p => p.id !== event.id) };
    case 'message':
      return { ...snapshot, messages: upsertById<PeerMessage>(snapshot.messages, event.message).slice(-800) };
    case 'conversation':
      return { ...snapshot, conversations: upsertById<Conversation>(snapshot.conversations, event.conversation) };
    case 'channel':
      return { ...snapshot, channels: upsertById<Channel>(snapshot.channels, event.channel) };
    case 'channelRemoved':
      return { ...snapshot, channels: snapshot.channels.filter(c => c.id !== event.id) };
    case 'approval':
      return { ...snapshot, approvals: upsertById<Approval>(snapshot.approvals, event.approval) };
    case 'approvalResolved':
      return { ...snapshot, approvals: snapshot.approvals.filter(a => a.id !== event.id) };
    case 'settings':
      return { ...snapshot, settings: event.settings };
    case 'models':
      return { ...snapshot, models: event.models };
    // Paired machines changed (ACH-88): added, renamed, removed, or a state change.
    case 'machines':
      return { ...snapshot, machines: event.machines };
    case 'profile':
      return { ...snapshot, profile: event.profile };
    case 'super':
      return { ...snapshot, super: event.super };
    default:
      return snapshot;
  }
}

let superFetch: Promise<void> | null = null;
let superWanted: string | undefined;

/**
 * A superPatch this window could not build on (it missed one): the whole view again (ACH-257), and once
 * more if a newer patch came while it was on its way. Never over a newer view that arrived meanwhile.
 */
function refetchSuper(wanted: string): void {
  superWanted = wanted;
  if (superFetch) return;
  superFetch = (async () => {
    try {
      for (let tries = 0; tries < 3; tries++) {
        const view = await api.superView();
        setState(s => (s.snapshot && !newerSuperVersion(s.snapshot.super.version, view.version) ? { ...s, snapshot: { ...s.snapshot, super: view } } : s));
        if (!newerSuperVersion(superWanted, view.version)) break;
      }
    } catch {
      // The next patch that does not fit, or a reconnect's snapshot, tries again.
    } finally {
      superFetch = null;
    }
  })();
}

const eventHooks = new Set<(event: ServerEvent) => void>();

/** Modules that keep their own state from the feed (web/remoteBrowser.ts: paired Macs' browser tabs, ACH-96). */
export function onServerEvent(hook: (event: ServerEvent) => void): () => void {
  eventHooks.add(hook);
  return () => { eventHooks.delete(hook); };
}

function handle(event: ServerEvent): void {
  refsHeard(event);
  for (const hook of eventHooks) hook(event);
  if (event.type === 'build') {
    setState(s => ({ ...s, serverBuild: event.id }));
    return;
  }
  if (event.type === 'snapshot') {
    const known = Object.keys(state.entries);
    const channels = Object.keys(state.posts);
    const remembered = Object.keys(state.memory);
    const dreamed = Object.keys(state.dreams);
    setState(s => ({ ...s, snapshot: event.data }));
    // Anything may have happened while disconnected. Transcripts on screen resume from an entry they
    // have; the others are forgotten and load again when opened (ACH-238: reloading every transcript
    // ever opened sent 12.9 MB in 5 s). Channels are reloaded as before.
    const plan = reconnectPlan(known, event.data.agents, id => shown.has(id));
    if (plan.drop.length) {
      setState(s => {
        const entries = { ...s.entries };
        for (const id of plan.drop) delete entries[id];
        return { ...s, entries };
      });
    }
    for (const id of plan.resume) void resumeEntries(id);
    for (const id of channels) {
      if (event.data.channels.some(c => c.id === id)) void loadPosts(id, true);
    }
    for (const id of remembered) {
      if (event.data.agents.some(a => a.id === id)) void loadMemory(id, true);
    }
    for (const id of dreamed) {
      if (event.data.agents.some(a => a.id === id)) void loadDreams(id, true);
    }
    if (state.dreamStats) void loadDreamStats(true);
    return;
  }
  if (event.type === 'superPatch') {
    // What changed in the SuperAgent's view (ACH-257): applied to the version it was made from.
    const current = state.snapshot?.super;
    if (!current) return;
    const next = receiveSuperPatch(current, event);
    if (next === 'refetch') refetchSuper(event.to);
    else if (next !== 'stale') setState(s => (s.snapshot ? { ...s, snapshot: { ...s.snapshot, super: next } } : s));
    return;
  }
  if (event.type === 'post') {
    const { post } = event;
    postBuffers.get(post.channelId)?.push(post);
    if (!state.posts[post.channelId]) return;
    setState(s => ({ ...s, posts: { ...s.posts, [post.channelId]: upsertById(s.posts[post.channelId] ?? [], post) } }));
    return;
  }
  if (event.type === 'channelRemoved') {
    setState(s => {
      const posts = { ...s.posts };
      delete posts[event.id];
      return { ...s, posts };
    });
  }
  if (event.type === 'entry') {
    const { entry } = event;
    buffers.get(entry.agentId)?.push(entry);
    if (!state.entries[entry.agentId]) return;
    setState(s => ({ ...s, entries: { ...s.entries, [entry.agentId]: upsertEntry(s.entries[entry.agentId] ?? [], entry) } }));
    return;
  }
  if (event.type === 'dream') {
    const { agentId, dream } = event;
    // The record shows at once; the numbers it moved come with a fresh fetch.
    setState(s => {
      const current = s.dreams[agentId];
      if (!current) return s;
      const rest = current.dreams.filter(d => d.id !== dream.id);
      const dreams = [dream, ...rest].sort((a, b) => b.at - a.at);
      return { ...s, dreams: { ...s.dreams, [agentId]: { ...current, dreams } } };
    });
    if (state.dreams[agentId]) void loadDreams(agentId, true);
    if (state.dreamStats) void loadDreamStats(true);
    return;
  }
  if (event.type === 'soulProposal') {
    const { agentId, proposal } = event;
    setState(s => {
      const current = s.dreams[agentId];
      return current ? { ...s, dreams: { ...s.dreams, [agentId]: { ...current, proposal } } } : s;
    });
    return;
  }
  if (event.type === 'memory') {
    // Every event carries the whole list, so it simply replaces what is here.
    const loading = memoryLoads.get(event.agentId);
    if (loading) loading.overtaken = true;
    setState(s => ({ ...s, memory: { ...s.memory, [event.agentId]: event.entries } }));
    return;
  }
  if (event.type === 'terminals') {
    setState(s => ({ ...s, terminals: event.terminals }));
    return;
  }
  if (event.type === 'agentRemoved') {
    setState(s => {
      const entries = { ...s.entries };
      delete entries[event.id];
      const memory = { ...s.memory };
      delete memory[event.id];
      const dreams = { ...s.dreams };
      delete dreams[event.id];
      return { ...s, entries, memory, dreams };
    });
  }
  if (!state.snapshot) return;
  setState(s => ({ ...s, snapshot: s.snapshot && apply(s.snapshot, event) }));
}

// ---- connection -----------------------------------------------------------

let socket: WebSocket | null = null;
let retry = 0;
let connecting = false;

export async function connect(): Promise<void> {
  if (socket || connecting) return;
  connecting = true;
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  let ws: WebSocket;
  try { ws = await authenticatedSocket(url); }
  catch { setState(s => ({ ...s, connection: 'closed' })); setTimeout(connect, 10_000); return; }
  finally { connecting = false; }
  socket = ws;
  setState(s => ({ ...s, connection: s.snapshot ? s.connection : 'connecting' }));
  ws.onopen = () => {
    retry = 0;
    setState(s => ({ ...s, connection: 'open' }));
  };
  ws.onmessage = (message) => {
    try {
      handle(JSON.parse(String(message.data)) as ServerEvent);
    } catch (error) {
      console.error('[ws] bad event', error);
    }
  };
  ws.onclose = () => {
    socket = null;
    setState(s => ({ ...s, connection: 'closed' }));
    const delay = Math.min(10_000, 500 * 2 ** retry++);
    setTimeout(connect, delay);
  };
}
