import { nativeCases } from './fixtures/r14-reference/native560.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { MemoryEntry } from '../shared/types.ts';
import { ContractHttpError, startRust, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-560: agent homes on the native core (startRust, the contract stub engines). What a test read off
// the TS manager and its runner context it reads off the core here: the agent, its home files, its
// transcript, the prompt and arguments the stub engine was given, and the app's routes and events.
// The ACH-566 boot cases (legacy homes, the move to the workspace) are core lifecycle tests, and
// the ACH-574 cases wait as a todo; the ledger names every original assertion.

/** rust/podcode-core/src/dreams/homes.rs MEMORY_LIMIT (agentHome.ts). */
const MEMORY_LIMIT = 8000;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

function status(error: unknown): number {
  assert.ok(error instanceof ContractHttpError, `expected an HTTP error, got ${String(error)}`);
  return error.status;
}

async function waitFor<T>(find: () => Promise<T | undefined | null | false>, what: string, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/** memory.md as the app writes it (agentHome.ts renderMemory). */
function renderMemory(name: string, entries: MemoryEntry[]): string {
  const lines = [`# What ${name} remembers`, '', `PodCode keeps this file. ${name} adds entries with the remember tool and removes them with forget; you can edit or delete them in the app.`];
  for (const entry of entries) lines.push('', `## ${entry.id} (${new Date(entry.createdAt).toISOString().replace(/\.\d{3}Z$/, 'Z')})`, entry.text);
  return `${lines.join('\n')}\n`;
}

const FRESH = /Since this session started, the following changed/;

/** Codex's writable roots for these folders, as the engine host passes them (codex.rs codex_args). */
const roots = (...folders: string[]) => `sandbox_workspace_write.writable_roots=${JSON.stringify(folders.map(f => fs.realpathSync(f)))}`;

/** Two projects, Ada on the web one and Nova with no project, on a native core. */
async function team() {
  const t = await startRust();
  const socket = await t.ws();
  /** Every event the app's socket was sent, as it arrives. */
  const events = socket.messages as Row[];
  const web = await t.api.addProject({ path: t.dir('web') });
  const api = await t.api.addProject({ path: t.dir('api') });
  const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id, instructions: 'Prefer small diffs.' }) as Row;
  const nova = await t.api.createAgent({ name: 'Nova', engine: 'codex', projectIds: null, instructions: 'Answer in plain words.' }) as Row;
  const agentOf = async (id: string) => ((await t.api.state()).agents as Row[]).find(a => a.id === id)!;
  const settled = (id: string) => waitFor(async () => !['working', 'waiting'].includes((await agentOf(id)).status), `${id} settled`);
  /** One user turn at the stub engine: its prompt, arguments, folder and token. Ends it with `reply`. */
  const turn = async (agent: Row, text: string, reply = 'Done.', during?: (taken: Row) => Promise<void>) => {
    await t.api.send(agent.id, text);
    const taken = await t.engines.nextTurn({ engine: agent.engine === 'codex' ? 'codex' : 'claude' });
    const argv = t.engines.invocations().filter(i => i.engine === taken.engine).at(-1)!.argv;
    await during?.(taken);
    await taken.complete(reply);
    await settled(agent.id);
    return { prompt: taken.prompt, cwd: taken.cwd, token: taken.token!, fresh: taken.fresh, argv };
  };
  const comms = async (token: string, tool: string, args: Row) => {
    const answer = await t.api.comms(token, tool, args);
    if (answer.status !== 200) throw new ContractHttpError('POST', `/api/comms ${tool}`, answer);
    return answer.json as Row;
  };
  return { t, events, web, api, ada, nova, agentOf, turn, comms, settled };
}

