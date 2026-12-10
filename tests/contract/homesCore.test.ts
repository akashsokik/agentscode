/**
 * ACH-348 (Rust migration R11-9; PLAN.md §4.5 rule 6): each recorded home (homes/) boots, takes a
 * scripted round and survives a rollback to core=ts, under the core PODCODE_CONTRACT_CORE names,
 * exactly as it does under core=ts.
 *
 * One golden per era, golden/homesCore/<era>.json, recorded from core=ts (`npm run contract:record`,
 * PODCODE_CONTRACT_TARGET=ts). A run is compared with it at three points:
 *   boot      the home as it starts;
 *   round     after the user sends Dee a message, Dee claims API-1 and schedules a check-back from
 *             that turn, and the user posts in the channel;
 *   rollback  after that server stops and the same data folder starts again under core=ts, with
 *             rust.json's "core" set back to "ts" (PLAN.md §4.6), as a user rolls back. core=ts then
 *             tells Dee she still holds API-1; that turn is driven to its end first.
 * At each point:
 *   reads     /api/state, /api/super (the issues), every agent's entries and every channel's posts,
 *             normalised (normalise.ts) as the other goldens are;
 *   bytes     every file in the data folder, byte for byte, except what differs between two runs of the
 *             same TS server (MASKS below: run paths and ports, random ids, times, durations, secrets,
 *             the issues save id and its legacy stamp). Key order, spacing, newlines and number forms are
 *             kept, so the serialisation drift PLAN.md §8 names fails here. The save id and the stamp are
 *             checked against super.json instead;
 *   rule 3    no file, and no top-level key in state.json, super.json or issues.json, that core=ts does
 *             not write. TypeScript builds those files from fixed keys, so a rollback would drop it
 *             (§4.5 rule 3).
 *
 * The golden keeps the boot point in full and, for each later point, only what changed since the one
 * before, so a review sees what the round and the rollback wrote.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { GOLDEN_DIR, RECORD } from './golden.ts';
import { ERAS, HOMES_DIR, seedHome, type Era } from './homes/homes.ts';
import { differences, Normaliser } from './normalise.ts';
import { coreKind, start, targetKind, type HttpResult, type StartOptions, type Target } from './target.ts';

const CORE = coreKind();
const STAGES = ['boot', 'round', 'rollback'] as const;
type Stage = (typeof STAGES)[number];
const ROOT = path.resolve(import.meta.dirname, '..', '..');

/**
 * Under core=rust, the checks that still fail, each with the issues that own the gap:
 * - ACH-361: .dream.json's turnsSince is not counted when a turn ends (dreamer_turn_ended);
 * - ACH-417: the core has no /__contract/idle, so its debounced writes (queued-prompts.json, the
 *   state.json save) can land after t.idle().
 * (ACH-416 set workingIn under core=rust, so the reads match now.) The rollback carries the first
 * over: TypeScript counts on from Rust's turnsSince. These run as todo, so they still say what
 * differs. A check that starts to pass shows as a passing todo: then take its line out.
 */
const RUST_GAPS: Record<string, string> = {
  'round: data folder bytes': 'ACH-361 (.dream.json turnsSince), ACH-417 (/__contract/idle in the core)',
  'rollback: data folder bytes': 'ACH-361, carried through the rollback',
};
const gap = (check: string) => (CORE === 'rust' ? RUST_GAPS[check] : undefined);

/** Under core=rust a turn runs in podcode-engines, beside podcode-core or under rust/target/release (turns_engine.rs engines_binary). */
function enginesMissing(): string | false {
  if (CORE !== 'rust') return false;
  const name = process.platform === 'win32' ? 'podcode-engines.exe' : 'podcode-engines';
  const places = [path.dirname(path.resolve(process.env.PODCODE_RUST_BIN ?? '')), path.join(ROOT, 'rust', 'target', 'release')];
  if (places.some(dir => fs.existsSync(path.join(dir, name)))) return false;
  return 'ACH-418: under core=rust a turn needs podcode-engines beside podcode-core (cargo build --release -p engine-host)';
}

