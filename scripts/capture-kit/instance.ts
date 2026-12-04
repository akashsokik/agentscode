import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AgentManager } from '../../server/manager.ts';
import type { Runner, RunnerContext, RunnerHooks } from '../../server/agents/runner.ts';
import type { AgentRole, AgentTask, EngineInfo, EngineKind, Settings, UsageWindow } from '../../shared/types.ts';

// ACH-217: an isolated PodCode for captures, in this process: its own data dir and a free port, the
// real server and web app, and agents seeded in the states a shot needs. It never runs an engine
// (agents get stand-in runners, dreams a stand-in engine), never reads the user's usage or logins,
// and starts no paired machines or remote access. close() ends it and removes its folder.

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
  manager: AgentManager;
  /** A seeded agent's runner hooks, to drive it after the start (entries, activity: a busy state, ACH-220); null for an idle one. */
  hooks(name: string): RunnerHooks | null;
  /** A one-time sign-in link that lands on `to` (default "/"). */
  loginUrl(to?: string): string;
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

/** A runner that starts no process: send() begins a turn, the seed ends it or leaves it running. */
class StandInRunner implements Runner {
  busy = false;
  ctx: RunnerContext;
  constructor(ctx: RunnerContext) { this.ctx = ctx; }
  send(_text: string, task?: AgentTask): void { this.busy = true; this.ctx.hooks.turnStart(task); }
  end(ok: boolean, text: string): void {
    if (!this.busy) return;
    this.busy = false;
    this.ctx.hooks.turnEnd(ok ? { ok, summary: text } : { ok, summary: '', error: text });
    this.ctx.hooks.ready?.();
  }
  async interrupt(): Promise<void> { this.end(false, 'Stopped.'); }
  async setAutonomy(): Promise<void> {}
  async setModel(): Promise<void> {}
  async setEffort(): Promise<void> {}
  close(): void { this.busy = false; }
}

let started: number | null = null;

/**
 * Starts the instance. The server reads its port and data dir when its modules load, so this sets
 * PORT and PODCODE_HOME first and loads them after; run it in a process that has not loaded PodCode's
 * server (the kit's CLI, or a child process), and once per process.
 */
export async function startInstance(seed: Seed, options: { distDir?: string } = {}): Promise<Instance> {
  if (started !== null) throw new Error(`An instance already ran in this process (port ${started}); start each in its own process.`);
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-capture-'));
  const dataDir = path.join(dir, '.podcode');
  fs.mkdirSync(dataDir);
  process.env.PORT = String(port);
  process.env.PODCODE_HOME = dataDir;
  const config = await import('../../server/config.ts');
  if (config.PORT !== port) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`PodCode's server modules were loaded before the kit (port ${config.PORT}): start the instance in a fresh process.`);
  }
  started = port;
  const [{ Store }, { AgentManager }, { Hub }, { createServer }, { UserKey }, { UsageTracker }] = await Promise.all([
    import('../../server/store.ts'), import('../../server/manager.ts'), import('../../server/hub.ts'),
    import('../../server/app.ts'), import('../../server/userAuth.ts'), import('../../server/usage.ts'),
  ]);
  const store = new Store(dataDir);
  store.load();
  const engine: EngineInfo = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const engines: Record<EngineKind, EngineInfo> = { claude: engine, codex: engine, orcacode: engine, antigravity: engine };
  const hub = new Hub();
  const runners = new Map<string, StandInRunner>();
  const manager = new AgentManager(store, hub, engines, {
    createRunner: ctx => { const r = new StandInRunner(ctx); runners.set(ctx.agent().id, r); return r; },
    worktreesRoot: path.join(dir, 'worktrees'),
    dreamEngine: async () => ({ text: JSON.stringify({ memory: [], soul: null, diary: 'Nothing to change.', corrections: [] }), tokens: 0, costUsd: 0 }),
  });
  manager.init();
  manager.updateSettings({ superWake: false, ...seed.settings });
  // Usage from the seed only: the tracker never runs the engines' own readers here.
  const fetchers = Object.fromEntries(Object.entries(seed.usage ?? {}).map(([e, windows]) => [e, async () => windows]));
  const usage = new UsageTracker(() => engines, fetchers);
  const auth = new UserKey();
  const server = createServer(manager, hub, { distDir: options.distDir, usage, auth });
  const close = async () => {
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await manager.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  const byName = new Map<string, string>();
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve()); });
    const projects = new Map<string, string>();
    for (const name of seed.projects?.length ? seed.projects : ['web']) {
      const folder = path.join(dir, name);
      fs.mkdirSync(folder, { recursive: true });
      projects.set(name, manager.addProject({ path: folder }).id);
    }
    const first = [...projects.values()][0];
    for (const spec of seed.agents) {
      const projectId = spec.project ? projects.get(spec.project) : first;
      if (!projectId) throw new Error(`${spec.name}: no project named ${spec.project}.`);
      const agent = await manager.create({ name: spec.name, engine: spec.engine ?? 'claude', projectId, ...(spec.role ? { role: spec.role } : {}) });
      byName.set(spec.name, agent.id);
      const state = spec.state ?? 'idle';
      if (state === 'idle') continue;
      manager.send(agent.id, spec.prompt ?? 'Look into the failing check.');
      const runner = runners.get(agent.id);
      if (!runner) throw new Error(`${spec.name}: its turn did not start.`);
      if (state === 'working') {
        if (spec.activity) runner.ctx.hooks.activity(spec.activity);
        continue;
      }
      if (spec.reply) runner.ctx.hooks.entry({ id: `${agent.id}-reply`, kind: 'agent', text: spec.reply });
      runner.end(state === 'done', spec.reply ?? (state === 'done' ? 'Finished the work.' : 'The turn failed.'));
    }
    for (const message of seed.messages ?? []) {
      const from = byName.get(message.from), to = byName.get(message.to);
      const token = from ? runners.get(from)?.ctx.commsToken : undefined;
      if (!to || !token) throw new Error(`${message.from} to ${message.to}: both must be seeded, and the sender working.`);
      await manager.commsTool(token, 'send_message', { to_agent_id: to, text: message.text, expects_reply: false });
      if (!message.answered) continue;
      for (let tries = 0; !runners.get(to)?.busy && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 20));
      const turn = runners.get(to);
      if (!turn?.busy) throw new Error(`${message.to}: its turn on the message did not start.`);
      turn.end(true, 'Done.');
    }
  } catch (err) {
    await close();
    throw err;
  }
  const origin = `http://127.0.0.1:${port}`;
  return {
    port, origin, dir, manager, close,
    hooks: name => { const id = byName.get(name); return (id && runners.get(id)?.ctx.hooks) || null; },
    loginUrl: (to = '/') => `${origin}/login?code=${auth.newLoginCode()}&to=${encodeURIComponent(to)}`,
  };
}
