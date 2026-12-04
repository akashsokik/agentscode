// ACH-232: does a burst of agent messages, with big transcripts, peg the server's event loop?
//
// For each profile it starts child.ts (an isolated PodCode, never the live app), then:
//   - polls /api/health every 250 ms from this process, with a 2 s timeout;
//   - samples the child's CPU every second (ps);
//   - fires bursts of 1, 10, 30 and 60 tool calls through the real route the agents' MCP servers use
//     (POST /api/comms with each agent's bearer token): send_message, delegate_task, report_result,
//     and repeated identical reports, like 2026-12-04's review/merge traffic;
//   - on big and small, a burst-free reconnect: the web app's reload of every transcript it has open
//     (GET /api/agents/:id/entries for each agent, signed in like the window).
// The child records the event-loop delay and a CPU profile; this process writes results.md and the
// top functions during the worst stall.
//
//   node scripts/stall-repro/run.ts [outDir] [profiles=big,small,tiny]
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

type Profile = 'big' | 'small' | 'tiny';
interface Ready { port: number; pid: number; ids: Record<string, string>; tokens: Record<string, string | null>; session: string; transcriptBytes: number[]; stateBytes: number; profileWallStart: number }
interface Phase { profile: Profile; name: string; start: number; end: number; calls: Array<{ tool: string; ms: number; ok: boolean; error?: string }> }

const BURSTS = [1, 10, 30, 60];
const here = path.dirname(import.meta.filename);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function startChild(profile: Profile, out: string): Promise<{ ready: Ready; stop: () => Promise<void>; command: (cmd: 'BEGIN' | 'END', ack: string) => Promise<void> }> {
  const child = spawn(process.execPath, [path.join(here, 'child.ts'), JSON.stringify({ profile, out })], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = readline.createInterface({ input: child.stdout! });
  child.stderr!.on('data', d => process.stderr.write(`[child ${profile}] ${d}`));
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${profile}: no READY in 180 s`)); }, 180_000);
    const early = (code: number | null) => { clearTimeout(timer); reject(new Error(`${profile}: child exited ${code} before READY`)); };
    child.once('exit', early);
    lines.on('line', line => {
      if (!line.startsWith('READY ')) return;
      clearTimeout(timer);
      // Only the before-READY handler: stop() still waits on `exited`.
      child.off('exit', early);
      const command = (cmd: 'BEGIN' | 'END', ack: string) => new Promise<void>(res => {
        const on = (l: string) => { if (l === ack) { lines.off('line', on); res(); } };
        lines.on('line', on);
        child.stdin!.write(`${cmd}\n`);
      });
      const stop = async () => {
        child.stdin!.write('STOP\n');
        const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
        await exited;
        clearTimeout(killer);
      };
      resolve({ ready: JSON.parse(line.slice(6)) as Ready, stop, command });
    });
  });
}

async function call(port: number, token: string, tool: string, args: Record<string, unknown>): Promise<{ ms: number; ok: boolean; body: any; error?: string }> {
  const t = performance.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/comms`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool, args }), signal: AbortSignal.timeout(60_000),
    });
    const body = await res.json() as any;
    const ok = res.ok && !body?.error;
    return { ms: performance.now() - t, ok, body, ...(ok ? {} : { error: String(body?.error ?? res.status).slice(0, 160) }) };
  } catch (err) {
    return { ms: performance.now() - t, ok: false, body: null, error: String(err).slice(0, 160) };
  }
}

