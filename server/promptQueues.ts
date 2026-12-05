import fs from 'node:fs';
import { coreIsRust, refuseCoreWrite } from './coreMode.ts';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AgentTask, ImageAttachment } from '../shared/types.ts';

/**
 * Each agent's prompts waiting behind its turn, kept on disk so a PodCode restart keeps them
 * (ACH-106). It mirrors the agent's ScopedRunner queue for the user's prompts (peer messages are
 * durable already, in the mailbox): a prompt is `queued` when it is sent to the runner, `running`
 * from its turn's start, and gone once that turn ends or the runner cancels it.
 *
 * On start the manager replays the `queued` ones in order, once, and marks a `running` one as a
 * cut turn instead of running it again, so no prompt ever runs twice. Images are kept as their
 * attachment and stored file path, never their bytes. The file is written whole and renamed into
 * place, so a crash leaves the old or the new version, never half of one.
 *
 * Saving (ACH-232): a change is written about `delayMs` later, off the event loop, one write at a
 * time; changes made meanwhile go in the next one. Synchronous writes on every turn start and end
 * were among the top functions in the stall profile. flush() writes now, synchronously; freeze()
 * (PodCode closing) flushes, so the next start sees what waited and ran at that moment. A crash
 * loses at most the last `delayMs` of changes, as state.json's own debounced save does.
 */

export interface PendingPrompt {
  /** The transcript entry that shows the user's message (it is already in the transcript). */
  entryId: string;
  /** What the engine gets: the text with its mention and skill notes. */
  prompt: string;
  task: AgentTask;
  images: { attachment: ImageAttachment; path: string }[];
  state: 'queued' | 'running';
  at: number;
}

interface QueueFile {
  version: 1;
  agents: Record<string, PendingPrompt[]>;
}

function isPending(value: unknown): value is PendingPrompt {
  const p = value as Partial<PendingPrompt> | null;
  return Boolean(p && typeof p === 'object' && typeof p.entryId === 'string' && typeof p.prompt === 'string'
    && p.task && typeof p.task === 'object' && Array.isArray(p.images) && (p.state === 'queued' || p.state === 'running'));
}

export class PromptQueues {
  readonly file: string;
  private agents = new Map<string, PendingPrompt[]>();
  /** While PodCode shuts down, nothing changes: what was waiting or running then is what the next start sees. */
  private frozen = false;
  private log: (line: string) => void;
  private delayMs: number;
  private timer: NodeJS.Timeout | null = null;
  /** The write under way, if any: one at a time. */
  private writing: Promise<void> | null = null;
  /** A change not yet on disk. */
  private dirty = false;
  /** Bumped by every write; an async write whose number is stale never lands (a flush came after it). */
  private generation = 0;

  constructor(file: string, log: (line: string) => void = line => console.error(line), options: { delayMs?: number } = {}) {
    this.file = file;
    this.log = log;
    this.delayMs = options.delayMs ?? 250;
  }