/** Files left out of the byte check, and why. */
const NOT_COMPARED: { match: (rel: string) => boolean; why: string }[] = [
  { match: rel => rel.startsWith('logs/'), why: 'diagnostics: times, pids and memory, never read back' },
  {
    match: rel => rel === 'browser-bridge.token',
    why: "the browser bridge's secret: a new one each start, written by server/index.ts (so never by the inproc target), not core state",
  },
  {
    match: rel => rel.startsWith('git-hooks/'),
    why: "the push guard's hooks (process tools, ACH-310; pushGuard.test.ts), rewritten at every start with that server's port and a checksum over it",
  },
];
/** Rust's own files (R11.md): the switch the harness seeds and the core's lock. Neither is in a format TypeScript owns. */
const RUST_OWN = new Set(['rust.json', 'rust-core.lock']);
/** The files TypeScript builds from a fixed set of top-level keys (PLAN.md §4.5 rule 3). */
const FIXED_KEYS = ['state.json', 'super.json', 'issues.json'];

// ---- the masks -----------------------------------------------------------------------------------

/** A string under an id key that was made at random: normalise.ts's RANDOM_ID, plus a transcript reply's two hex halves. */
const RANDOM_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8}-[0-9a-f]{8}|(?:[a-z]{1,8}[-_])?[0-9a-f]{8,}|[A-Za-z0-9_-]{24,})$/i;
const TIME_KEY = /^(ts|at|expires|due)$|At$|Until$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** One `"key":value` in JSON text, the value a number or a string. */
const PAIR = /"([A-Za-z_$][\w$]*)":(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|"(?:[^"\\]|\\.)*")/g;
/**
 * What differs between two core=ts runs of the same round, by key; each value becomes a marker, in
 * place, so every other byte stays as written.
 */
const MASKS: { key: (key: string) => boolean; value: (value: unknown) => boolean; marker: (value: unknown, ids: Normaliser) => string }[] = [
  { key: k => TIME_KEY.test(k), value: v => typeof v === 'number' || (typeof v === 'string' && ISO_DATE.test(v)), marker: () => '<ts>' },
  { key: k => k === 'durationMs', value: v => typeof v === 'number', marker: () => '<ms>' },
  // superAgent.ts save(): a random id per save, the same in both files; checked below.
  { key: k => k === 'write' || k === 'issuesWrite', value: v => typeof v === 'string', marker: () => '<save>' },
  // superAgent.ts legacyStamp(): a hash over super.json's "issues", whose times differ per run; checked below.
  { key: k => k === 'legacy', value: v => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v), marker: () => '<stamp>' },
  { key: k => k === 'id' || /Id$/.test(k), value: v => typeof v === 'string' && RANDOM_ID.test(v), marker: (v, ids) => ids.id((v as string).toLowerCase()) },
];

/** The run's folders as $FILES, $DATA, $HOME, $RUN and $REPO, and any loopback port as $PORT. */
function placeholders(text: string, t: Target): string {
  let out = text;
  for (const [literal, placeholder] of [...t.placeholders()].sort((a, b) => b[0].length - a[0].length)) if (literal) out = out.split(literal).join(placeholder);
  return out.replace(/\b(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}\b/g, '$1:$PORT');
}

/** A data file's text with only the masks applied (and ids, secrets, UUIDs labelled by normalise.ts). */
function maskText(text: string, ids: Normaliser): string {
  const masked = text.replace(PAIR, (whole, key: string, raw: string) => {
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return whole; }
    const mask = MASKS.find(m => m.key(key) && m.value(value));
    return mask ? `"${key}":"${mask.marker(value, ids)}"` : whole;
  });
  return ids.string(masked);
}

/** Every file under `root`, as sorted paths relative to it with forward slashes. */
function filesUnder(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...filesUnder(root, child));
    else if (entry.isFile()) out.push(child);
  }
  return out.sort();
}

type Files = Map<string, string>;

/** A data folder's files, masked: what a byte check compares. Rust's own and the files NOT_COMPARED are left out. */
function readFiles(dir: string, ids: Normaliser, paths: (text: string) => string): Files {
  const files: Files = new Map();
  for (const rel of filesUnder(dir)) {
    if (RUST_OWN.has(rel) || NOT_COMPARED.some(n => n.match(rel))) continue;
    const bytes = fs.readFileSync(path.join(dir, rel));
    const text = bytes.toString('utf8');
    files.set(rel, Buffer.from(text, 'utf8').equals(bytes) ? maskText(paths(text), ids) : `<binary sha256:${createHash('sha256').update(bytes).digest('hex')}>`);
  }
  return files;
}

