import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import path from 'node:path';
import type { AgentRole, Entry, EngineKind, Settings, Snapshot, UsageWindow } from '../../shared/types.ts';
import type { StubTurn } from '../../tests/contract/engine/hub.ts';
import { startRustTooling } from './rust.ts';

/** Provider events go through the Rust engine host. flush() waits for queued events. */
export interface CaptureHooks {
  entry(entry: Omit<Entry, 'agentId' | 'ts'> & { ts?: number }): void;
  activity(text: string): void;
  turnEnd(result: { ok: boolean; summary: string; error?: string }): void;
}

/** One seeded agent; `state` is where it is left: never prompted, mid-turn, finished, or failed. */
export interface SeedAgent {
  name: string;
  engine?: EngineKind;
  role?: AgentRole;
  /** A project name from Seed.projects; default the first. */
  project?: string;
  state?: 'idle' | 'working' | 'done' | 'error';
  /** The prompt its turn answers (working, done, error). */
  prompt?: string;
  /** Its activity line while working ("Reading manager.ts"). */
  activity?: string;
  /** Its reply (done) or the error (error). */
  reply?: string;
}

/**
 * One seeded teammate message (ACH-234): from an agent with a turn running (working) to another
 * seeded agent, whose turn on it then runs, so its Comms conversation is at work. `answered` ends
 * that turn, so the conversation is idle.
 */
export interface SeedMessage {
  from: string;
  to: string;
  text: string;
  answered?: boolean;
}

export interface Seed {
  /** Project folder names, made empty in the instance's folder; default ["web"]. */
  projects?: string[];
  agents: SeedAgent[];
  messages?: SeedMessage[];
  settings?: Partial<Settings>;
  /** The usage footer's windows per engine; engines left out show no usage. */
  usage?: Partial<Record<EngineKind, UsageWindow[]>>;
}

export interface Instance {
  port: number;
  origin: string;
  /** The instance's folder (its data dir and project folders), removed by close(). */
  dir: string;
  manager: { snapshot(): Snapshot };
  /** A seeded agent's runner hooks, to drive it after the start (entries, activity: a busy state, ACH-220); null for an idle one. */
  hooks(name: string): CaptureHooks | null;
  /** A one-time sign-in link that lands on `to` (default "/"). */
  loginUrl(to?: string): string;
  flush(): Promise<void>;
  close(): Promise<void>;
}

/** A free loopback port, from the kernel. */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}


