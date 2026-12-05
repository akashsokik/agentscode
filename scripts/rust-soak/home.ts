/**
 * A synthetic real-shaped PodCode home for the soak (ACH-367, R11-10a), built in a scratch folder and
 * never in the live ~/.podcode. Sizes follow docs/rust-migration/inputs/measurements.md: about 18
 * agents, 2,000 peer messages over 366 conversations (state.json about 5 MB), a backlog 1.5 times the
 * 48-issue bench (72 issues), and transcripts of 65, 24, 17 and 17 MB, with many channels and posts.
 *
 * The shapes are the server's own: projects, agents, channels and issues go in through a TypeScript
 * server's routes (tests/contract/target.ts, stand-in engines), and what has no route (transcripts,
 * peer mail) is written with its Store, as tests/contract/homes/generate.ts does. Text is varied, from
 * a seeded generator, so a synthetic transcript does not parse faster than a live one (measurements.md
 * (d): repeated strings parse more than twice as fast).
 *
 * The template is written once per seed and scale, with this run's paths as $DATA and $FILES, and
 * copied into each soak run by seedSoakHome().
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Conversation, Entry, PeerMessage } from '../../shared/types.ts';

export interface HomeSpec {
  /** 1 is the measured size; tests use a small fraction. */
  scale: number;
  seed: number;
}

export const FULL: HomeSpec = { scale: 1, seed: 367 };

const MB = 1024 * 1024;
/** The live transcripts measured (measurements.md (c), (d)), then smaller ones for the rest. */
const BIG_TRANSCRIPTS_MB = [65, 24, 17, 17];
const SMALL_TRANSCRIPT_MB = 1;
const AGENTS = 18;
const PROJECTS = 4;
const CHANNELS = 8;
const POSTS_PER_CHANNEL = 12;
/** 1.5 times the 48-issue bench; super.json plus issues.json come to about the live 0.91 MB. */
const ISSUES = 72;
const MESSAGES = 2_000;
const CONVERSATIONS = 366;
/** 5.04 MB of messages in the live state.json, over 2,000 messages. */
const MESSAGE_BYTES = 2_500;

/** A small seeded generator (mulberry32), so a template is the same bytes every time. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYLLABLES = ['ba', 'ke', 'ri', 'lo', 'tu', 'sa', 'men', 'dor', 'fi', 'gal', 'po', 'ny', 'zu', 'qua', 'te', 'vin', 'ash', 'el', 'om', 'ir', 'stra', 'cle', 'pho', 'gre'];
const WORDS = ['the', 'a', 'test', 'build', 'server', 'route', 'fix', 'agent', 'issue', 'review', 'and', 'of', 'to', 'in', 'is', 'it', 'that', 'with', 'for', 'on'];

/** Text of about `bytes` bytes: common words mixed with made-up ones, punctuation, and code-like bits. */
export function prose(next: () => number, bytes: number): string {
  const parts: string[] = [];
  let size = 0;
  while (size < bytes) {
    const r = next();
    let word: string;
    if (r < 0.55) word = WORDS[Math.floor(next() * WORDS.length)];
    else if (r < 0.9) word = Array.from({ length: 1 + Math.floor(next() * 3) }, () => SYLLABLES[Math.floor(next() * SYLLABLES.length)]).join('');
    else if (r < 0.96) word = `server/${SYLLABLES[Math.floor(next() * SYLLABLES.length)]}.ts:${Math.floor(next() * 900) + 1}`;
    else word = `"${Math.floor(next() * 1e6).toString(36)}"`;
    const sep = next() < 0.08 ? '. ' : next() < 0.04 ? '\n' : ' ';
    parts.push(word, sep);
    size += word.length + sep.length;
  }
  return parts.join('').slice(0, bytes);
}