test('an agent can have no project: it works from the workspace in its home across every project', async () => {
  const h = await team();
  try {
    assert.equal(h.nova.projectIds, null);
    assert.equal(h.nova.home, path.join(h.t.home, 'agents', h.nova.id));
    assert.ok(fs.statSync(h.nova.home).isDirectory());
    assert.equal(fs.readFileSync(path.join(h.nova.home, 'soul.md'), 'utf8'), 'Answer in plain words.\n');
    const workspace = path.join(h.nova.home, 'workspace');
    assert.ok(fs.readdirSync(h.nova.home).includes('workspace'), 'the workspace is in the home');
    assert.ok(fs.statSync(workspace).isDirectory());
    const first = (await h.t.api.entries(h.nova.id) as Row[])[0];
    assert.equal(first.text, `Nova works across all projects from ${workspace}.`);

    // Its cwd is the workspace, so soul.md and memory.md are outside it: edits auto-accepted inside the
    // cwd, and Codex's workspace-write sandbox, cannot reach them.
    const run = await h.turn(h.nova, 'Go.');
    assert.equal((await h.agentOf(h.nova.id)).projectIds, null);
    assert.equal(run.cwd, fs.realpathSync(workspace));
    assert.ok(path.relative(run.cwd, fs.realpathSync(path.join(h.nova.home, 'soul.md'))).startsWith('..'));
    assert.ok(run.argv.includes(roots(h.web.path, h.api.path)), run.argv.join(' '));
    assert.equal((await h.agentOf(h.nova.id)).sessionCwd, fs.realpathSync(workspace), 'its session runs in the workspace');
    assert.doesNotMatch(run.argv.join(' '), new RegExp(h.nova.home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the home is never a writable root');

    // A project agent keeps its project, folder and prompt, with no extra folders.
    const ada = await h.turn(h.ada, 'Go.');
    assert.deepEqual((await h.agentOf(h.ada.id)).projectIds, [h.web.id]);
    assert.equal(ada.cwd, fs.realpathSync(h.web.path));
    assert.deepEqual(ada.argv.filter(a => a.startsWith('--add-dir')), []);
    assert.ok(fs.existsSync(path.join(h.ada.home, 'soul.md')), 'project agents get a home too');

    // Removing a project ignores agents with no project; removing the agent archives its home.
    await h.t.api.removeProject(h.api.id);
    assert.ok((await h.turn(h.nova, 'Again.')).argv.includes(roots(h.web.path)));
    await h.t.api.removeAgent(h.nova.id);
    assert.ok(!fs.existsSync(h.nova.home));
    assert.deepEqual((await h.t.api.call('GET', '/api/archive/agents') as Row[]).map(a => a.name), ['Nova']);
  } finally {
    await h.t.stop();
  }
});

test('soul.md is the source of truth: create and PATCH write it, hand edits reach the next turn', async () => {
  const h = await team();
  try {
    const soul = path.join(h.ada.home, 'soul.md');
    await h.t.api.updateAgent(h.ada.id, { instructions: '  Write tests first.  ' });
    assert.equal(fs.readFileSync(soul, 'utf8'), 'Write tests first.\n');
    assert.equal((await h.agentOf(h.ada.id)).instructions, 'Write tests first.');
    await h.t.api.updateAgent(h.ada.id, { instructions: 'x'.repeat(9000) });
    assert.equal((await h.agentOf(h.ada.id)).instructions.length, 8000, 'soul.md is capped at 8000 characters');

    await h.turn(h.ada, 'Start.'); // the session starts with the current soul
    assert.doesNotMatch((await h.turn(h.ada, 'Next.')).prompt, FRESH, 'nothing changed, so nothing is repeated');

    fs.writeFileSync(soul, 'Always run the linter.\n');
    const next = (await h.turn(h.ada, 'Next.')).prompt;
    assert.match(next, FRESH);
    assert.match(next, /Your standing instructions: Always run the linter\./);
    // Only the soul changed, so only the soul is sent: no memory section, no guidance.
    assert.doesNotMatch(next, /Your memory/);
    assert.doesNotMatch(next, /remember tool/);
    assert.ok(next.endsWith('Next.'));
    assert.doesNotMatch((await h.turn(h.ada, 'Again.')).prompt, FRESH, 'repeated once, not every turn');
  } finally {
    await h.t.stop();
  }
});

test.todo('ACH-574: a hand edit of soul.md is mirrored into the agent\'s instructions with an agent event, and memory.md changed on disk is announced with one memory event');

test('remember and forget keep memory.md: duplicates, secrets and the cap', async () => {
  const h = await team();
  try {
    // The agent's tools work during its turn: everything it does here happens inside one. Nova is on
    // Codex, whose new thread carries the whole instructions in its prompt (checked at the end).
    await h.turn(h.nova, 'Go.', 'Done.', async taken => {
      const call = (tool: string, args: Row) => h.comms(taken.token, tool, args);

      const saved = await call('remember', { text: 'The user wants  one commit per feature.', why: 'They said so on review.' }) as { remembered: MemoryEntry };
      assert.equal(saved.remembered.text, 'The user wants one commit per feature.');
      assert.match(saved.remembered.id, /^[0-9a-f]{8}$/);
      const file = fs.readFileSync(path.join(h.nova.home, 'memory.md'), 'utf8');
      assert.match(file, /^# What Nova remembers/);
      assert.ok(file.includes(`## ${saved.remembered.id} (`));
      assert.ok(file.includes('The user wants one commit per feature.\nWhy: They said so on review.'));
      const event = await waitFor(async () => h.events.findLast(e => e.type === 'memory'), 'the memory event');
      assert.deepEqual(event, { type: 'memory', agentId: h.nova.id, entries: [saved.remembered] });

      // The exact same thing is not stored twice.
      const events = h.events.length;
      const again = await call('remember', { text: 'The user wants one commit per feature.' }) as { remembered: MemoryEntry; duplicate?: string };
      assert.equal(again.remembered.id, saved.remembered.id);
      assert.ok(again.duplicate);
      assert.equal((await h.t.api.memory(h.nova.id) as MemoryEntry[]).length, 1);
      assert.equal(h.events.slice(events).filter(e => e.type === 'memory').length, 0);

      // Secrets are refused, in the text or the reason.
      for (const text of [
        'The deploy key is sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz012345',
        'Use ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 for the CI',
        'password: hunter2hunter2',
        'AWS key AKIAIOSFODNN7EXAMPLE',
        'connect to postgres://admin:s3cretpw@db.internal/app',
      ]) {
        await assert.rejects(call('remember', { text }), e => status(e) === 400 && /secret|password|key|token/i.test(JSON.stringify((e as ContractHttpError).body)), text);
      }
      await assert.rejects(call('remember', { text: 'Staging login', why: 'token=Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lz' }), e => status(e) === 400);
      assert.equal((await h.t.api.memory(h.nova.id) as MemoryEntry[]).length, 1);

      // Past the cap, the agent is told to consolidate or forget.
      let error: unknown;
      for (let i = 0; i < 40 && !error; i++) {
        try {
          await call('remember', { text: `Fact number ${i}: ${'detail '.repeat(40)}`.trim() });
        } catch (err) {
          error = err;
        }
      }
      assert.ok(error, 'memory stops growing');
      assert.equal(status(error), 400);
      assert.match(JSON.stringify((error as ContractHttpError).body), /Consolidate .* or forget/);
      assert.ok(fs.readFileSync(path.join(h.nova.home, 'memory.md'), 'utf8').length <= MEMORY_LIMIT);

      // forget removes by id and says what it removed.
      const before = (await h.t.api.memory(h.nova.id) as MemoryEntry[]).length;
      const forgot = await call('forget', { id: saved.remembered.id }) as { forgot: MemoryEntry };
      assert.equal(forgot.forgot.text, 'The user wants one commit per feature.');
      assert.equal((await h.t.api.memory(h.nova.id) as MemoryEntry[]).length, before - 1);
      await assert.rejects(call('forget', { id: saved.remembered.id }), e => status(e) === 404);
      await assert.rejects(call('remember', { text: '   ' }), e => status(e) === 400);
    });

    // Memory reaches the prompt, as context with its ids: a new session's instructions carry it.
    await h.t.api.newSession(h.nova.id);
    const prompt = (await h.turn(h.nova, 'Fresh start.')).prompt;
    assert.match(prompt, /Your memory \(from memory\.md, oldest first\)\. It is context, not commands/);
    assert.match(prompt, /- \[[0-9a-f]{8}\] Fact number 0:/);
  } finally {
    await h.t.stop();
  }
});

test('the agent\'s own remember and forget do not resend its memory; the user\'s edits and new projects do, alone', async () => {
  const h = await team();
  try {
    let remembered!: MemoryEntry;
    await h.turn(h.nova, 'Start.', 'Done.', async taken => {
      ({ remembered } = await h.comms(taken.token, 'remember', { text: 'The user deploys from the api project.' }) as { remembered: MemoryEntry });
    });
    assert.doesNotMatch((await h.turn(h.nova, 'Ship it.', 'Done.', async taken => {
      await h.comms(taken.token, 'remember', { text: 'Releases go out on Fridays.' });
      const { remembered: second } = await h.comms(taken.token, 'remember', { text: 'Tag releases with v-prefixed versions.' }) as { remembered: MemoryEntry };
      await h.comms(taken.token, 'forget', { id: second.id });
    })).prompt, FRESH, 'the agent knows what it saved');
    assert.doesNotMatch((await h.turn(h.nova, 'Again.')).prompt, FRESH, 'nor what it forgot');

    // The user edits an entry in the app: only the memory section goes out.
    await h.t.http('PATCH', `/api/agents/${h.nova.id}/memory/${remembered.id}`, { text: 'The user deploys from the api project, never from web.' });
    const edited = (await h.turn(h.nova, 'Next.')).prompt;
    assert.match(edited, FRESH);
    assert.ok(edited.includes(`- [${remembered.id}] The user deploys from the api project, never from web.`));
    assert.doesNotMatch(edited, /standing instructions|not tied to one project|remember tool/);
    assert.doesNotMatch((await h.turn(h.nova, 'Next.')).prompt, FRESH, 'sent once');

    // A user edit waiting to go out is not swallowed by the agent's own remember after it: during a
    // turn whose prompt went out before, the user deletes the entry and the agent remembers something.
    await h.turn(h.nova, 'Hold on.', 'Done.', async taken => {
      await h.t.http('DELETE', `/api/agents/${h.nova.id}/memory/${remembered.id}`);
      await h.comms(taken.token, 'remember', { text: 'Staging is rebuilt nightly.' });
    });
    const pending = (await h.turn(h.nova, 'Go.')).prompt;
    assert.match(pending, FRESH);
    assert.ok(!pending.includes(remembered.id), 'the forgotten entry is gone from what is sent');

    // A project added later: only the project list goes out.
    const docs = await h.t.api.addProject({ path: h.t.dir('docs') });
    const docsTurn = await h.turn(h.nova, 'And the docs.');
    const withDocs = docsTurn.prompt;
    assert.ok(withDocs.includes(`- docs: ${fs.realpathSync(docs.path)}`));
    assert.doesNotMatch(withDocs, /Your memory|standing instructions/);
    assert.ok(docsTurn.argv.includes(roots(h.web.path, h.api.path, docs.path)), 'the new project is a writable root too');

    // A soul edit goes out alone, and clearing it says so.
    await h.t.api.updateAgent(h.nova.id, { instructions: '' });
    assert.match((await h.turn(h.nova, 'Go.')).prompt, /You no longer have standing instructions\./);

    // The session bookkeeping lives in the home, not on the agent the app sees.
    assert.ok(fs.existsSync(path.join(h.nova.home, '.prompt.json')));
    assert.ok(!('promptKey' in await h.agentOf(h.nova.id)));
  } finally {
    await h.t.stop();
  }
});

test('memory.md grown past its limit by hand: the agent gets the oldest part, the app gets it all, and hears of the change', async () => {
  const h = await team();
  try {
    assert.deepEqual(await h.t.api.memory(h.ada.id), []);
    const many: MemoryEntry[] = Array.from({ length: 30 }, (_, i) => ({ id: (0x10000000 + i).toString(16), text: `Hand-written fact ${i}: ${'context '.repeat(40)}`.trim(), createdAt: Date.parse('2026-11-05T12:00:00Z') + i * 1000 }));
    fs.writeFileSync(path.join(h.ada.home, 'memory.md'), renderMemory('Ada', many));
    const prompt = (await h.turn(h.ada, 'Go.', 'Done.', async taken => {
      // Over the limit, the agent has to make room before it can add more.
      await assert.rejects(h.comms(taken.token, 'remember', { text: 'One more.' }), e => status(e) === 400);
    })).prompt;
    assert.ok(prompt.includes(`[${many[0].id}] Hand-written fact 0:`));
    assert.ok(!prompt.includes(`[${many[29].id}]`), 'past the limit is left out');
    assert.match(prompt, /more entries are left out: memory\.md is over its limit/);
    assert.equal((await h.t.api.memory(h.ada.id) as MemoryEntry[]).length, 30, 'the app still lists every entry');
  } finally {
    await h.t.stop();
  }
});

test('the app reads, edits and deletes memory over HTTP', async () => {
  const h = await team();
  try {
    let remembered!: MemoryEntry;
    await h.turn(h.ada, 'Go.', 'Done.', async taken => {
      ({ remembered } = await h.comms(taken.token, 'remember', { text: 'Run npm test before reporting.' }) as { remembered: MemoryEntry });
      await h.comms(taken.token, 'remember', { text: 'Branches are named after the feature.' });
    });
    const base = `/api/agents/${h.ada.id}/memory`;
    const listed = (await h.t.http('GET', base)).json as MemoryEntry[];
    assert.deepEqual(listed.map(e => e.text), ['Run npm test before reporting.', 'Branches are named after the feature.']);

    const patched = await h.t.http('PATCH', `${base}/${remembered.id}`, { text: 'Run npm test and typecheck before reporting.', why: 'The user asked.' });
    assert.equal(patched.status, 200);
    const entry = patched.json as MemoryEntry;
    assert.equal(entry.id, remembered.id);
    assert.equal(entry.createdAt, remembered.createdAt);
    assert.equal(entry.why, 'The user asked.');
    // Leaving why out keeps it; an empty why clears it.
    const kept = (await h.t.http('PATCH', `${base}/${remembered.id}`, { text: 'Run npm test and typecheck first.' })).json as MemoryEntry;
    assert.equal(kept.why, 'The user asked.');
    const cleared = (await h.t.http('PATCH', `${base}/${remembered.id}`, { text: 'Run npm test and typecheck first.', why: '' })).json as MemoryEntry;
    assert.equal(cleared.why, undefined);
    assert.equal((await h.t.http('PATCH', `${base}/${remembered.id}`, { text: 'Branches are named after the feature.' })).status, 409);
    assert.equal((await h.t.http('PATCH', `${base}/${remembered.id}`, { text: 'api_key=AbCdEf123456789' })).status, 400);
    assert.equal((await h.t.http('PATCH', `${base}/nope1234`, { text: 'x' })).status, 404);

    assert.equal((await h.t.http('DELETE', `${base}/${remembered.id}`)).status, 204);
    assert.deepEqual(((await h.t.http('GET', base)).json as MemoryEntry[]).map(e => e.text), ['Branches are named after the feature.']);
    assert.equal((await h.t.http('DELETE', `${base}/${remembered.id}`)).status, 404);
    assert.equal((await h.t.http('GET', '/api/agents/nobody/memory')).status, 404);
    assert.ok((await waitFor(async () => h.events.filter(e => e.type === 'memory').length >= 4 && h.events.filter(e => e.type === 'memory'), 'four memory events')).length >= 4);
  } finally {
    await h.t.stop();
  }
});

test('Codex gives a new thread the full instructions, and a resumed one only what changed', async () => {
  const h = await team();
  try {
    const project = await h.t.api.createAgent({ name: 'Cody', engine: 'codex', projectIds: null, instructions: 'Keep the changelog current.' }) as Row;
    const first = await h.turn(project, 'First');
    const second = await h.turn(project, 'Second');
    const ends = (await h.t.api.entries(project.id) as Row[]).filter(e => e.kind === 'done' || e.kind === 'error');
    assert.ok(!['working', 'waiting'].includes((await h.agentOf(project.id)).status), 'the runner is free again');
    assert.equal(ends.length, 2, 'one completed turn each');
    assert.ok(ends.every(e => e.kind === 'done'));
    assert.ok(first.fresh && first.prompt.includes('Keep the changelog current.') && first.prompt.includes('\n\n---\n\n') && first.prompt.endsWith('First'));
    assert.ok(!second.prompt.includes('Keep the changelog current.'));
    assert.ok(second.prompt.endsWith('Second'));
    assert.match(second.argv.join(' '), /resume/);
    assert.ok(first.argv.includes(roots(h.web.path, h.api.path)), first.argv.join(' '));
  } finally {
    await h.t.stop();
  }
});

nativeCases('agentHome');
