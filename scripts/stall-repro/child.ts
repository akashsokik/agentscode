// ACH-232: one isolated PodCode for the stall experiment, in its own process. Pattern from the capture
// kit (scripts/capture-kit/instance.ts, ACH-217): its own data dir and free port, the real server, and
// stand-in runners, so no engine ever runs. Unlike the kit's, these runners finish each turn after a
// short delay with a reply entry, as a real agent would, so a burst of mail keeps flowing.
//
// It seeds synthetic transcripts and messages (made-up text only, never copies of real data), then
// prints one READY line with the port, each agent's comms token and a sign-in link. The parent fires
// the bursts over HTTP. Meanwhile this process records the event-loop delay every 100 ms
// (monitorEventLoopDelay) and a CPU profile (node:inspector, no debug port). On "STOP" (stdin) it
// writes both into the out dir, closes the server and removes its folder.
//
//   node scripts/stall-repro/child.ts '{"profile":"big","out":"/tmp/x"}'
import fs from 'node:fs';
import inspector from 'node:inspector/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Runner, RunnerContext } from '../../server/agents/runner.ts';
import type { AgentTask, EngineInfo, EngineKind } from '../../shared/types.ts';

export type Profile = 'big' | 'small' | 'tiny';
interface Config { profile: Profile; out: string; turnMs?: number; agents?: number }

const MB = 1024 * 1024;
/** Transcript sizes like 2026-12-04's: one 60 MB, one 24 MB, two 17 MB, the rest 1-5 MB. */
export function transcriptSizes(profile: Profile, count: number): number[] {
  if (profile !== 'big') return Array.from({ length: count }, () => 0.1 * MB);
  const sizes = [60, 24, 17, 17].map(n => n * MB);
  for (let i = sizes.length; i < count; i++) sizes.push((1 + ((i * 7) % 5)) * MB);
  return sizes.slice(0, count);
}

const WORDS = 'review merge branch report check suite typecheck worktree passed restart verify claim lease issue main build bundle react token turn agent message reply delegate result evidence summary'.split(' ');
/** Made-up prose of about `bytes` characters. */
export function filler(bytes: number, seed: number): string {
  const out: string[] = [];
  let n = 0;
  let i = seed;
  while (n < bytes) {
    const w = WORDS[(i = (i * 1103515245 + 12345) >>> 0) % WORDS.length]!;
    out.push(w);
    n += w.length + 1;
  }
  return out.join(' ');
}

