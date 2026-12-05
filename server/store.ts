import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { SuperEvent } from './superAgent.ts';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { cleanAutonomy } from '../shared/autonomy.ts';
import { DEFAULT_SETTINGS, type Agent, type Channel, type ChannelPost, type Conversation, type Entry, type PeerMessage, type Project, type Settings } from '../shared/types.ts';
import { DATA_DIR } from './config.ts';
import { coreIsRust, refuseCoreWrite } from './coreMode.ts';
import { threadRoot, withThreadRoots } from './comms/threads.ts';
import { normalizeProjectIds } from '../shared/agentProjects.ts';

interface PersistedState {
  version: 1;
  /** Each with the old projectId beside projectIds (legacyProjectId), for an older build. */
  agents: (Agent & { projectId?: string | null })[];
  projects: Project[];
  settings: Settings;
  messages: PeerMessage[];
  conversations: Conversation[];
  channels?: Channel[];
  superPending?: SuperEvent[];
}

/** Posts kept in memory per channel; the JSONL file keeps everything. */
const MAX_POSTS = 1000;

/** Older messages are dropped from state.json; transcripts keep their own copy. */
const MAX_MESSAGES = 2000;

/**
 * Entries kept parsed per transcript (ACH-231): the most a frequent read asks for (a window's 500,
 * a handoff's and read_transcript's 400). A read for more (the Dreamer's) reads the whole file.
 */
export const RECENT_ENTRIES = 500;

/**
 * A transcript as read so far (ACH-231): every id met, in order, and the newest RECENT_ENTRIES of them
 * merged as a full read would merge them; an update to an older one stays out of every read, as it
 * would in a full read's last RECENT_ENTRIES. `offset` is how far the file was read, `lastByte` the
 * byte there (a file rewritten in place no longer has it), `partial` an unfinished last line.
 */
interface TranscriptCache {
  ino: number;
  offset: number;
  lastByte: number;
  partial: string;
  decoder: StringDecoder;
  seen: Set<string>;
  recent: Map<string, Entry>;
}

/** A later line with the same id merges into the earlier entry, in the earlier one's place. */
function upsertRecent(recent: Map<string, Entry>, seen: Set<string>, entry: Entry): void {
  const id = entry.id;
  const had = recent.get(id);
  if (had !== undefined || recent.has(id)) { recent.set(id, { ...had, ...entry }); return; }
  if (seen.has(id)) return;
  seen.add(id);
  recent.set(id, { ...entry });
  if (recent.size > RECENT_ENTRIES) recent.delete(recent.keys().next().value as string);
}

/**
 * All durable state lives in ~/.podcode: one JSON file for agents, projects, settings,
 * channels and agent-to-agent mail, plus append-only JSONL files for each agent's
 * transcript and each channel's posts.
 */
export class Store {
  agents = new Map<string, Agent>();
  projects = new Map<string, Project>();
  settings: Settings = { ...DEFAULT_SETTINGS };
  messages: PeerMessage[] = [];
  conversations: Conversation[] = [];
  superPending: SuperEvent[] = [];
  channels = new Map<string, Channel>();
  /** Recent posts per channel, oldest first. */
  posts = new Map<string, ChannelPost[]>();
  readonly dataDir: string;
  private saveTimer: NodeJS.Timeout | null = null;
  /** The async save under way, if any (one at a time), and whether a change waits for the next. */
  private writing: Promise<void> | null = null;
  private dirty = false;
  /** Bumped by each write; an async save that a sync flush overtook is dropped, not renamed over it. */
  private generation = 0;
  private stateFile: string;
  private transcriptsDir: string;
  private channelsDir: string;
  /** Each transcript as read so far (ACH-231), so a read parses only what was appended since. */
  private transcripts = new Map<string, TranscriptCache>();
  /** How much of a transcript one read takes at a time; small in tests. */
  transcriptChunk = 4 * 1024 * 1024;

