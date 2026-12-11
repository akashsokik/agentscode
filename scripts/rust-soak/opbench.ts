/**
 * ACH-499: the soak's Store operations one at a time, on the soak's home, for a profile.
 *
 *   PODCODE_RUST_BIN=rust/target/release/podcode-core \
 *     node --import ./tests/isolate.ts scripts/rust-soak/opbench.ts --core ts|rust [--ops state,reconnect,claim,mail,entries]
 *       [--n 60] [--scale 1] [--seed 367] [--hold-ms 0]
 *
 * It starts a server on a copy of the soak's synthetic home, as run.ts does (scratch folders only,
 * stand-in engines, no window), runs each operation --n times back to back, and prints its p50 and
 * p95. --hold-ms keeps looping the first operation that long, with the server's pid printed, so a
 * sampler can be attached to it. The server it started is stopped at the end.
 */
import path from 'node:path';
import { buildTemplate, restoreEnv, seedSoakHome, templateDir } from './home.ts';
import { listener } from './sampler.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const get = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const core = (get('core') ?? 'ts') as 'ts' | 'rust';
const ops = (get('ops') ?? 'state,reconnect,claim,mail').split(',');
const n = Number(get('n') ?? 60);
const holdMs = Number(get('hold-ms') ?? 0);
const spec = { scale: Number(get('scale') ?? 1), seed: Number(get('seed') ?? 367) };

const { dir: template } = await buildTemplate(spec, templateDir(spec));
process.env.PODCODE_CONTRACT_TARGET = 'rust';
restoreEnv('PODCODE_CONTRACT_CORE', core === 'rust' ? 'rust' : undefined);
if (!process.env.PODCODE_RUST_BIN) process.env.PODCODE_RUST_BIN = path.join(ROOT, 'rust', 'target', 'release', 'podcode-core');
const { start } = await import('../../tests/contract/target.ts');
const t = await start({ seed: seedSoakHome(template) });
const pid = listener(Number(new URL(t.base).port));
console.log(`core ${core}: ${t.base}, server pid ${pid}`);

const state = (await t.http('GET', '/api/state')).json;
const agents = (state.agents as { id: string; role: string; projectIds: string[] }[]).filter(a => a.role !== 'super');
const big = agents.slice(0, 4);
const quantile = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const timed = async (fn: () => Promise<unknown>) => { const t0 = performance.now(); await fn(); return performance.now() - t0; };

/** One turn of an agent, for the comms tools: a prompt, the stand-in's turn, its MCP token. */
async function inTurn<T>(agent: { id: string }, call: (token: string) => Promise<T>): Promise<T> {
  await t.http('POST', `/api/agents/${agent.id}/messages`, { text: `opbench ${Date.now()}` });
  for (;;) {
    const turn = await t.engines.nextTurn(undefined, 10_000);
    if (!turn.token || !turn.prompt.includes('opbench')) { await turn.complete('ok'); continue; }
    try { return await call(turn.token); } finally { await turn.complete('ok'); }
  }
}

let socket: Awaited<ReturnType<typeof t.ws>> | null = null;
const run: Record<string, () => Promise<number>> = {
  state: () => timed(() => t.http('GET', '/api/state')),
  entries: () => timed(() => t.http('GET', `/api/agents/${big[Math.floor(Math.random() * big.length)].id}/entries`)),
  claim: async () => {
    const a = agents[Math.floor(Math.random() * Math.min(6, agents.length))];
    const project = a.projectIds[0] ?? (state.projects as { id: string }[])[0].id;
    const stamp = `Opbench ${Date.now()}-${Math.floor(Math.random() * 1e9)}:`;
    const added = await t.http('POST', '/api/super/issues', { text: `${stamp} x\n\ny`, projectId: project });
    const issue = (added.json?.issues ?? []).find((i: { text: string }) => i.text.startsWith(stamp));
    if (!issue) throw new Error(`the new issue is not in the view (${added.status})`);
    return inTurn(a, async token => { const ms = await timed(() => t.api.comms(token, 'claim_issue', { issue_id: issue.key })); await t.http('PATCH', `/api/super/issues/${issue.id}`, { status: 'done' }); return ms; });
  },
  reconnect: async () => {
    // As the driver's reconnect: a new socket (its greeting is built on the server's one thread), then
    // the transcript a window resumes, from its last entry.
    const a = big[Math.floor(Math.random() * big.length)];
    return timed(async () => {
      try { socket?.socket.close(); } catch { /* gone */ }
      socket = await t.ws();
      const entries = await t.http('GET', `/api/agents/${a.id}/entries`);
      const last = Array.isArray(entries.json) ? entries.json.at(-1)?.id : undefined;
      if (last) await t.http('GET', `/api/agents/${a.id}/entries?from=${encodeURIComponent(last)}`);
    });
  },
  mail: async () => {
    const [from, to] = [agents[0], agents[1]];
    return inTurn(from, token => timed(() => t.api.comms(token, 'send_message', { to_agent_id: to.id, text: 'opbench mail', expects_reply: false })));
  },
};

try {
  for (const op of ops) {
    const xs: number[] = [];
    for (let i = 0; i < n; i++) xs.push(await run[op]());
    console.log(`${core} ${op}: n=${n} p50 ${quantile(xs, 0.5).toFixed(1)} ms, p95 ${quantile(xs, 0.95).toFixed(1)} ms`);
  }
  if (holdMs > 0) {
    console.log(`holding ${ops[0]} for ${holdMs} ms on pid ${pid}`);
    const until = Date.now() + holdMs;
    while (Date.now() < until) await run[ops[0]]();
  }
} finally {
  try { socket?.socket.close(); } catch { /* gone */ }
  await t.stop();
}