/** The save id and the legacy stamp, masked in the byte check, are what superAgent.ts save() writes. */
function issueStamps(dir: string): string[] {
  const issuesFile = path.join(dir, 'issues.json');
  const superFile = path.join(dir, 'super.json');
  if (!fs.existsSync(issuesFile) || !fs.existsSync(superFile)) return [];
  const issues = JSON.parse(fs.readFileSync(issuesFile, 'utf8')) as { write?: unknown; legacy?: unknown };
  const stored = JSON.parse(fs.readFileSync(superFile, 'utf8')) as { issuesWrite?: unknown; issues?: unknown };
  const wrong: string[] = [];
  if (issues.write !== stored.issuesWrite) wrong.push(`issues.json "write" ${JSON.stringify(issues.write)} is not super.json's "issuesWrite" ${JSON.stringify(stored.issuesWrite)}`);
  const stamp = createHash('sha256').update(JSON.stringify(stored.issues ?? [])).digest('hex').slice(0, 16);
  if (issues.legacy !== stamp) wrong.push(`issues.json "legacy" ${JSON.stringify(issues.legacy)} is not the stamp of super.json's "issues" (${stamp})`);
  return wrong;
}

// ---- reads ---------------------------------------------------------------------------------------

/** Times and clock times in prose (a check-back's "around 18:26") that no key marks. */
function clockTimes(value: unknown): unknown {
  if (typeof value === 'string') return ISO_DATE.test(value) ? '<ts>' : value.replace(/\b([01]\d|2[0-3]):[0-5]\d\b/g, '<hh:mm>');
  if (Array.isArray(value)) return value.map(clockTimes);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clockTimes(v)]));
  return value;
}

/**
 * Before normalising: paths and ports in every string, so one normaliser serves every server of an
 * era, and what normalise.ts leaves as it is but differs per run (the masks' durations, and a reply's
 * id of two hex halves).
 */
function placeholdersIn(value: unknown, t: Target, n: Normaliser, key?: string): unknown {
  if (key === 'durationMs' && typeof value === 'number') return '<ms>';
  if (key !== undefined && (key === 'id' || /Id$/.test(key)) && typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{8}$/i.test(value)) return n.id(value.toLowerCase());
  if (typeof value === 'string') return placeholders(value, t);
  if (Array.isArray(value)) return value.map(v => placeholdersIn(v, t, n));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [placeholders(k, t), placeholdersIn(v, t, n, k)]));
  return value;
}

/** An answer as the golden keeps it: its status and body. */
function answer(result: HttpResult): { status: number; body: unknown } {
  return { status: result.status, body: result.json ?? result.text };
}

type Reads = Map<string, unknown>;

/** What a window reads, one part per route: the state, the SuperAgent's view, each agent's entries, each channel's posts. */
async function readAll(t: Target, n: Normaliser): Promise<Reads> {
  const norm = (value: unknown) => clockTimes(n.normalise(placeholdersIn(value, t, n)));
  const get = async (route: string) => {
    const result = await t.http('GET', route);
    return result.status === 200 ? result.json : answer(result);
  };
  const reads: Reads = new Map();
  const state = await get('/api/state');
  reads.set('state', norm(state));
  reads.set('super', norm(await get('/api/super')));
  const named = (list: unknown) => (Array.isArray(list) ? [...list] as { id: string; name: string }[] : []).sort((a, b) => a.name.localeCompare(b.name));
  for (const agent of named(state?.agents)) reads.set(`entries/${agent.name}`, norm(await get(`/api/agents/${agent.id}/entries`)));
  for (const channel of named(state?.channels)) reads.set(`posts/${channel.name}`, norm(await get(`/api/channels/${channel.id}/posts`)));
  return reads;
}

// ---- the round and the rollback ------------------------------------------------------------------

/** The scripted round: send, claim, post, check-back. Every answer is kept, refusals included. */
async function round(t: Target, n: Normaliser): Promise<unknown> {
  const state = await t.api.state() as { agents: { id: string; name: string; status: string }[]; channels: { id: string }[] };
  const dee = state.agents.find(a => a.name === 'Dee');
  assert.ok(dee, 'every home has Dee (antigravity)');
  assert.equal(state.channels.length, 1);
  const prompt = 'Please pick up the API docs.';
  const answers: Record<string, unknown> = {};
  answers.send = answer(await t.http('POST', `/api/agents/${dee.id}/messages`, { text: prompt }));
  const turn = await t.engines.nextTurn({ text: prompt });
  assert.ok(turn.token, "Dee's turn has its MCP token");
  // Only the agent's bearer token, as its MCP server calls: the user key cannot stand in for it.
  const tool = async (name: string, args: Record<string, unknown>) => answer(await t.http('POST', '/api/comms', { tool: name, args }, { 'x-podcode-user': '', Authorization: `Bearer ${turn.token}` }));
  answers.claim = await tool('claim_issue', { issue_id: 'API-1' });
  answers.post = answer(await t.http('POST', `/api/channels/${state.channels[0].id}/posts`, { text: 'The API docs are under way.' }));
  answers.checkback = await tool('schedule_checkback', { in: '10m', note: 'Check the docs build.' });
  await turn.complete('Claimed API-1.');
  await settled(t, dee.id);
  return clockTimes(n.normalise(placeholdersIn(answers, t, n)));
}