/** Appends synthetic entries until the file reaches `bytes`. Lines vary from about 500 B to 12 KB, like real ones. */
export function writeTranscript(file: string, agentId: string, bytes: number): void {
  const fd = fs.openSync(file, 'a');
  let size = fs.fstatSync(fd).size;
  const kinds = ['agent', 'tool', 'peer', 'system', 'turn'] as const;
  let i = 0;
  const t0 = Date.now() - 86_400_000;
  try {
    while (size < bytes) {
      const len = [500, 1500, 3000, 6000, 12000][i % 5]!;
      const line = JSON.stringify({ id: `syn-${i}-${randomUUID()}`, kind: kinds[i % kinds.length], text: filler(len, i), agentId, ts: t0 + i * 1000 }) + '\n';
      fs.writeSync(fd, line);
      size += Buffer.byteLength(line);
      i++;
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

const HOLD = '[stall-repro: hold this turn]';
const held = new Set<AutoRunner>();

/** Starts no process: a turn ends after `turnMs` with a short reply entry, as a quick real turn would. */
class AutoRunner implements Runner {
  busy = false;
  private timer: NodeJS.Timeout | null = null;
  private ctx: RunnerContext;
  private turnMs: number;
  constructor(ctx: RunnerContext, turnMs: number) { this.ctx = ctx; this.turnMs = turnMs; }
  send(text: string, task?: AgentTask): void {
    this.busy = true;
    this.ctx.hooks.turnStart(task);
    // A held turn (BEGIN) stays open until END, so the agent can send mail during it, as a working agent does.
    if (text.includes(HOLD)) { held.add(this); return; }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.ctx.hooks.entry({ id: randomUUID(), kind: 'agent', text: filler(1500, Date.now() & 0xffff) });
      this.end(true, 'Done with the synthetic turn.');
    }, this.turnMs);
  }
  end(ok: boolean, text: string): void {
    held.delete(this);
    if (!this.busy) return;
    this.busy = false;
    this.ctx.hooks.turnEnd(ok ? { ok, summary: text } : { ok, summary: '', error: text });
    this.ctx.hooks.ready?.();
  }
  async interrupt(): Promise<void> { if (this.timer) clearTimeout(this.timer); this.timer = null; this.end(false, 'Stopped.'); }
  async setAutonomy(): Promise<void> {}
  async setModel(): Promise<void> {}
  async setEffort(): Promise<void> {}
  close(): void { if (this.timer) clearTimeout(this.timer); this.timer = null; this.busy = false; }
}

async function main(): Promise<void> {
  const config = JSON.parse(process.argv[2] ?? '{}') as Config;
  const count = config.agents ?? 15;
  fs.mkdirSync(config.out, { recursive: true });
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-stall-'));
  const dataDir = path.join(dir, '.podcode');
  fs.mkdirSync(path.join(dataDir, 'transcripts'), { recursive: true });
  process.env.PORT = String(port);
  process.env.PODCODE_HOME = dataDir;
  const config_ = await import('../../server/config.ts');
  if (config_.PORT !== port) throw new Error('PodCode modules loaded before the harness set PORT; run in a fresh process.');
  const [{ Store }, { AgentManager }, { Hub }, { createServer }, { UserKey }, { UsageTracker }] = await Promise.all([
    import('../../server/store.ts'), import('../../server/manager.ts'), import('../../server/hub.ts'),
    import('../../server/app.ts'), import('../../server/userAuth.ts'), import('../../server/usage.ts'),
  ]);
  const store = new Store(dataDir);
  store.load();
  const engine: EngineInfo = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const engines: Record<EngineKind, EngineInfo> = { claude: engine, codex: engine, orcacode: engine, antigravity: engine };
  const hub = new Hub();
  const manager = new AgentManager(store, hub, engines, {
    createRunner: ctx => new AutoRunner(ctx, config.turnMs ?? 300),
    worktreesRoot: path.join(dir, 'worktrees'),
    dreamEngine: async () => ({ text: JSON.stringify({ memory: [], soul: null, diary: 'Nothing to change.', corrections: [] }), tokens: 0, costUsd: 0 }),
  });
  manager.init();
  manager.updateSettings({ superWake: false });
  const usage = new UsageTracker(() => engines, {});
  const auth = new UserKey();
  const server = createServer(manager, hub, { usage, auth });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve()); });

  const project = path.join(dir, 'proj');
  fs.mkdirSync(project);
  const projectId = manager.addProject({ path: project }).id;
  const ids: Record<string, string> = {};
  for (let i = 1; i <= count; i++) {
    const name = `A${String(i).padStart(2, '0')}`;
    // A01 leads (it delegates and receives the reports, like the lead or the SuperAgent did on 2026-12-04).
    ids[name] = (await manager.create({ name, engine: 'claude', projectId, ...(i === 1 ? { role: 'lead' as const } : {}) })).id;
  }
  // Synthetic transcripts, then about 5 MB of messages in state.json (big, small), or 200 small ones (tiny).
  const sizes = transcriptSizes(config.profile, count);
  Object.values(ids).forEach((id, i) => writeTranscript(path.join(dataDir, 'transcripts', `${id}.jsonl`), id, sizes[i]!));
  const s = store as unknown as { messages: unknown[]; save(): void };
  const names = Object.keys(ids);
  const msgCount = config.profile === 'tiny' ? 200 : 2000;
  const msgLen = config.profile === 'tiny' ? 200 : 2400;
  for (let i = 0; i < msgCount; i++) {
    const from = names[i % names.length]!;
    const to = names[(i + 1) % names.length]!;
    s.messages.push({ id: randomUUID(), conversationId: randomUUID(), fromAgentId: ids[from], fromName: from, toAgentId: ids[to], toName: to, text: filler(msgLen, i), expectsReply: false, ts: Date.now() - (msgCount - i) * 1000, status: 'delivered' });
  }
  s.save();
  // A first short turn each, so every agent has a runner and a comms token, as a running agent does.
  for (const id of Object.values(ids)) manager.send(id, 'Warm up.');
  await new Promise(resolve => setTimeout(resolve, (config.turnMs ?? 300) + 1500));
  const tokenMap = (manager as unknown as { tokens: Map<string, string> }).tokens;
  const tokens = Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, tokenMap.get(id) ?? null]));

  // Event-loop delay every 100 ms, and a CPU profile from here on.
  const lag: Array<{ t: number; max: number; mean: number }> = [];
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  const lagTimer = setInterval(() => { lag.push({ t: Date.now(), max: h.max / 1e6, mean: h.mean / 1e6 }); h.reset(); }, 100);
  const session = new inspector.Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.setSamplingInterval', { interval: 1000 });
  await session.post('Profiler.start');
  const wallAtStart = Date.now();
  const stateBytes = fs.statSync(path.join(dataDir, 'state.json')).size;
  process.stdout.write(`READY ${JSON.stringify({ port, pid: process.pid, ids, tokens, session: auth.newBrowserSession(), transcriptBytes: sizes, stateBytes, profileWallStart: wallAtStart })}\n`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(lagTimer);
    h.disable();
    const { profile } = await session.post('Profiler.stop');
    session.disconnect();
    fs.writeFileSync(path.join(config.out, `${config.profile}.cpuprofile`), JSON.stringify(profile));
    fs.writeFileSync(path.join(config.out, `${config.profile}.lag.json`), JSON.stringify({ wallAtStart, profileStartUs: profile.startTime, lag }));
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await manager.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
    process.stdout.write('STOPPED\n');
    process.exit(0);
  };
  // BEGIN: every agent starts a held turn (the senders of a burst are mid-turn); END: they all end, and
  // the mail that queued behind them drains as new turns.
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const cmd = line.trim();
    if (cmd === 'BEGIN') { for (const id of Object.values(ids)) manager.send(id, `Work on your task. ${HOLD}`); process.stdout.write('BEGUN\n'); }
    else if (cmd === 'END') { for (const r of [...held]) r.end(true, 'Finished the held turn.'); process.stdout.write('ENDED\n'); }
    else if (cmd === 'STOP') void stop();
  });
  process.on('SIGTERM', () => void stop());
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch(err => { process.stderr.write(`child failed: ${err?.stack ?? err}\n`); process.exit(1); });
}