/** A burst of n calls: worker reports to the lead (A01, the 60 MB transcript on big), the lead's delegations, report_results on earlier delegations, and repeated identical reports. */
async function burst(r: Ready, n: number, pool: Array<{ id: string; worker: string }>): Promise<Phase['calls']> {
  const names = Object.keys(r.ids);
  const lead = names[0]!;
  const workers = names.slice(1);
  const jobs: Array<() => Promise<{ tool: string; res: Awaited<ReturnType<typeof call>> }>> = [];
  for (let i = 0; i < n; i++) {
    const w = workers[i % workers.length]!;
    const kind = n === 1 ? 0 : i % 4;
    if (kind === 1) {
      jobs.push(async () => {
        const res = await call(r.port, r.tokens[lead]!, 'delegate_task', { to_agent_id: r.ids[w], kind: 'review', task: `Review branch feat/X-${i} at a synthetic SHA ${Date.now()}-${i}.`, acceptance_criteria: 'Typecheck and the full suite pass; one review.' });
        if (res.ok && res.body?.id) pool.push({ id: res.body.id, worker: w });
        return { tool: 'delegate_task', res };
      });
    } else if (kind === 2 && pool.length) {
      const d = pool.shift()!;
      jobs.push(async () => ({ tool: 'report_result', res: await call(r.port, r.tokens[d.worker]!, 'report_result', { message_id: d.id, outcome: 'passed', summary: `Review passed at a synthetic SHA. ${'Evidence follows. '.repeat(20)}`, evidence: 'Typecheck 0; full suite 2025/2025. '.repeat(30) }) }));
    } else if (kind === 3) {
      // The same report again and again, as on 2026-12-04 (ACH-175 dedupes within a minute).
      jobs.push(async () => ({ tool: 'send_message(repeat)', res: await call(r.port, r.tokens[workers[0]!]!, 'send_message', { to_agent_id: r.ids[lead], text: `IMPLEMENTATION RESULT: DONE. Merged and verified. ${'Typecheck 0; full suite pass. '.repeat(40)}`, expects_reply: false }) }));
    } else {
      jobs.push(async () => ({ tool: 'send_message', res: await call(r.port, r.tokens[w]!, 'send_message', { to_agent_id: r.ids[lead], text: `Status from ${w} #${i} at ${Date.now()}: ${'branch checked, suite green, no push. '.repeat(30)}`, expects_reply: false }) }));
    }
  }
  const results = await Promise.all(jobs.map(j => j()));
  return results.map(({ tool, res }) => ({ tool, ms: Math.round(res.ms), ok: res.ok, ...(res.error ? { error: res.error } : {}) }));
}

/** The window's reload of every transcript after a WebSocket reconnect (web/store.ts), signed in with a browser session. */
async function reconnect(r: Ready): Promise<Phase['calls']> {
  return Promise.all(Object.entries(r.ids).map(async ([name, id]) => {
    const t = performance.now();
    try {
      const res = await fetch(`http://127.0.0.1:${r.port}/api/agents/${id}/entries`, { headers: { 'x-podcode-user': r.session }, signal: AbortSignal.timeout(60_000) });
      const body = await res.arrayBuffer();
      return { tool: `entries ${name} (${(body.byteLength / 1048576).toFixed(1)} MB)`, ms: Math.round(performance.now() - t), ok: res.ok, ...(res.ok ? {} : { error: String(res.status) }) };
    } catch (err) {
      return { tool: `entries ${name}`, ms: Math.round(performance.now() - t), ok: false, error: String(err).slice(0, 120) };
    }
  }));
}

function cpuOf(pid: number): Promise<number> {
  return new Promise(resolve => execFile('ps', ['-o', '%cpu=', '-p', String(pid)], { timeout: 3000 }, (err, out) => resolve(err ? NaN : Number(out.trim()))));
}

interface Analysis { worst: { t: number; lagMs: number; phase: string }; top: Array<{ fn: string; selfMs: number }>; topStacks: Array<{ stack: string; ms: number }> }