/** Waits for an agent's turn to end and the server's own writes to settle. */
async function settled(t: Target, agentId: string): Promise<void> {
  const until = Date.now() + 20_000;
  for (;;) {
    const agent = (await t.api.state() as { agents: { id: string; status: string }[] }).agents.find(a => a.id === agentId);
    if (agent && agent.status !== 'working') break;
    if (Date.now() > until) assert.fail(`The turn of ${agentId} did not settle within 20 s`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  await t.idle();
}

/**
 * After the rollback, core=ts tells the claim's holder it still holds API-1 (manager.ts, at start):
 * that turn is driven to its end, so the rollback point is the same in every run.
 */
async function resumed(t: Target): Promise<void> {
  const turn = await t.engines.nextTurn({ engine: 'agy' });
  await turn.complete('Still on API-1.');
  const dee = (await t.api.state() as { agents: { id: string; name: string }[] }).agents.find(a => a.name === 'Dee');
  assert.ok(dee);
  await settled(t, dee.id);
}

/** start() under a given core: the environment is what the harness reads, so it is set for the start only. */
async function startUnder(core: 'ts' | 'rust', options: StartOptions): Promise<Target> {
  const before = process.env.PODCODE_CONTRACT_CORE;
  process.env.PODCODE_CONTRACT_CORE = core;
  try {
    return await start(options);
  } finally {
    if (before === undefined) delete process.env.PODCODE_CONTRACT_CORE;
    else process.env.PODCODE_CONTRACT_CORE = before;
  }
}

/** Stops a server and keeps its run folder, to start another on its data. */
async function stopKeeping(t: Target): Promise<void> {
  const before = process.env.PODCODE_CONTRACT_KEEP;
  process.env.PODCODE_CONTRACT_KEEP = '1';
  try {
    await t.stop();
  } finally {
    if (before === undefined) delete process.env.PODCODE_CONTRACT_KEEP;
    else process.env.PODCODE_CONTRACT_KEEP = before;
  }
}

/**
 * Copies `src`, in the stopped run `from`, to `dst` in the new run `to`, with every path into the old
 * run moved to the new one (as seedHome does for $DATA and $FILES). The real form (/private/var on
 * macOS) goes first: it is the longer, and holds the other.
 */
function copyRun(from: string, to: string, src: string, dst: string): void {
  const forms = (dir: string) => [...new Set([fs.realpathSync(dir), dir])];
  const fromForms = forms(from);
  const toForms = forms(to);
  const move = (text: string) => {
    let out = text;
    fromForms.forEach((form, i) => { out = out.split(form).join(toForms[Math.min(i, toForms.length - 1)]); });
    return out;
  };
  if (!fs.existsSync(src)) return;
  // Folders and modes as they were: a project's folder is empty, and the push guard's hooks run.
  fs.cpSync(src, dst, { recursive: true });
  for (const rel of filesUnder(dst)) {
    const file = path.join(dst, rel);
    const bytes = fs.readFileSync(file);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) continue;
    const moved = move(text);
    if (moved !== text) fs.writeFileSync(file, moved);
  }
}

/**
 * The rollback: the server stops, its data folder and project folders go into a new run, rust.json's
 * "core" (where there is one) goes back to "ts", and a core=ts server starts on it.
 */
async function rollback(t: Target): Promise<Target> {
  await stopKeeping(t);
  try {
    return await startUnder('ts', {
      env: AT_NOON,
      seed: (data, run) => {
        copyRun(t.run, run, t.home, data);
        copyRun(t.run, run, path.join(t.run, 'files'), path.join(run, 'files'));
        const switches = path.join(data, 'rust.json');
        if (fs.existsSync(switches)) fs.writeFileSync(switches, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(switches, 'utf8')), core: 'ts' })}\n`);
      },
    });
  } finally {
    if (process.env.PODCODE_CONTRACT_KEEP !== '1') fs.rmSync(t.run, { recursive: true, force: true });
  }
}

// ---- the golden ----------------------------------------------------------------------------------

/** What changed from one point to the next: parts or files with their new value, and those gone. */
interface Delta { changed: Record<string, unknown>; removed: string[] }
interface StageGolden { answers?: unknown; reads: Delta; files: Delta }
interface Golden { era: Era; core: 'ts'; stages: Record<Stage, StageGolden> }

const goldenFile = (era: Era) => path.join(GOLDEN_DIR, 'homesCore', `${era}.json`);

function delta(before: Map<string, unknown>, after: Map<string, unknown>): Delta {
  const changed: Record<string, unknown> = {};
  for (const [key, value] of after) if (!before.has(key) || JSON.stringify(before.get(key)) !== JSON.stringify(value)) changed[key] = value;
  return { changed, removed: [...before.keys()].filter(key => !after.has(key)).sort() };
}

function applyDelta<T>(before: Map<string, T>, d: Delta, decode: (value: unknown) => T): Map<string, T> {
  const after = new Map(before);
  for (const key of d.removed) after.delete(key);
  for (const [key, value] of Object.entries(d.changed)) after.set(key, decode(value));
  return new Map([...after].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Files are kept as lines, so a golden diff and a failure both point at a line. */
const asLines = (files: Files) => new Map([...files].map(([rel, text]) => [rel, text.split('\n')] as const));
const fromLines = (value: unknown) => (value as string[]).join('\n');

/** The committed home, masked as a run's data folder is: what the boot point's files are a change from. */
function homeFiles(era: Era, ids: Normaliser): Files {
  return readFiles(path.join(HOMES_DIR, era), ids, text => text);
}

// ---- the checks ----------------------------------------------------------------------------------

/** Where two texts first differ: the line, and a stretch around it from each side. */
function firstDifference(expected: string, actual: string): string {
  const e = expected.split('\n');
  const a = actual.split('\n');
  let line = 0;
  while (line < Math.max(e.length, a.length) && e[line] === a[line]) line++;
  const el = e[line] ?? '<no line>';
  const al = a[line] ?? '<no line>';
  let col = 0;
  while (col < Math.min(el.length, al.length) && el[col] === al[col]) col++;
  const from = Math.max(0, col - 60);
  return `line ${line + 1}, column ${col + 1}:\n      core=ts:   ${JSON.stringify(el.slice(from, col + 100))}\n      core=${CORE}: ${JSON.stringify(al.slice(from, col + 100))}`;
}

function checkReads(expected: Reads, actual: Reads, where: string): void {
  const found: string[] = [];
  for (const part of [...new Set([...expected.keys(), ...actual.keys()])].sort()) {
    if (!actual.has(part)) found.push(`${part}: not read`);
    else if (!expected.has(part)) found.push(`${part}: read, but core=ts has no such part`);
    else found.push(...differences(expected.get(part), actual.get(part), part));
  }
  if (found.length) assert.fail(`${where}: the reads differ from core=ts at\n  ${found.slice(0, 40).join('\n  ')}`);
}

function checkBytes(expected: Files, actual: Files, stamps: string[], where: string): void {
  const found: string[] = [...stamps];
  for (const [rel, text] of expected) {
    const got = actual.get(rel);
    if (got === undefined) found.push(`${rel}: missing (core=ts writes it)`);
    else if (got !== text) found.push(`${rel}: differs at ${firstDifference(text, got)}`);
  }
  if (found.length) assert.fail(`${where}: the data folder differs from core=ts:\n  ${found.slice(0, 30).join('\n  ')}`);
}

function checkRule3(expected: Files, actual: Files, where: string): void {
  const found: string[] = [];
  for (const rel of actual.keys()) if (!expected.has(rel)) found.push(`${rel}: a file core=ts does not write`);
  for (const rel of FIXED_KEYS) {
    const [e, a] = [expected.get(rel), actual.get(rel)];
    if (e === undefined || a === undefined) continue;
    let keys: string[];
    try {
      const known = new Set(Object.keys(JSON.parse(e) as object));
      keys = Object.keys(JSON.parse(a) as object).filter(key => !known.has(key));
    } catch (err) {
      found.push(`${rel}: not JSON (${(err as Error).message})`);
      continue;
    }
    if (keys.length) found.push(`${rel}: top-level ${keys.map(k => JSON.stringify(k)).join(', ')}, which core=ts does not write`);
  }
  if (found.length) assert.fail(`${where}: new in a format TypeScript owns (PLAN.md §4.5 rule 3; a rollback would drop it):\n  ${found.join('\n  ')}`);
}

// ---- the tests -----------------------------------------------------------------------------------

const skip = targetKind() === 'url' ? 'a url target cannot be seeded' : false;

/**
 * The homes keep quiet hours (22:00 to 07:00), which hold PodCode's own turns, the rollback's "still
 * holds" notice included, so the goldens held only at the time of day they were recorded. Every
 * server of this file starts its clock at the next local noon (PODCODE_CONTRACT_CLOCK_MS, ACH-441).
 */
const AT_NOON = (() => {
  const now = new Date();
  const noon = new Date(now);
  noon.setHours(12, 0, 0, 0);
  if (noon.getTime() < now.getTime()) noon.setDate(noon.getDate() + 1);
  return { PODCODE_CONTRACT_CLOCK_MS: String(noon.getTime() - now.getTime()) };
})();

for (const era of ERAS) {
  test(`home ${era}: boot, a round and a rollback to core=ts under core=${CORE} write what core=ts writes`, { skip }, async (tc: TestContext) => {
    if (RECORD && targetKind() !== 'ts') throw new Error('Goldens are recorded from the TS server: set PODCODE_CONTRACT_TARGET=ts with PODCODE_CONTRACT_RECORD=1.');
    if (RECORD && CORE !== 'ts') throw new Error('The homesCore goldens are core=ts: record them without PODCODE_CONTRACT_CORE=rust.');
    const golden: Golden | null = RECORD ? null : JSON.parse(fs.readFileSync(goldenFile(era), 'utf8')) as Golden;
    if (!RECORD) assert.ok(golden, `No golden for ${era}: record it with npm run contract:record.`);
    const recorded = { era, core: 'ts', stages: {} } as Golden;
    // One normaliser each for reads and files, across every server of the era, so a label means the same id throughout.
    const readIds = new Normaliser({ keep: ['avatar'] });
    const fileIds = new Normaliser();
    let expectedReads: Reads = new Map();
    let expectedFiles: Files = homeFiles(era, fileIds);
    let previousReads: Reads = new Map();
    let previousFiles: Files = expectedFiles;

    const noEngines = enginesMissing();
    const check = (name: string, fn: () => void) => tc.test(name, { todo: gap(name) }, fn);

    let t: Target | null = await start({ seed: seedHome(era), env: AT_NOON });
    try {
      for (const stage of STAGES) {
        if (stage !== 'boot' && noEngines) {
          await tc.test(`${stage}: needs a turn`, { skip: noEngines }, () => {});
          continue;
        }
        let answers: unknown;
        if (stage === 'round') answers = await round(t!, readIds);
        if (stage === 'rollback') {
          const from = t!;
          t = null;
          t = await rollback(from);
          await resumed(t);
        }
        const current: Target = t!;
        await current.idle();
        const reads = await readAll(current, readIds);
        const files = readFiles(current.home, fileIds, text => placeholders(text, current));
        const stamps = issueStamps(current.home);

        if (RECORD) {
          recorded.stages[stage] = { ...(answers === undefined ? {} : { answers }), reads: delta(previousReads, reads), files: delta(asLines(previousFiles), asLines(files)) };
          assert.deepEqual(stamps, [], `${stage}: core=ts's own issues stamps`);
        } else {
          const want = golden!.stages[stage];
          expectedReads = applyDelta(expectedReads, want.reads, value => value);
          expectedFiles = applyDelta(expectedFiles, want.files, fromLines);
          const where = `${era} ${stage}`;
          if (answers !== undefined) {
            await check(`${stage}: the round's answers`, () => {
              const found = differences(want.answers, answers);
              if (found.length) assert.fail(`${where}: the answers differ from core=ts at\n  ${found.join('\n  ')}`);
            });
          }
          await check(`${stage}: reads`, () => checkReads(expectedReads, reads, where));
          await check(`${stage}: data folder bytes`, () => checkBytes(expectedFiles, files, stamps, where));
          await check(`${stage}: no new files or top-level keys (PLAN.md §4.5 rule 3)`, () => checkRule3(expectedFiles, files, where));
        }
        previousReads = reads;
        previousFiles = files;
      }
      if (RECORD) {
        fs.mkdirSync(path.dirname(goldenFile(era)), { recursive: true });
        fs.writeFileSync(goldenFile(era), `${JSON.stringify(recorded, null, 1)}\n`);
      }
    } finally {
      await t?.stop();
    }
  });
}