/** An entry's text size: about 1.1 KB at the median and 5 KB at p90 (measurements.md, the WS table). */
function entrySize(next: () => number): number {
  // A log-normal with median 1,100 and p90 about 5,000: sigma = ln(5000/1100) / 1.2816.
  const sigma = Math.log(5000 / 1100) / 1.2816;
  const u1 = Math.max(next(), 1e-12);
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * next());
  return Math.max(40, Math.min(60_000, Math.round(1100 * Math.exp(sigma * z))));
}

/** The real ~/.podcode (and anything under it) is never written by the soak. */
export function assertScratch(dir: string): void {
  const live = path.resolve(os.homedir(), '.podcode');
  const abs = path.resolve(dir);
  if (abs === live || abs.startsWith(live + path.sep)) throw new Error(`The soak never writes the live data folder: ${abs}`);
}

export function templateDir(spec: HomeSpec, root = os.tmpdir()): string {
  return path.join(root, `podcode-soak-home-s${spec.seed}-x${spec.scale}`);
}

export interface Manifest {
  spec: HomeSpec;
  /** sha256 over every file's path and bytes, in name order. */
  sha256: string;
  bytes: number;
  files: number;
  agents: number;
  issues: number;
  messages: number;
  conversations: number;
  transcriptsMb: number[];
}

/** A hash of a folder's files: names and bytes, in order. */
export function hashDir(dir: string): { sha256: string; bytes: number; files: number } {
  const hash = createHash('sha256');
  let bytes = 0;
  let files = 0;
  const walk = (rel: string) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const r = path.join(rel, name);
      const full = path.join(dir, r);
      if (fs.statSync(full).isDirectory()) { walk(r); continue; }
      const data = fs.readFileSync(full);
      hash.update(r).update('\0').update(data);
      bytes += data.length;
      files++;
    }
  };
  walk('');
  return { sha256: hash.digest('hex'), bytes, files };
}

type Json = Record<string, any>;

export function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * Builds the template (or returns the one already there): `<dir>/data` with $DATA and $FILES in its
 * paths, and `<dir>/manifest.json`.
 */