  constructor(dataDir = DATA_DIR) {
    this.dataDir = dataDir;
    this.stateFile = path.join(dataDir, 'state.json');
    this.transcriptsDir = path.join(dataDir, 'transcripts');
    this.channelsDir = path.join(dataDir, 'channels');
  }

  load(): void {
    // Under "core": "rust" the core files are read, never written (ACH-355): no folders made, no
    // leftover removed, and an unreadable state.json is left as it is. This copy is then all this
    // server knows of the core state, and it goes stale as the Rust core writes (server/coreReads.ts).
    const readOnly = coreIsRust(this.dataDir);
    if (!readOnly) {
      fs.mkdirSync(this.transcriptsDir, { recursive: true });
      fs.mkdirSync(this.channelsDir, { recursive: true });
      // An async save cut off by a quit leaves its temporary file; state.json itself is whole.
      fs.rmSync(`${this.stateFile}.tmp-async`, { force: true });
    }
    if (!fs.existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<PersistedState>;
      for (const p of raw.projects ?? []) this.projects.set(p.id, p);
      // Projects are read first, so a damaged project choice can fall back to a project that exists.
      for (const a of raw.agents ?? []) this.agents.set(a.id, migrateAgentProjects(a, id => this.projects.has(id)));
      this.settings = { ...DEFAULT_SETTINGS, ...raw.settings };
      // Before ACH-153, 0 wake-ups an hour meant none at all; now it means no cap. An older file's 0 keeps
      // its meaning as wake-ups off (the switch for "none"), once.
      if (raw.settings && raw.settings.wakeCapZeroIsUnlimited !== true && raw.settings.superMaxWakesPerHour === 0) this.settings.superWake = false;
      this.settings.wakeCapZeroIsUnlimited = true;
      // The autonomy settings made whole (ALL-D9): Full with every ask-first switch on unless set otherwise.
      Object.assign(this.settings, cleanAutonomy(this.settings), { superPaused: this.settings.superPaused === true });
      this.messages = raw.messages ?? [];
      this.conversations = raw.conversations ?? [];
      this.superPending = Array.isArray(raw.superPending) ? raw.superPending.filter(e => e && typeof e.agentId === 'string' && typeof e.key === 'string' && typeof e.text === 'string' && typeof e.at === 'number').slice(-100) : [];
      for (const c of raw.channels ?? []) {
        this.channels.set(c.id, c);
        this.posts.set(c.id, this.readPosts(c.id));
      }
    } catch (err) {
      if (readOnly) {
        console.error(`[store] could not parse ${this.stateFile}; the Rust core owns it, so it is left as it is`, err);
        return;
      }
      const backup = `${this.stateFile}.corrupt-${Date.now()}`;
      fs.copyFileSync(this.stateFile, backup);
      console.error(`[store] could not parse ${this.stateFile}; moved a copy to ${backup}`, err);
    }
  }