  /**
   * Read the file left by the last run. A missing file is an empty queue; one that cannot be read
   * is moved aside (`.corrupt-<time>`) and the queues start empty, so a bad file never stops PodCode.
   */
  load(): Map<string, PendingPrompt[]> {
    this.agents.clear();
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return this.snapshot();
    }
    try {
      const data = JSON.parse(text) as Partial<QueueFile>;
      if (!data || typeof data !== 'object' || typeof data.agents !== 'object' || !data.agents) throw new Error('no agents');
      for (const [agentId, list] of Object.entries(data.agents)) {
        if (!Array.isArray(list)) continue;
        const kept = list.filter(isPending);
        if (kept.length) this.agents.set(agentId, kept);
      }
    } catch (err) {
      const aside = `${this.file}.corrupt-${Date.now()}`;
      if (!coreIsRust(path.dirname(this.file))) try { fs.renameSync(this.file, aside); } catch { /* left where it is; overwritten on the next save */ }
      // Never the parser's message: it quotes the file, which holds the user's own prompts.
      const why = err instanceof SyntaxError ? 'not valid JSON' : 'not a queue file';
      this.log(`[queues] ${path.basename(this.file)} could not be read (${why}); moved aside, starting with empty queues.`);
      this.agents.clear();
    }
    return this.snapshot();
  }

  snapshot(): Map<string, PendingPrompt[]> {
    return new Map([...this.agents].map(([id, list]) => [id, list.map(p => ({ ...p }))]));
  }

  /** PodCode is closing: what is in memory now goes to disk now, and nothing changes after. */
  freeze(): void {
    this.flush();
    this.frozen = true;
  }

  add(agentId: string, prompt: PendingPrompt): void {
    if (this.frozen) return;
    this.agents.set(agentId, [...(this.agents.get(agentId) ?? []).filter(p => p.entryId !== prompt.entryId), prompt]);
    this.save();
  }

  /** Its turn started: from now on a restart cuts it rather than running it again. */
  started(agentId: string, entryId: string): void {
    if (this.frozen) return;
    const list = this.agents.get(agentId);
    const prompt = list?.find(p => p.entryId === entryId);
    if (!prompt || prompt.state === 'running') return;
    prompt.state = 'running';
    this.save();
  }

  /** The agent's turn ended: its running prompt is done. */
  ended(agentId: string): void {
    if (this.frozen) return;
    const list = this.agents.get(agentId);
    if (!list?.some(p => p.state === 'running')) return;
    this.set(agentId, list.filter(p => p.state !== 'running'));
  }

  /** The runner dropped it (stopped by the user, or its session closed). */
  cancelled(agentId: string, entryId: string): void {
    if (this.frozen) return;
    const list = this.agents.get(agentId);
    if (!list?.some(p => p.entryId === entryId)) return;
    this.set(agentId, list.filter(p => p.entryId !== entryId));
  }

  /** Whether this prompt is one the next start would replay (so its cancel at shutdown is not news). */
  has(agentId: string, entryId: string | undefined): boolean {
    return Boolean(entryId && this.agents.get(agentId)?.some(p => p.entryId === entryId));
  }

  /** Replace an agent's list, as the start settles it (cut turns dropped, replayed prompts kept). */
  set(agentId: string, list: PendingPrompt[]): void {
    if (list.length) this.agents.set(agentId, list);
    else this.agents.delete(agentId);
    this.save();
  }

  clear(agentId: string): void {
    if (this.frozen || !this.agents.has(agentId)) return;
    this.agents.delete(agentId);
    this.save();
  }

  private save(): void {
    refuseCoreWrite(this.file);
    this.dirty = true;
    // A write under way picks this change up when it ends.
    if (this.timer || this.writing) return;
    this.timer = setTimeout(() => { this.timer = null; void this.writeLater(); }, this.delayMs);
    this.timer.unref?.();
  }

  /** The debounced write, off the event loop; one at a time, and again if anything changed meanwhile. */
  private async writeLater(): Promise<void> {
    if (!this.dirty || this.writing) return;
    this.dirty = false;
    const generation = ++this.generation;
    const body = JSON.stringify({ version: 1, agents: Object.fromEntries(this.agents) } satisfies QueueFile);
    const tmp = `${this.file}.tmp-async`;
    this.writing = (async () => {
      try {
        await fsp.mkdir(path.dirname(this.file), { recursive: true });
        // The user's own words: readable by this user only.
        await fsp.writeFile(tmp, body, { mode: 0o600 });
        await fsp.chmod(tmp, 0o600);
        // A flush since this write began wrote newer content: never put this older one over it.
        // Checked and renamed in one synchronous step, so no flush can come in between.
        if (generation !== this.generation) { fs.rmSync(tmp, { force: true }); return; }
        fs.renameSync(tmp, this.file);
      } catch (err) {
        this.log(`[queues] could not save ${path.basename(this.file)}: ${(err as Error).message}`);
      }
    })();
    await this.writing;
    this.writing = null;
    if (this.dirty && !this.timer && !this.frozen) {
      this.timer = setTimeout(() => { this.timer = null; void this.writeLater(); }, this.delayMs);
      this.timer.unref?.();
    }
  }

  /** Write what is in memory now, synchronously (closing, a test, or a caller that must see it on disk). */
  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.dirty && !this.writing) return;
    refuseCoreWrite(this.file);
    this.dirty = false;
    this.generation++;
    const data: QueueFile = { version: 1, agents: Object.fromEntries(this.agents) };
    const tmp = `${this.file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      // `mode` applies only when the file is created: a .tmp left by a crash keeps its own.
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.log(`[queues] could not save ${path.basename(this.file)}: ${(err as Error).message}`);
    }
  }

  /** Resolves once no write is waiting or under way (tests and contract mode's /__contract/idle). */
  async idle(): Promise<void> {
    while (this.timer || this.writing) {
      if (this.writing) await this.writing;
      else await new Promise(resolve => setTimeout(resolve, this.delayMs + 5));
    }
  }

  /** Whether a write is waiting or under way. */
  get pending(): boolean {
    return Boolean(this.timer || this.writing);
  }
}
