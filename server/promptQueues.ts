import fs from 'node:fs';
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

  constructor(file: string, log: (line: string) => void = line => console.error(line)) {
    this.file = file;
    this.log = log;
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
      try { fs.renameSync(this.file, aside); } catch { /* left where it is; overwritten on the next save */ }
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

  freeze(): void {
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
    const data: QueueFile = { version: 1, agents: Object.fromEntries(this.agents) };
    const tmp = `${this.file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // The user's own words: readable by this user only.
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      // `mode` applies only when the file is created: a .tmp left by a crash keeps its own.
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.log(`[queues] could not save ${path.basename(this.file)}: ${(err as Error).message}`);
    }
  }
}