  /**
   * Saves state.json 150 ms after the last change (changes in between go in the same write), off the
   * turn: the write itself is async and one at a time, and a change made while one runs is saved
   * after it (ACH-237). The JSON is compact, which halves the 5 MB file and its stringify. flush()
   * still writes at once and synchronously, for shutdown and the few places that need it on disk now.
   */
  save(): void {
    refuseCoreWrite(this.stateFile);
    this.dirty = true;
    if (this.saveTimer || this.writing) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.writing = this.writeLater().then(ok => {
        this.writing = null;
        // A change made meanwhile is saved next. After a failed write the next change retries it
        // (dirty stays set), rather than a retry every 150 ms against a full disk.
        if (ok && this.dirty) this.save();
      });
    }, 150);
  }

  /** Writes state.json now, synchronously. Overtakes a save under way. */
  flush(): void {
    refuseCoreWrite(this.stateFile);
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const body = this.snapshot();
    const tmp = `${this.stateFile}.tmp`;
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, this.stateFile);
  }

  /** Resolves once no save waits or runs; for tests and contract mode's /__contract/idle. */
  async idle(): Promise<void> {
    while (this.saveTimer || this.writing) await (this.writing ?? new Promise(resolve => setImmediate(resolve)));
  }

  /** Whether a save waits or runs (contract mode names it when /__contract/idle times out). */
  get pending(): boolean {
    return Boolean(this.saveTimer || this.writing);
  }

  private async writeLater(): Promise<boolean> {
    const tmp = `${this.stateFile}.tmp-async`;
    try {
      // Inside the try: a state that cannot be written is logged, never an unhandled rejection.
      const body = this.snapshot();
      const generation = this.generation;
      await fsp.mkdir(this.dataDir, { recursive: true });
      await fsp.writeFile(tmp, body);
      // Sync from here: nothing can run between the check and the rename.
      if (generation !== this.generation) fs.rmSync(tmp, { force: true });
      else fs.renameSync(tmp, this.stateFile);
      return true;
    } catch (err) {
      this.dirty = true;
      console.error(`[store] could not save ${this.stateFile}; will retry on the next change`, err);
      return false;
    }
  }

  /** The state as written to state.json, compact. Clears dirty and starts a new generation. */
  private snapshot(): string {
    this.dirty = false;
    this.generation++;
    if (this.messages.length > MAX_MESSAGES) {
      this.messages = this.messages.slice(-MAX_MESSAGES);
      // A conversation whose mail is all gone goes too; one newer than the oldest kept message may
      // be about to get its first.
      const live = new Set(this.messages.map(m => m.conversationId));
      const oldest = this.messages[0]?.ts ?? 0;
      this.conversations = this.conversations.filter(c => live.has(c.id) || c.createdAt >= oldest);
    }
    const state: PersistedState = {
      version: 1,
      // projectId too, for an older build: the start folder, or null only for an agent on every project.
      agents: [...this.agents.values()].map(a => ({ ...a, projectId: legacyProjectId(a) })),
      projects: [...this.projects.values()],
      settings: this.settings,
      messages: this.messages,
      conversations: this.conversations,
      superPending: this.superPending,
      channels: [...this.channels.values()],
    };
    return JSON.stringify(state);
  }

  private transcriptPath(agentId: string): string {
    return path.join(this.transcriptsDir, `${agentId}.jsonl`);
  }

  /** Entries are upserts: a later line with the same id replaces the earlier one. */
  appendEntry(entry: Entry): void {
    refuseCoreWrite(this.transcriptPath(entry.agentId));
    fs.appendFileSync(this.transcriptPath(entry.agentId), `${JSON.stringify(entry)}\n`);
  }

  /**
   * The newest `limit` entries, oldest first, each merged with its later lines. Up to RECENT_ENTRIES
   * comes from what was read before plus what was appended since (ACH-231): the server parsed a whole
   * transcript (60 MB for a SuperAgent's) on every read, and a window reconnecting read them all.
   */
  readEntries(agentId: string, limit = 500): Entry[] {
    if (limit > RECENT_ENTRIES) return this.readAllEntries(agentId).slice(-limit);
    const cache = this.syncTranscript(agentId);
    if (!cache) return [];
    let recent = cache.recent;
    // An unfinished last line (a crash mid-write) counts if it parses, as in a full read, but stays unfinished.
    if (cache.partial) {
      try {
        const entry = JSON.parse(cache.partial) as Entry;
        recent = new Map(recent);
        upsertRecent(recent, new Set(cache.seen), entry);
      } catch { /* a torn final line; skip it */ }
    }
    return [...recent.values()].slice(-limit);
  }

  /** Reads what was appended to the transcript since the last read, or all of it when it was replaced, cut or rewritten. */
  private syncTranscript(agentId: string): TranscriptCache | null {
    const file = this.transcriptPath(agentId);
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { this.transcripts.delete(agentId); return null; }
    let cache = this.transcripts.get(agentId);
    if (cache && (cache.ino !== stat.ino || stat.size < cache.offset || !sameByte(file, cache.offset - 1, cache.lastByte))) cache = undefined;
    if (!cache) {
      cache = { ino: stat.ino, offset: 0, lastByte: -1, partial: '', decoder: new StringDecoder('utf8'), seen: new Set(), recent: new Map() };
      this.transcripts.set(agentId, cache);
    }
    if (stat.size === cache.offset) return cache;
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(this.transcriptChunk, stat.size - cache.offset)));
      while (cache.offset < stat.size) {
        const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - cache.offset), cache.offset);
        if (read <= 0) break;
        cache.offset += read;
        cache.lastByte = buffer[read - 1];
        const lines = (cache.partial + cache.decoder.write(buffer.subarray(0, read))).split('\n');
        cache.partial = lines.pop() ?? '';
        for (const line of lines) {
          if (!line) continue;
          let entry: Entry;
          try { entry = JSON.parse(line) as Entry; } catch { continue; } // a torn line after a crash; skip it
          upsertRecent(cache.recent, cache.seen, entry);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return cache;
  }

  /** The whole transcript, each entry merged with its later lines (a read for more than RECENT_ENTRIES). */
  private readAllEntries(agentId: string): Entry[] {
    const file = this.transcriptPath(agentId);
    if (!fs.existsSync(file)) return [];
    const byId = new Map<string, Entry>();
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as Entry;
        byId.set(entry.id, { ...byId.get(entry.id), ...entry });
      } catch {
        // a torn final line after a crash; skip it
      }
    }
    return [...byId.values()];
  }

  /**
   * Whether an entry with this id was written near the end of the agent's transcript: a retried send
   * (ACH-228) lands within moments of the first, so its tail is enough, and a restart in between
   * does not lose it. Reads at most `bytes` from the end; the id is a UUID, so a text match is exact.
   * Asynchronous, off the event loop, so a send never stalls the server on a large transcript.
   */
  async entryNearEnd(agentId: string, id: string, bytes = 1024 * 1024): Promise<boolean> {
    let file: fs.promises.FileHandle;
    try { file = await fs.promises.open(this.transcriptPath(agentId), 'r'); } catch { return false; }
    try {
      const { size } = await file.stat();
      const length = Math.min(size, bytes);
      const tail = Buffer.alloc(length);
      await file.read(tail, 0, length, size - length);
      return tail.toString('utf8').includes(`"id":${JSON.stringify(id)}`);
    } finally {
      await file.close();
    }
  }

  deleteTranscript(agentId: string): void {
    refuseCoreWrite(this.transcriptPath(agentId));
    this.transcripts.delete(agentId);
    fs.rmSync(this.transcriptPath(agentId), { force: true });
  }

  private postsPath(channelId: string): string {
    return path.join(this.channelsDir, `${channelId}.jsonl`);
  }

  /** Add or update a post in memory and on disk. Like entries, a later line with the same id wins. */
  savePost(post: ChannelPost): void {
    refuseCoreWrite(this.postsPath(post.channelId));
    const list = this.posts.get(post.channelId) ?? [];
    const index = list.findIndex(p => p.id === post.id);
    if (index === -1) list.push(post);
    else list[index] = post;
    this.posts.set(post.channelId, list.length > MAX_POSTS ? withThreadRoots(list, MAX_POSTS) : list);
    fs.mkdirSync(this.channelsDir, { recursive: true });
    fs.appendFileSync(this.postsPath(post.channelId), `${JSON.stringify(post)}\n`);
  }

  private readPosts(channelId: string): ChannelPost[] {
    const file = this.postsPath(channelId);
    if (!fs.existsSync(file)) return [];
    const byId = new Map<string, ChannelPost>();
    const content = fs.readFileSync(file, 'utf8');
    for (const line of content.split('\n')) {
      if (!line) continue;
      try {
        const post = JSON.parse(line) as ChannelPost;
        byId.set(post.id, post);
      } catch {
        // a torn final line after a crash; skip it
      }
    }
    // Resolve legacy chains before trimming, while every historical parent is available.
    const migrated: ChannelPost[] = [];
    for (const post of byId.values()) {
      if (post.threadId || !post.inReplyTo || post.kind === 'event') continue;
      const root = threadRoot(byId, post.id, channelId);
      if (root) {
        post.threadId = root.id;
        migrated.push(post);
      }
    }
    if (migrated.length) {
      const separator = content.endsWith('\n') ? '' : '\n';
      fs.appendFileSync(file, separator + migrated.map(p => `${JSON.stringify(p)}\n`).join(''));
    }
    return withThreadRoots([...byId.values()], MAX_POSTS);
  }

  deletePosts(channelId: string): void {
    this.posts.delete(channelId);
    fs.rmSync(this.postsPath(channelId), { force: true });
  }
}