/** Self time per function, and the heaviest call paths, in the profile samples of the second around the worst event-loop stall. */
function analyse(out: string, profile: Profile, phases: Phase[]): Analysis | null {
  const prof = JSON.parse(fs.readFileSync(path.join(out, `${profile}.cpuprofile`), 'utf8'));
  const { wallAtStart, profileStartUs, lag } = JSON.parse(fs.readFileSync(path.join(out, `${profile}.lag.json`), 'utf8'));
  if (!lag.length) return null;
  const worstLag = lag.reduce((a: any, b: any) => (b.max > a.max ? b : a));
  const phase = phases.find(p => worstLag.t >= p.start && worstLag.t <= p.end + 2000)?.name ?? 'between phases';
  // The stall ended at worstLag.t (when the 100 ms reader ran again) and lasted about worstLag.max.
  const from = worstLag.t - worstLag.max - 200;
  const to = worstLag.t + 100;
  const nodes = new Map<number, any>(prof.nodes.map((n: any) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const label = (n: any) => `${n.callFrame.functionName || '(anonymous)'} ${n.callFrame.url ? `${n.callFrame.url.replace(/^file:\/\/.*?\/(server|shared|node_modules|scripts)\//, '$1/')}:${n.callFrame.lineNumber + 1}` : ''}`.trim();
  const self = new Map<string, number>();
  const stacks = new Map<string, number>();
  let t = profileStartUs;
  for (let i = 0; i < prof.samples.length; i++) {
    t += prof.timeDeltas[i];
    const wall = wallAtStart + (t - profileStartUs) / 1000;
    if (wall < from || wall > to) continue;
    const node = nodes.get(prof.samples[i]);
    if (!node || ['(idle)', '(program)', '(root)'].includes(node.callFrame.functionName)) continue;
    const dt = (prof.timeDeltas[i + 1] ?? prof.timeDeltas[i]) / 1000;
    self.set(label(node), (self.get(label(node)) ?? 0) + dt);
    // The path from the first PodCode frame up, so the culprit's caller chain shows.
    const chain: string[] = [];
    for (let id: number | undefined = node.id; id !== undefined; id = parent.get(id)) {
      const n = nodes.get(id);
      if (n?.callFrame.url?.includes('/server/') || n?.callFrame.url?.includes('/shared/')) chain.push(label(n));
    }
    const key = chain.slice(0, 6).reverse().join(' > ') || label(node);
    stacks.set(key, (stacks.get(key) ?? 0) + dt);
  }
  const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([fn, ms]) => ({ fn, selfMs: Math.round(ms) }));
  const topStacks = [...stacks].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([stack, ms]) => ({ stack, ms: Math.round(ms) }));
  return { worst: { t: worstLag.t, lagMs: Math.round(worstLag.max), phase }, top, topStacks };
}

async function runProfile(profile: Profile, out: string): Promise<{ phases: Phase[]; rows: string[]; analysis: Analysis | null; ready: Ready }> {
  const { ready, stop, command } = await startChild(profile, out);
  const health: Array<{ t: number; ms: number | null }> = [];
  const cpu: Array<{ t: number; pct: number }> = [];
  let polling = true;
  const poll = (async () => {
    while (polling) {
      const t = Date.now();
      const t0 = performance.now();
      try {
        await fetch(`http://127.0.0.1:${ready.port}/api/health`, { signal: AbortSignal.timeout(2000) });
        health.push({ t, ms: performance.now() - t0 });
      } catch { health.push({ t, ms: null }); }
      await sleep(Math.max(0, 250 - (Date.now() - t)));
    }
  })();
  const cpuTimer = setInterval(() => { void cpuOf(ready.pid).then(pct => cpu.push({ t: Date.now(), pct })); }, 1000);
  const phases: Phase[] = [];
  const pool: Array<{ id: string; worker: string }> = [];
  try {
    const mark = async (name: string, run: () => Promise<Phase['calls']>, quietMs = 5000) => {
      const start = Date.now();
      const calls = await run();
      await sleep(quietMs);
      phases.push({ profile, name, start, end: Date.now(), calls });
    };
    await mark('idle', async () => [], 4000);
    // Senders are mid-turn while they send (BEGIN); then the turns end (END) and the queued mail drains as turns.
    for (const n of BURSTS) await mark(`burst ${n}`, async () => {
      await command('BEGIN', 'BEGUN');
      await sleep(500);
      const calls = await burst(ready, n, pool);
      await command('END', 'ENDED');
      return calls;
    }, 10000);
    if (profile !== 'tiny') {
      await mark('reconnect (no burst)', () => reconnect(ready), 6000);
      // Both at once, as in the 15:20-16:05 window: review/merge traffic while the window reconnected.
      await mark('burst 30 + reconnect', async () => {
        await command('BEGIN', 'BEGUN');
        await sleep(500);
        const [a, b] = await Promise.all([burst(ready, 30, pool), reconnect(ready)]);
        await command('END', 'ENDED');
        return [...a, ...b];
      }, 10000);
    }
  } finally {
    polling = false;
    await poll;
    clearInterval(cpuTimer);
    await stop();
  }
  const lagFile = JSON.parse(fs.readFileSync(path.join(out, `${profile}.lag.json`), 'utf8'));
  const rows = phases.map(p => {
    const inP = (t: number) => t >= p.start && t <= p.end;
    const lags = lagFile.lag.filter((l: any) => inP(l.t)).map((l: any) => l.max);
    const hs = health.filter(h => inP(h.t));
    const timeouts = hs.filter(h => h.ms === null).length;
    const hmax = Math.max(0, ...hs.map(h => h.ms ?? 2000));
    const cpus = cpu.filter(c => inP(c.t) && Number.isFinite(c.pct)).map(c => c.pct);
    const cmean = cpus.length ? cpus.reduce((a, b) => a + b, 0) / cpus.length : NaN;
    const cmax = cpus.length ? Math.max(...cpus) : NaN;
    const callMs = p.calls.map(c => c.ms).sort((a, b) => a - b);
    const fails = p.calls.filter(c => !c.ok);
    return `| ${profile} | ${p.name} | ${Math.round(Math.max(0, ...lags))} | ${lags.filter((x: number) => x > 1000).length} | ${timeouts}/${hs.length} | ${Math.round(hmax)} | ${cmean.toFixed(0)} / ${cmax.toFixed(0)} | ${callMs.length ? `${callMs[Math.floor(callMs.length / 2)]} / ${callMs.at(-1)}` : '-'} | ${fails.length ? `${fails.length}: ${fails[0]!.error}` : '0'} |`;
  });
  fs.writeFileSync(path.join(out, `${profile}.raw.json`), JSON.stringify({ ready: { ...ready, tokens: undefined, session: undefined }, phases, health, cpu }));
  return { phases, rows, analysis: analyse(out, profile, phases), ready };
}

async function main(): Promise<void> {
  const out = process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), 'stall-repro-'));
  const profiles = (process.argv[3] ?? 'big,small,tiny').split(',') as Profile[];
  fs.mkdirSync(out, { recursive: true });
  const md: string[] = ['# ACH-232 stall repro results', '', `Node ${process.version}, ${os.cpus()[0]?.model}, ${os.cpus().length} cores. Health every 250 ms with a 2 s timeout; loop delay from monitorEventLoopDelay in 100 ms windows.`, '',
    '| profile | phase | max loop delay ms | 100 ms windows >1 s | health timeouts / polls | max health ms | server CPU % mean / max | call ms p50 / max | failed calls |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  const analyses: string[] = [];
  for (const profile of profiles) {
    process.stdout.write(`== ${profile}\n`);
    const { rows, analysis, ready } = await runProfile(profile, out);
    md.push(...rows);
    rows.forEach(r => process.stdout.write(`${r}\n`));
    analyses.push(`## ${profile}: transcripts ${ready.transcriptBytes.map(b => (b / 1048576).toFixed(1)).join(', ')} MB; state.json ${(ready.stateBytes / 1048576).toFixed(1)} MB`);
    if (analysis) {
      analyses.push('', `Worst stall: ${analysis.worst.lagMs} ms, during "${analysis.worst.phase}".`, '', 'Top self time in that window:', '', ...analysis.top.map(x => `- ${x.selfMs} ms  ${x.fn}`), '', 'Heaviest PodCode call paths:', '', ...analysis.topStacks.map(x => `- ${x.ms} ms  ${x.stack}`), '');
    }
  }
  md.push('', ...analyses);
  fs.writeFileSync(path.join(out, 'results.md'), md.join('\n') + '\n');
  process.stdout.write(`results: ${path.join(out, 'results.md')}\n`);
}

main().catch(err => { process.stderr.write(`${err?.stack ?? err}\n`); process.exit(1); });