/** Real Rust backend with disposable homes and local provider stand-ins; no real login or model. */
export async function startInstance(seed: Seed, options: { distDir?: string } = {}): Promise<Instance> {
  const root = path.resolve(import.meta.dirname, '../..');
  const t = await startRustTooling({ assets: {
    dist: options.distDir ?? path.join(root, 'dist'), public: path.join(root, 'public'), demos: path.join(root, 'docs/demos'),
  } });
  const byName = new Map<string, string>();
  const turns = new Map<string, StubTurn>();
  let pending = Promise.resolve();
  let failure: unknown;
  let snapshot: Snapshot;
  const queue = (action: () => Promise<unknown>) => {
    pending = pending.then(async () => { await action(); }).catch(error => { failure ??= error; });
  };
  const flush = async () => {
    await pending;
    if (failure) throw failure;
    snapshot = await t.api.state();
  };
  const hook = (turn: StubTurn): CaptureHooks => ({
    entry: entry => queue(async () => {
      if (entry.kind === 'agent') await turn.say(entry.text);
      else if (entry.kind === 'tool' && entry.tool) {
        await turn.tool(entry.tool.name, {
          file_path: entry.tool.summary, command: entry.tool.detail ?? entry.tool.summary,
        }, { output: entry.tool.output, ok: entry.tool.status !== 'error' });
      }
    }),
    activity: text => queue(() => turn.think(text)),
    turnEnd: result => queue(() => result.ok ? turn.complete(result.summary) : turn.fail(result.error ?? result.summary)),
  });
  try {
    await t.api.settings({ superWake: false, ...seed.settings });
    if (seed.usage) {
      const { codex, claude, antigravity: agy, orcacode } = seed.usage;
      if (orcacode?.length) throw new Error('OrcaCode usage has no provider reader; use an archival fixture for that historical footer.');
      if (codex) t.engines.usage({ codex: { result: { rateLimits: Object.fromEntries(codex.map((w, i) => [
        i ? 'secondary' : 'primary', {
          usedPercent: w.usedPercent, windowDurationMins: w.minutes, resetsAt: w.resetsAt ? w.resetsAt / 1000 : undefined,
        },
      ])) } } });
      if (claude) t.engines.usage({
        keychain: { 'Claude Code-credentials': JSON.stringify({ claudeAiOauth: { accessToken: 'capture-fixture', expiresAt: Date.now() + 3600000 } }) },
        claude: { body: Object.fromEntries(claude.map(w => [
          w.model ? `seven_day_${w.model.toLowerCase()}` : w.minutes === 300 ? 'five_hour' : 'seven_day',
          { utilization: w.usedPercent, resets_at: w.resetsAt ? new Date(w.resetsAt).toISOString() : undefined },
        ])) },
      });
      if (agy) t.engines.usage({ agy: { stdout: { status: 'SUCCESS', command: { data: { groups: agy.map(w => ({
        name: w.model ?? 'All models', buckets: [{
          window: w.minutes === 10080 ? 'weekly' : 'five_hour', remaining_fraction: 1 - w.usedPercent / 100,
          reset_time: w.resetsAt ? new Date(w.resetsAt).toISOString() : undefined,
        }],
      })) } } } } });
      for (const engine of Object.keys(seed.usage)) {
        const result = await t.http('POST', `/api/usage/${engine}/refresh`);
        if (result.status !== 200 || result.json?.error) throw new Error(`Capture usage ${engine}: ${result.text}`);
      }
    }
    const projects = new Map<string, string>();
    for (const name of seed.projects?.length ? seed.projects : ['web']) {
      projects.set(name, (await t.api.addProject({ path: t.dir(name), name })).id);
    }
    const completed = new Set<string>();
    for (const spec of seed.agents) {
      const projectId = spec.project ? projects.get(spec.project) : [...projects.values()][0];
      if (!projectId) throw new Error(`${spec.name}: no project named ${spec.project}.`);
      const agent = await t.api.createAgent({
        name: spec.name, engine: spec.engine ?? 'claude', projectId, role: spec.role ?? 'dev', worktree: false,
      });
      byName.set(spec.name, agent.id);
      if (!spec.state || spec.state === 'idle') continue;
      const prompt = spec.prompt ?? 'Look into the failing check.';
      await t.api.send(agent.id, prompt);
      const turn = await t.engines.nextTurn({ text: prompt });
      turns.set(spec.name, turn);
      if (spec.state === 'working') {
        if (spec.activity) await turn.think(spec.activity);
      } else {
        if (spec.state === 'done') await turn.complete(spec.reply ?? 'Finished the work.');
        else await turn.fail(spec.reply ?? 'The turn failed.');
        completed.add(agent.id);
      }
    }
    for (const message of seed.messages ?? []) {
      const sender = turns.get(message.from), to = byName.get(message.to);
      if (!sender?.token || !to) throw new Error(`${message.from} to ${message.to}: both must be seeded and sender working.`);
      const result = await t.api.comms(sender.token, 'send_message', { to_agent_id: to, text: message.text, expects_reply: false });
      if (result.status !== 200) throw new Error(result.text);
      const turn = await t.engines.nextTurn({ text: message.text });
      turns.set(message.to, turn);
      completed.delete(to);
      if (message.answered) { await turn.complete('Done.'); completed.add(to); }
    }
    // Provider acknowledgements precede the backend's ready event. Return the requested final states.
    const deadline = Date.now() + 30_000;
    for (;;) {
      await flush();
      if ([...completed].every(id => snapshot.agents.some(a => a.id === id && a.status !== 'working' && a.status !== 'waiting'))) break;
      if (Date.now() > deadline) throw new Error('Capture agents did not finish their seeded turns.');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await t.loginCode();
    return {
      port: Number(new URL(t.base).port), origin: t.base, dir: t.run,
      manager: { snapshot: () => snapshot }, flush,
      hooks: name => turns.has(name) ? hook(turns.get(name)!) : null,
      loginUrl: (to = '/') => {
        const code = [...fs.readFileSync(path.join(t.run, 'server.log'), 'utf8').matchAll(/\/login\?code=([A-Za-z0-9_-]+)/g)].at(-1)?.[1];
        if (!code) throw new Error('The Rust target has not issued a sign-in code.');
        return `${t.base}/login?code=${code}&to=${encodeURIComponent(to)}`;
      },
      close: async () => {
        try { await pending; if (failure) throw failure; } finally { await t.stop(); }
      },
    };
  } catch (error) {
    await t.stop();
    throw error;
  }
}