/**
 * What an agent with no usable project choice is saved with in the old projectId field: an id no
 * project has, so a build from before projectIds fails closed on it (no folder) instead of reading
 * a missing value as every project.
 */
export const NO_PROJECT_LEGACY = 'no-project';

/**
 * The old single-project field written beside projectIds on save, so a build from before agents
 * could have several projects reads each agent at its narrowest: its start folder, or every project
 * only when it really has every project.
 */
export /** Whether the file still has `byte` at `position` (true before anything was read). */
function sameByte(file: string, position: number, byte: number): boolean {
  if (position < 0) return true;
  const fd = fs.openSync(file, 'r');
  try {
    const one = Buffer.alloc(1);
    return fs.readSync(fd, one, 0, 1, position) === 1 && one[0] === byte;
  } finally {
    fs.closeSync(fd);
  }
}

function legacyProjectId(agent: Pick<Agent, 'projectIds'>): string | null {
  if (agent.projectIds === null) return null;
  return agent.projectIds[0] ?? NO_PROJECT_LEGACY;
}

/**
 * Read an agent's project choice as stored, always at the narrowest safe scope:
 * - projectIds that read (null, or a list of ids) win: the newer field is the authority;
 * - stored before projectIds existed: the old projectId, an id becoming [id] and null staying null
 *   (it really was an agent on every project);
 * - anything unreadable (a damaged projectIds, or no usable field at all): the old projectId when it
 *   names a project that exists, else [] (no projects: the agent keeps only its own folder, and the
 *   app asks you to pick its projects). Never every project.
 * The old key is dropped in memory; save writes it back from projectIds (legacyProjectId).
 */
export function migrateAgentProjects(agent: Agent, projectExists: (id: string) => boolean = () => true): Agent {
  const raw = agent as Agent & { projectId?: unknown };
  const stored: unknown = raw.projectIds;
  const legacy = raw.projectId;
  const readable = stored === null || (Array.isArray(stored) && stored.every(id => typeof id === 'string' && id !== ''));
  if (readable) {
    raw.projectIds = stored === null ? null : [...new Set(stored as string[])];
  } else if (stored === undefined && legacy === null) {
    raw.projectIds = null;
  } else if (stored === undefined && typeof legacy === 'string' && legacy && legacy !== NO_PROJECT_LEGACY) {
    raw.projectIds = [legacy];
  } else {
    const ids = normalizeProjectIds(undefined, legacy);
    raw.projectIds = ids && ids.length === 1 && ids[0] !== NO_PROJECT_LEGACY && projectExists(ids[0]) ? ids : [];
    console.error(`[store] ${raw.name ?? raw.id}'s projects could not be read; it now has ${raw.projectIds.length ? 'its old project only' : 'no projects until you pick some in its settings'}.`);
  }
  delete raw.projectId;
  return raw;
}
