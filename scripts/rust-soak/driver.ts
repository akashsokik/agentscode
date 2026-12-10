/**
 * The soak's traffic (ACH-367, R11-10a): what a busy team does to a PodCode server, through what any
 * client sees (HTTP, the app's socket, agents' /api/comms tool calls) and the run's stand-in engines.
 * It never imports the server, so ACH-349 points it at core=rust unchanged. Every answer is counted by
 * operation and status; a 503 "core route not ported" from a core=rust run is counted, never thrown.
 */
import type { Target } from '../../tests/contract/target.ts';
import { prose, rng } from './home.ts';

export interface OpRecord {
  op: string;
  status: number;
  ms: number;
  /** What a non-2xx answer said (its first 200 characters). */
  error?: string;
}

export interface DriverOptions {
  /** How long to run, in ms. */
  durationMs: number;
  /** Mean pause between operations, in ms. */
  paceMs?: number;
  /** Agents with an MCP token that act (send mail, claim, review). */
  actors?: number;
  seed?: number;
  /** Called with each finished operation. */
  record: (op: OpRecord) => void;
  /** Stops early when this resolves. */
  stopped?: Promise<void>;
  /**
   * Who is in the home, for a server that cannot say yet (a core=rust run before /api/state is
   * ported): the seeded state.json's agents, projects and channels. /api/state wins when it answers.
   */
  roster?: { agents: unknown[]; projects: unknown[]; channels: unknown[] };
}

/** The mix: weights per operation, per round. */
export const MIX: readonly [string, number][] = [
  ['turn', 28], ['mail-prompt', 18], ['issue', 14], ['tick', 10], ['reconnect', 8], ['transcript', 10], ['post', 6], ['state', 6],
];

export function pick(next: () => number, mix: readonly [string, number][] = MIX): string {
  const total = mix.reduce((n, [, w]) => n + w, 0);
  let r = next() * total;
  for (const [op, w] of mix) if ((r -= w) < 0) return op;
  return mix[mix.length - 1][0];
}

type Actor = { id: string; name: string; role: string; token: string | null; projectIds: string[] };

/**
 * Runs the traffic until the time is up. The stand-in engines' turns are all answered by one pump,
 * whatever started them (a prompt, mail, an offered issue, a wake-up), with a sized reply.
 */