export async function buildTemplate(spec: HomeSpec = FULL, dir = templateDir(spec)): Promise<{ dir: string; manifest: Manifest }> {
  assertScratch(dir);
  const manifestFile = path.join(dir, 'manifest.json');
  if (fs.existsSync(manifestFile)) return { dir, manifest: JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as Manifest };
  fs.rmSync(dir, { recursive: true, force: true });
  const next = rng(spec.seed);
  const count = (n: number, min = 1) => Math.max(min, Math.round(n * spec.scale));

  // The routes first, on a TypeScript server of its own (target=ts, stand-in engines, a temp run folder).
  const previous = { target: process.env.PODCODE_CONTRACT_TARGET, core: process.env.PODCODE_CONTRACT_CORE };
  process.env.PODCODE_CONTRACT_TARGET = 'ts';
  delete process.env.PODCODE_CONTRACT_CORE;
  const { start } = await import('../../tests/contract/target.ts');
  let t: Awaited<ReturnType<typeof start>>;
  try {
    t = await start();
  } finally {
    restoreEnv('PODCODE_CONTRACT_TARGET', previous.target);
    restoreEnv('PODCODE_CONTRACT_CORE', previous.core);
  }
  const call = async (method: string, route: string, body?: unknown): Promise<any> => {
    const res = await t.http(method, route, body);
    if (res.status >= 300) throw new Error(`${method} ${route}: ${res.status} ${res.text.slice(0, 300)}`);
    return res.json;
  };
  let agentIds: string[] = [];
  try {
    // Paused while it is scripted, so no issue is offered to an idle agent (and no turn starts) here.
    await call('PATCH', '/api/settings', { superPaused: true });
    const projects: Json[] = [];
    for (let i = 0; i < count(PROJECTS); i++) projects.push(await call('POST', '/api/projects', { path: t.dir(`project-${i}`), name: `Project ${i}` }));
    const engines = ['claude', 'codex', 'orcacode', 'antigravity'];
    for (let i = 0; i < count(AGENTS, 4); i++) {
      const project = projects[i % projects.length];
      const role = i % 6 === 5 ? 'reviewer' : 'dev';
      const agent = await call('POST', '/api/agents', { name: `Agent ${i}`, engine: engines[i % engines.length], projectIds: [project.id], role, worktree: false });
      agentIds.push(agent.id);
    }
    for (let c = 0; c < count(CHANNELS); c++) {
      const members = agentIds.filter((_, i) => (i + c) % 3 === 0).slice(0, 6);
      const channel = await call('POST', '/api/channels', { name: `channel-${c}`, topic: prose(next, 60), memberIds: members });
      // Notes only: a post that mentions a member would start its turn.
      for (let p = 0; p < count(POSTS_PER_CHANNEL); p++) await call('POST', `/api/channels/${channel.id}/posts`, { text: prose(next, 200 + Math.floor(next() * 800)), mentions: [] });
    }
    for (let i = 0; i < count(ISSUES, 2); i++) {
      const project = projects[i % projects.length];
      const view = await call('POST', '/api/super/issues', { text: `Issue ${i}: ${prose(next, 40)}\n\n${prose(next, 2000 + Math.floor(next() * 1800))}`, projectId: project.id });
      const issue = (view.issues as Json[]).find(x => x.text.startsWith(`Issue ${i}:`))!;
      // A mix of states, each with an owner or done, so the backlog is real but no start offers one.
      const r = next();
      const patch: Json = r < 0.45 ? { status: 'done' } : { assignee: agentIds[i % agentIds.length], priority: ['high', 'normal', 'low'][i % 3], labels: ['role:dev'] };
      await call('PATCH', `/api/super/issues/${issue.id}`, patch);
    }
    await t.idle();
  } finally {
    // The run folder stays until the history is written and copied.
    process.env.PODCODE_CONTRACT_KEEP = '1';
    await t.stop();
    delete process.env.PODCODE_CONTRACT_KEEP;
  }

  // What has no route, with the server's own Store: peer mail and conversations, then transcripts.
  const { Store } = await import('../../server/store.ts');
  const store = new Store(t.home);
  store.load();
  const agents = [...store.agents.values()];
  const T0 = Date.parse('2026-11-20T09:00:00Z');
  let clock = T0;
  const conversations: Conversation[] = [];
  for (let i = 0; i < count(CONVERSATIONS); i++) {
    const startedBy = agents[i % agents.length];
    conversations.push({ id: `soak-conv-${i}`, startedBy: startedBy.id, messageLimit: 30, stopped: next() < 0.2, createdAt: (clock += 60_000) } as Conversation);
  }
  store.conversations.push(...conversations);
  for (let i = 0; i < count(MESSAGES); i++) {
    const conversation = conversations[i % conversations.length];
    const from = agents[Math.floor(next() * agents.length)];
    let to = agents[Math.floor(next() * agents.length)];
    if (to.id === from.id) to = agents[(agents.indexOf(from) + 1) % agents.length];
    const message: PeerMessage = {
      id: `soak-msg-${i}`, conversationId: conversation.id, fromAgentId: from.id, fromName: from.name, toAgentId: to.id, toName: to.name,
      text: prose(next, Math.round(MESSAGE_BYTES * (0.4 + next() * 1.2))), expectsReply: next() < 0.5, ts: (clock += 30_000), status: 'delivered',
    } as PeerMessage;
    store.messages.push(message);
  }
  store.flush();

  // Transcripts written straight as the Store's own JSONL (one JSON.stringify(entry) per line), in turns.
  const transcriptsMb: number[] = [];
  agents.forEach((agent, i) => {
    const target = Math.round((i < BIG_TRANSCRIPTS_MB.length ? BIG_TRANSCRIPTS_MB[i] : SMALL_TRANSCRIPT_MB) * MB * spec.scale);
    const file = path.join(t.home, 'transcripts', `${agent.id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, 'a');
    let written = fs.fstatSync(fd).size;
    let n = 0;
    let ts = T0;
    const line = (entry: Entry) => { const text = `${JSON.stringify(entry)}\n`; fs.writeSync(fd, text); written += Buffer.byteLength(text); };
    while (written < target) {
      const id = `${agent.id.slice(0, 8)}-${n++}`;
      line({ id: `${id}-u`, agentId: agent.id, ts: (ts += 1000), kind: 'user', text: prose(next, Math.min(entrySize(next), 2000)) });
      line({ id: `${id}-t`, agentId: agent.id, ts, kind: 'turn', text: '', turn: { source: 'user', entryId: `${id}-u` } } as Entry);
      if (next() < 0.6) line({ id: `${id}-tool`, agentId: agent.id, ts: (ts += 500), kind: 'tool', text: '', tool: { name: next() < 0.5 ? 'Bash' : 'Read', summary: prose(next, 60), output: prose(next, entrySize(next)), status: 'ok' } } as Entry);
      line({ id: `${id}-a`, agentId: agent.id, ts: (ts += 2000), kind: 'agent', text: prose(next, entrySize(next)) });
      line({ id: `${id}-d`, agentId: agent.id, ts, kind: 'done', text: '', meta: { costUsd: 0.01, durationMs: 4200, tokens: 1800 } } as Entry);
    }
    fs.closeSync(fd);
    transcriptsMb.push(Math.round((written / MB) * 10) / 10);
  });
  agentIds = agents.map(a => a.id);

  // Into the template: this run's paths as $DATA and $FILES (transcripts hold none, so they are copied as is).
  const data = path.join(dir, 'data');
  const swaps: [string, string][] = [];
  for (const [literal, token] of [[path.join(t.run, 'files'), '$FILES'], [t.home, '$DATA']] as [string, string][]) {
    swaps.push([literal, token]);
    const real = fs.realpathSync(literal);
    if (real !== literal) swaps.push([real, token]);
  }
  swaps.sort((a, b) => b[0].length - a[0].length);
  const skip = /^(logs?|.*token.*|remote-access.*|machines.*|bridge.*|.*\.lock|git-hooks|archive)$/i;
  const copy = (src: string, dst: string) => {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (skip.test(name)) continue;
      const s = path.join(src, name);
      const d = path.join(dst, name);
      if (fs.statSync(s).isDirectory()) { copy(s, d); continue; }
      if (name.endsWith('.jsonl')) { fs.copyFileSync(s, d); continue; }
      let text = fs.readFileSync(s, 'utf8');
      for (const [literal, token] of swaps) text = text.split(literal).join(token);
      fs.writeFileSync(d, text);
    }
  };
  copy(t.home, data);
  fs.rmSync(t.run, { recursive: true, force: true });

  const counted = hashDir(data);
  const manifest: Manifest = {
    spec, ...counted, agents: agentIds.length, issues: count(ISSUES, 2), messages: count(MESSAGES), conversations: count(CONVERSATIONS), transcriptsMb,
  };
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir, manifest };
}

/** A `seed` for start(): the template, with this run's data folder and files folder in its paths. */
export function seedSoakHome(templatePath: string): (data: string, run: string) => void {
  return (data, run) => {
    assertScratch(data);
    const files = path.join(run, 'files');
    const copy = (src: string, dst: string) => {
      fs.mkdirSync(dst, { recursive: true });
      for (const name of fs.readdirSync(src)) {
        const s = path.join(src, name);
        const d = path.join(dst, name);
        if (fs.statSync(s).isDirectory()) { copy(s, d); continue; }
        if (name.endsWith('.jsonl')) { fs.copyFileSync(s, d); continue; }
        fs.writeFileSync(d, fs.readFileSync(s, 'utf8').split('$FILES').join(files).split('$DATA').join(data));
      }
    };
    copy(path.join(templatePath, 'data'), data);
    const state = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8')) as { projects: { path: string }[] };
    for (const project of state.projects) fs.mkdirSync(project.path, { recursive: true });
  };
}