export async function drive(t: Target, options: DriverOptions): Promise<void> {
  const next = rng(options.seed ?? 367);
  const pace = options.paceMs ?? 1000;
  const until = Date.now() + options.durationMs;
  let done = false;
  options.stopped?.then(() => { done = true; });
  let lastError = '';
  /** A non-2xx answer's status, with what it said kept for the record. */
  const status = (res: { status: number; text: string }) => { if (res.status >= 300) lastError = res.text.slice(0, 200); return res.status; };
  const timed = async (op: string, fn: () => Promise<number>) => {
    const started = performance.now();
    let code: number;
    lastError = '';
    try { code = await fn(); } catch (err) { code = (err as { status?: number }).status ?? -1; lastError = String((err as Error).message ?? err).slice(0, 200); }
    options.record({ op, status: code, ms: Math.round((performance.now() - started) * 10) / 10, ...(code >= 300 || code <= 0 ? { error: lastError || (code === 0 ? 'skipped: no actor token yet' : '') } : {}) });
    return code;
  };

  const fromServer = await t.http('GET', '/api/state').catch(() => null);
  const state = fromServer?.status === 200 && fromServer.json ? fromServer.json : (options.roster ?? {});
  const agents: Actor[] = (state.agents ?? []).filter((a: { role?: string }) => a.role !== 'super').map((a: Actor) => ({ id: a.id, name: a.name, role: a.role, token: null, projectIds: a.projectIds ?? [] }));
  const projects: { id: string }[] = state.projects ?? [];
  const channels: { id: string }[] = state.channels ?? [];
  // The biggest transcripts belong to the first agents (home.ts), so reads and turns land on them too.
  const big = agents.slice(0, 4);

  // Tool calls happen inside a turn, as an agent makes them (comms refuses one outside a turn): the
  // driver prompts an agent with a marker, and the pump makes the call during that turn with its token.
  const toolCall = async (op: string, fn: () => Promise<{ status: number; text: string }>) => {
    const started = performance.now();
    let res: { status: number; text: string };
    try { res = await fn(); } catch (err) { res = { status: -1, text: String((err as Error).message ?? err) }; }
    options.record({ op, status: res.status, ms: Math.round((performance.now() - started) * 10) / 10, ...(res.status >= 300 || res.status <= 0 ? { error: res.text.slice(0, 200) } : {}) });
    return res;
  };
  // The pump: every turn that reaches a stand-in engine gets its tool calls, sometimes a Bash call, and a sized reply.
  const pump = (async () => {
    while (!done && Date.now() < until) {
      let turn;
      try { turn = await t.engines.nextTurn(undefined, 5_000); } catch { continue; }
      try {
        // Only the turn's own request counts: it comes last, after "Current request:". The team snapshot
        // earlier in a prompt quotes other agents' tasks, markers included.
        const request = turn.prompt.slice(turn.prompt.lastIndexOf('Current request:'));
        const mail = /^Current request:\nsoak-mail to=(\S+) /.exec(request);
        const claim = /^Current request:\nsoak-claim key=(\S+) /.exec(request);
        if (mail && turn.token) {
          await toolCall('mail', () => t.api.comms(turn.token!, 'send_message', { to_agent_id: mail[1], text: prose(next, 200 + Math.floor(next() * 1500)), expects_reply: false }));
        } else if (claim && turn.token) {
          const claimed = await toolCall('claim', () => t.api.comms(turn.token!, 'claim_issue', { issue_id: claim[1] }));
          if (claimed.status < 300) await toolCall('submit', () => t.api.comms(turn.token!, 'submit_issue', { issue_id: claim[1], note: prose(next, 200) }));
        }
        if (next() < 0.4) await turn.tool('Bash', { command: 'npm test' }, { output: prose(next, 400 + Math.floor(next() * 3000)) });
        await turn.complete(prose(next, 200 + Math.floor(next() * 2500)));
      } catch { /* the turn was stopped or the server went away */ }
    }
  })();

  const actors = agents.filter(a => a.role !== 'reviewer').slice(0, Math.min(options.actors ?? 6, agents.length));
  /** The soak's own issues, oldest first, to close once handed in. */
  const filed: string[] = [];
  let socket = await t.ws().catch(() => null);
  const ops: Record<string, () => Promise<number>> = {
    turn: async () => {
      const a = (next() < 0.5 ? big : agents)[Math.floor(next() * (next() < 0.5 ? big.length : agents.length))] ?? agents[0];
      return (await t.http('POST', `/api/agents/${a.id}/messages`, { text: prose(next, 80 + Math.floor(next() * 600)) })).status;
    },
    'mail-prompt': async () => {
      const from = actors[Math.floor(next() * actors.length)];
      let to = agents[Math.floor(next() * agents.length)];
      if (to.id === from.id) to = agents[(agents.indexOf(to) + 1) % agents.length];
      return status(await t.http('POST', `/api/agents/${from.id}/messages`, { text: `soak-mail to=${to.id} Please tell them where the build stands.` }));
    },
    issue: async () => {
      // As a team does: an issue handed in gets closed, so the backlog stays near its size and under
      // the 50-open cap, instead of filling up with the soak's own.
      while (filed.length > 3) {
        const old = filed.shift()!;
        const closed = await t.http('PATCH', `/api/super/issues/${old}`, { status: 'done' });
        options.record({ op: 'close', status: closed.status, ms: 0, ...(closed.status >= 300 ? { error: closed.text.slice(0, 200) } : {}) });
      }
      const a = actors[Math.floor(next() * actors.length)];
      const project = a.projectIds[0] ?? projects[0]?.id;
      if (!project) return 0;
      const stamp = `Soak ${Date.now()}-${Math.floor(next() * 1e9)}:`;
      const text = `${stamp} ${prose(next, 40)}\n\n${prose(next, 400)}`;
      const added = await t.http('POST', '/api/super/issues', { text, projectId: project });
      if (added.status >= 300) return status(added);
      const issue = (added.json?.issues ?? []).find((i: { text: string }) => i.text.startsWith(stamp));
      if (!issue) { lastError = 'the new issue is not in the view'; return -2; }
      filed.push(issue.id);
      return status(await t.http('POST', `/api/agents/${a.id}/messages`, { text: `soak-claim key=${issue.key} Take this issue and hand it in.` }));
    },
    tick: async () => {
      await t.http('POST', '/__contract/clock', { advanceMs: 60_000 });
      return (await t.http('POST', '/__contract/tick')).status;
    },
    reconnect: async () => {
      try { socket?.socket.close(); } catch { /* already gone */ }
      socket = await t.ws();
      const a = big[Math.floor(next() * big.length)];
      // A reconnecting window resumes the transcripts it shows from the last entry it has (ACH-238).
      const entries = await t.http('GET', `/api/agents/${a.id}/entries`);
      const last = Array.isArray(entries.json) ? entries.json.at(-1)?.id : undefined;
      return last ? (await t.http('GET', `/api/agents/${a.id}/entries?from=${encodeURIComponent(last)}`)).status : entries.status;
    },
    transcript: async () => {
      const a = big[Math.floor(next() * big.length)];
      return (await t.http('GET', `/api/agents/${a.id}/entries`)).status;
    },
    post: async () => {
      const channel = channels[Math.floor(next() * channels.length)];
      if (!channel) return 0;
      return (await t.http('POST', `/api/channels/${channel.id}/posts`, { text: prose(next, 100 + Math.floor(next() * 600)), mentions: [] })).status;
    },
    state: async () => (await t.http('GET', '/api/state')).status,
  };

  while (!done && Date.now() < until) {
    const op = pick(next);
    if (!agents.length && op !== 'tick' && op !== 'state') {
      options.record({ op, status: 0, ms: 0, error: 'skipped: no agents known' });
    } else {
      await timed(op, ops[op]);
    }
    // Exponential gaps around the pace: bursts and lulls, as live traffic has (measurements.md: bursty).
    await new Promise(resolve => setTimeout(resolve, Math.min(pace * 6, -Math.log(Math.max(next(), 1e-6)) * pace)));
  }
  done = true;
  try { socket?.socket.close(); } catch { /* already gone */ }
  await pump;
}
