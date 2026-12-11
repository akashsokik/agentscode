import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { MemoryEntry, ProfileEntry, UserProfile } from '../shared/types.ts';
import { HttpError } from '../server/errors.ts';
import { profileCountsText, undoState } from '../web/dreams.ts';
import { ContractHttpError, startRust, type Target } from './contract/target.ts';
import { renderProfile } from './contract/reference/formats.ts';
import { harness, projectDir, settle } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// R14-E4 (ACH-531): the backend cases run on the native core. What a test read off a fake runner's
// context it reads off the stand-in engine the core started: the instructions at the head of a Codex
// agent's first prompt, and the text of each later prompt. The file format, the store, sameFact, the
// edit guard and the dream cases are Rust tests now (rust/podcode-core/tests/r14_e4_parity.rs,
// user_profile_*); tests/fixtures/r14-reference/e4-ledger.json maps each one.

function status(error: unknown): number {
  assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
  return error.status;
}
/** The status a native call was refused with. */
const refused = (code: number, message?: RegExp) => (error: unknown) => {
  assert.ok(error instanceof ContractHttpError, `expected a refused call, got ${String(error)}`);
  return error.status === code && (!message || message.test(JSON.stringify(error.body)));
};

const fresh = /Since this session started, the following changed/;

// ---- agents and the prompt ---------------------------------------------------------------------

type Turn = Awaited<ReturnType<Target['engines']['nextTurn']>>;

/** Ada (Claude, in a project) and Nova (Codex, in none) on a native core, each in its first turn. */
async function team(seed?: (home: string) => void) {
  const t = await startRust({ seed });
  const web = await t.api.addProject({ path: t.dir('web') });
  const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id, autonomy: 'full' });
  const nova = await t.api.createAgent({ name: 'Nova', engine: 'codex', projectId: null, autonomy: 'full' });
  const open = new Map<string, Turn>();
  /** The agent's next turn for `text` (its last one ended first): what the core sent its engine. */
  const next = async (agentId: string, text: string): Promise<Turn> => {
    const last = open.get(agentId);
    if (last) { await last.complete(); await t.idle(); }
    await t.api.send(agentId, text);
    const turn = await t.engines.nextTurn({ text });
    open.set(agentId, turn);
    return turn;
  };
  const prompt = async (agentId: string, text: string) => (await next(agentId, text)).prompt;
  await next(ada.id, 'Go, Ada.');
  const novaFirst = await prompt(nova.id, 'Go, Nova.');
  /** A tool call from the agent's open turn. */
  const call = async (agentId: string, tool: string, args: Record<string, unknown>): Promise<unknown> => {
    const result = await t.api.comms(open.get(agentId)!.token!, tool, args);
    if (result.status < 200 || result.status >= 300) throw new ContractHttpError('POST', `/api/comms ${tool}`, result);
    return result.json;
  };
  const profile = async () => (await t.http('GET', '/api/profile')).json as UserProfile;
  const home = (agentId: string) => path.join(t.home, 'agents', agentId);
  return { t, ada, nova, next, prompt, call, profile, home, novaFirst, userMd: path.join(t.home, 'user.md') };
}

test('an empty profile adds nothing to the prompt and sends no refresh, even to a session from before it existed', async () => {
  const s = await team();
  try {
    assert.doesNotMatch(s.novaFirst, /What you know about the user/);
    // A session from before the profile existed has no key for it.
    const seenFile = path.join(s.home(s.nova.id), '.prompt.json');
    const seen = JSON.parse(fs.readFileSync(seenFile, 'utf8')) as Record<string, string>;
    assert.ok('user' in seen, 'the session keeps a key for the profile');
    delete seen.user;
    fs.writeFileSync(seenFile, JSON.stringify(seen));
    assert.doesNotMatch(await s.prompt(s.nova.id, 'Hi.'), fresh);
    assert.equal((await s.profile()).entries.length, 0);
  } finally {
    await s.t.stop();
  }
});

test('remember scope "user" writes user.md; every other agent gets it on its next turn, the writer already knows', async () => {
  const s = await team();
  try {
    const events = await s.t.ws();
    const saved = await s.call(s.ada.id, 'remember', { text: 'The user wants no emojis anywhere.', why: 'They said so.', scope: 'user' }) as { remembered: ProfileEntry; scope: string };
    assert.equal(saved.scope, 'user');
    assert.equal(saved.remembered.from, 'Ada');
    assert.equal(saved.remembered.agentId, s.ada.id);
    const file = fs.readFileSync(s.userMd, 'utf8');
    assert.ok(file.includes(`## ${saved.remembered.id} (`));
    assert.ok(file.includes('The user wants no emojis anywhere.\nWhy: They said so.\nFrom: Ada'));
    assert.ok(!fs.existsSync(path.join(s.home(s.ada.id), 'memory.md')), 'not in Ada\'s own memory');
    await s.t.idle();
    const event = events.messages.findLast(e => e?.type === 'profile');
    assert.deepEqual(event?.profile.entries, [saved.remembered]);

    assert.doesNotMatch(await s.prompt(s.ada.id, 'Next, Ada.'), fresh, 'Ada knows what it saved');
    const nova = await s.prompt(s.nova.id, 'Next, Nova.');
    assert.match(nova, fresh);
    assert.ok(nova.includes('What you know about the user'));
    assert.ok(nova.includes(`- [${saved.remembered.id}] The user wants no emojis anywhere. (why: They said so.)`));
    assert.doesNotMatch(nova, /Your memory|standing instructions/, 'only the profile goes out');
    assert.doesNotMatch(await s.prompt(s.nova.id, 'Again, Nova.'), fresh, 'sent once');
    // A new session starts with it: the instructions at the head of another Codex agent's first prompt.
    const cy = await s.t.api.createAgent({ name: 'Cy', engine: 'codex', projectId: null, autonomy: 'full' });
    assert.ok((await s.prompt(cy.id, 'Go, Cy.')).includes('The user wants no emojis anywhere.'), 'and a new session starts with it');

    // The same thing again adds nothing; a secret is refused.
    const again = await s.call(s.nova.id, 'remember', { text: 'The user wants no emojis anywhere.', scope: 'user' }) as { duplicate?: string };
    assert.match(again.duplicate!, /already says/);
    await assert.rejects(s.call(s.nova.id, 'remember', { text: 'Deploy key: sk-ant-abcdefghijklmnopqrstuvwxyz012345', scope: 'user' }), refused(400));
  } finally {
    await s.t.stop();
  }
});

test('an agent forgets only the profile entries it saved; scope keeps profile and memory ids apart', async () => {
  const s = await team();
  try {
    const { remembered } = await s.call(s.ada.id, 'remember', { text: 'The user prefers dropdowns to tabs.', scope: 'user' }) as { remembered: ProfileEntry };
    await assert.rejects(s.call(s.nova.id, 'forget', { id: remembered.id, scope: 'user' }), refused(403));
    await assert.rejects(s.call(s.ada.id, 'forget', { id: remembered.id }), refused(404), 'scope agent looks only in memory');
    await s.prompt(s.nova.id, 'Catch up.');
    const forgot = await s.call(s.ada.id, 'forget', { id: remembered.id, scope: 'user' }) as { forgot: ProfileEntry };
    assert.equal(forgot.forgot.id, remembered.id);
    assert.equal((await s.profile()).entries.length, 0);
    assert.match(await s.prompt(s.nova.id, 'Next, Nova.'), /The user profile \(user\.md\) is now empty\./);
    assert.doesNotMatch(await s.prompt(s.ada.id, 'Next, Ada.'), fresh);
  } finally {
    await s.t.stop();
  }
});

// The native core gives the agents a hand edit, but tells the app nothing (no "profile" event when
// it finds user.md changed; manager.ts does that where it reads the profile for a prompt). Reported
// as a runtime gap (e4-ledger.json runtimeGaps), so the whole case stays on the TypeScript reference
// and the agents' half also runs natively.
test('a hand edit of user.md reaches the agents and the app', async () => {
  const t = await referenceTeam();
  t.manager.profileView();
  fs.writeFileSync(t.userMd, renderProfile([{ id: 'abcd1234', text: 'Prefers British spelling.', createdAt: Date.parse('2026-11-09T10:00:00Z') }]));
  const next = t.novaRunner.ctx.preparePrompt!('Next.');
  assert.ok(next.includes('- [abcd1234] Prefers British spelling.'));
  assert.ok(t.events.some(e => e.type === 'profile' && e.profile.entries.some(p => p.id === 'abcd1234')));
});

test('a hand edit of user.md reaches the agents on the native core', async () => {
  const s = await team();
  try {
    await s.profile();
    fs.writeFileSync(s.userMd, renderProfile([{ id: 'abcd1234', text: 'Prefers British spelling.', createdAt: Date.parse('2026-11-09T10:00:00Z') }]));
    assert.ok((await s.prompt(s.nova.id, 'Next.')).includes('- [abcd1234] Prefers British spelling.'));
    assert.deepEqual((await s.profile()).entries.map(e => e.id), ['abcd1234'], 'and the app reads it when it asks');
  } finally {
    await s.t.stop();
  }
});

// ---- dreams ------------------------------------------------------------------------------------
//
// "a dream adds what the user said outright, proposes what it inferred, and refuses what a peer said",
// "a reversal the user says outright is added, not refused as what the profile already says" and
// "undoing a dream removes what it added about the user and its proposals, but keeps what the user
// edited or added since" drove server/dream.ts with a fake engine. They are Rust tests on the native
// dream code now, with the same session, replies and expected values: r14_e4_parity.rs
// user_profile_a_dream_adds_proposes_and_refuses, user_profile_a_reversal_said_outright_is_added and
// user_profile_undoing_a_dream_keeps_what_the_user_edited_or_added_since.

// ---- promotion -----------------------------------------------------------------------------------
//
// Kept on the TypeScript reference: the native core never offers a promotion (nothing there calls
// find_promotions, where manager.ts promotes after a dream that changed memory). Reported as a
// runtime gap (e4-ledger.json runtimeGaps). The finder itself is a Rust test
// (user_profile_what_two_agents_both_remember_is_proposed_once), and accepting a promotion is native
// below.

async function referenceTeam() {
  const h = harness();
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const nova = await h.manager.create({ name: 'Nova', engine: 'codex', projectId: null });
  h.manager.send(ada.id, 'Go.');
  h.manager.send(nova.id, 'Go.');
  await settle();
  const adaRunner = h.runner(ada.id);
  const novaRunner = h.runner(nova.id);
  adaRunner.ctx.instructions!();
  novaRunner.ctx.instructions!();
  const call = (runner: typeof adaRunner, tool: string, args: Record<string, unknown>) => h.manager.commsTool(runner.ctx.commsToken!, tool, args);
  return { ...h, ada, nova, adaRunner, novaRunner, call, userMd: path.join(h.store.dataDir, 'user.md') };
}

test('what two agents both remember is proposed for the profile; accepting moves it out of their memory', async () => {
  const t = await referenceTeam();
  await t.call(t.adaRunner, 'remember', { text: 'Never use emojis in any reply.' });
  await t.call(t.adaRunner, 'remember', { text: 'The web app builds with vite.' });
  await t.call(t.novaRunner, 'remember', { text: 'The user wants no emojis in replies.' });
  await t.call(t.novaRunner, 'remember', { text: 'Releases go out on Fridays.' });
  t.manager.promote();
  const [proposal, ...rest] = t.manager.profileView().proposals;
  assert.equal(rest.length, 0, 'only the shared fact');
  assert.equal(proposal.kind, 'promotion');
  assert.equal(proposal.text, 'Never use emojis in any reply.', 'worded as the shortest source');
  assert.deepEqual(proposal.sources?.map(s => s.agentName), ['Ada', 'Nova']);
  t.manager.promote();
  assert.equal(t.manager.profileView().proposals.length, 1, 'offered once');

  const view: UserProfile = t.manager.decideProfile(proposal.id, 'accept');
  assert.deepEqual(view.entries.map(e => e.text), ['Never use emojis in any reply.']);
  assert.equal(view.entries[0].from, 'Ada, Nova');
  assert.deepEqual(t.manager.memory(t.ada.id).map(e => e.text), ['The web app builds with vite.']);
  assert.deepEqual(t.manager.memory(t.nova.id).map(e => e.text), ['Releases go out on Fridays.']);
  assert.ok(t.events.some(e => e.type === 'memory' && e.agentId === t.ada.id && e.entries.length === 1));
});

test('a rejected promotion is not offered again, and agents with dreaming off take no part', async () => {
  const t = await referenceTeam();
  await t.call(t.adaRunner, 'remember', { text: 'Diagrams use only the theme greys.' });
  await t.call(t.novaRunner, 'remember', { text: 'Diagrams must use the theme greys only.' });
  t.manager.promote();
  const [proposal] = t.manager.profileView().proposals;
  t.manager.decideProfile(proposal.id, 'reject');
  t.manager.promote();
  assert.equal(t.manager.profileView().proposals.length, 0);
  assert.equal(t.manager.memory(t.ada.id).length, 1, 'rejecting leaves memory alone');
  assert.throws(() => t.manager.decideProfile(proposal.id, 'maybe'), e => status(e) === 400);

  await t.call(t.adaRunner, 'remember', { text: 'Prefers pnpm over npm.' });
  await t.call(t.novaRunner, 'remember', { text: 'The user prefers pnpm over npm.' });
  await t.manager.update(t.nova.id, { dreaming: false });
  t.manager.promote();
  assert.equal(t.manager.profileView().proposals.length, 0);
});

test('accepting a promotion on the native core adds it for both agents and moves it out of their memory', async () => {
  const s = await team();
  try {
    const memory = async (agentId: string) => (await s.t.http('GET', `/api/agents/${agentId}/memory`)).json as MemoryEntry[];
    const mine = await s.call(s.ada.id, 'remember', { text: 'Never use emojis in any reply.' }) as { remembered: MemoryEntry };
    await s.call(s.ada.id, 'remember', { text: 'The web app builds with vite.' });
    const theirs = await s.call(s.nova.id, 'remember', { text: 'The user wants no emojis in replies.' }) as { remembered: MemoryEntry };
    await s.call(s.nova.id, 'remember', { text: 'Releases go out on Fridays.' });
    // The proposal as manager.promote() writes it (ProfileStore.propose in server/userProfile.ts).
    const sources = [
      { agentId: s.ada.id, agentName: 'Ada', entryId: mine.remembered.id, text: mine.remembered.text },
      { agentId: s.nova.id, agentName: 'Nova', entryId: theirs.remembered.id, text: theirs.remembered.text },
    ];
    fs.writeFileSync(path.join(s.t.home, 'user.proposals.json'), JSON.stringify({ pending: [{ id: 'beef1234', kind: 'promotion', text: 'Never use emojis in any reply.', why: 'Ada and Nova each remembered this.', at: Date.parse('2026-11-09T10:00:00Z'), from: 'Ada, Nova', sources }], rejected: [] }));
    const [proposal] = (await s.profile()).proposals;
    assert.equal(proposal.kind, 'promotion');
    assert.deepEqual(proposal.sources?.map(source => source.agentName), ['Ada', 'Nova']);
    const events = await s.t.ws();
    const view = (await s.t.http('POST', `/api/profile/proposals/${proposal.id}`, { action: 'accept' })).json as UserProfile;
    assert.deepEqual(view.entries.map(e => e.text), ['Never use emojis in any reply.']);
    assert.equal(view.entries[0].from, 'Ada, Nova');
    assert.deepEqual((await memory(s.ada.id)).map(e => e.text), ['The web app builds with vite.']);
    assert.deepEqual((await memory(s.nova.id)).map(e => e.text), ['Releases go out on Fridays.']);
    await s.t.idle();
    assert.ok(events.messages.some(e => e?.type === 'memory' && e.agentId === s.ada.id && e.entries.length === 1));
    assert.equal((await s.t.http('POST', '/api/profile/proposals/beef1234', { action: 'maybe' })).status, 400);
  } finally {
    await s.t.stop();
  }
});

// ---- the app ---------------------------------------------------------------------------------------
//
// "the app reads, adds, edits and deletes the profile and decides proposals over HTTP" is
// tests/contract/userProfile.test.ts (the same title and assertions, against the native core). Its
// last check, which the contract test leaves out, is here.

test('an edit of the profile in the app reaches agents on their next turn', async () => {
  const s = await team();
  try {
    assert.equal((await s.t.http('POST', '/api/profile', { text: 'Prefers British spelling.' })).status, 200);
    assert.ok((await s.prompt(s.ada.id, 'Next.')).includes('Prefers British spelling.'));
  } finally {
    await s.t.stop();
  }
});

test('the memory tools carry the scope, and the guidance says when to use it', async () => {
  const s = await team();
  try {
    // The instructions are at the head of a Codex agent's first prompt.
    assert.match(s.novaFirst, /remember with scope "user"/);
    assert.match(s.novaFirst, /with scope "user" the user profile every agent shares/);
    // A memory entry still works as before, with no scope.
    const { remembered } = await s.call(s.ada.id, 'remember', { text: 'The web app builds with vite.' }) as { remembered: MemoryEntry };
    assert.ok(fs.readFileSync(path.join(s.home(s.ada.id), 'memory.md'), 'utf8').includes(remembered.id));
    await assert.rejects(s.call(s.ada.id, 'remember', { text: 'x', scope: 'team' }), refused(400));
  } finally {
    await s.t.stop();
  }
});

test('the app offers Undo for a dream that only changed the profile, and counts what it learned', () => {
  const learned = { id: 'd2', status: 'applied', ops: [], profile: [{ text: 'No emojis.', result: 'applied' as const }, { text: 'Short replies.', result: 'proposed' as const }] };
  const memory = { id: 'd1', status: 'applied', ops: [{ op: 'add', text: 'x', result: 'applied' as const }] };
  // Newest first: a profile-only dream does not block undoing an earlier memory dream, and is undoable itself.
  assert.deepEqual(undoState([learned, memory], 'd2'), { can: true });
  assert.deepEqual(undoState([learned, memory], 'd1'), { can: true });
  assert.deepEqual(undoState([{ ...learned, profile: [{ text: 'x', result: 'rejected' as const }] }], 'd2'), { can: false, why: 'It changed nothing.' });
  assert.deepEqual(undoState([{ ...learned, undoneAt: 1 }], 'd2'), { can: false, why: 'Already undone.' });
  assert.equal(profileCountsText(learned.profile), 'learned 1 about you, 1 to review');
  assert.equal(profileCountsText([]), '');
});

test('remember scope "user" is refused for what the user rejected or the profile already says, and resolves a matching proposal', async () => {
  // user.proposals.json as ProfileStore writes it: one rejected text, one proposal waiting.
  const at = Date.parse('2026-11-09T10:00:00Z');
  const s = await team(home => fs.writeFileSync(path.join(home, 'user.proposals.json'), JSON.stringify({
    pending: [{ id: 'cafe1234', kind: 'dream', text: 'Keep replies short.', at }],
    rejected: [{ text: 'Always add emojis to commit messages.', at }],
  })));
  try {
    await assert.rejects(s.call(s.ada.id, 'remember', { text: 'Add emojis to every commit message.', scope: 'user' }), refused(409, /rejected it before/));
    assert.equal((await s.t.http('POST', '/api/profile', { text: 'Never use emojis.' })).status, 200);
    await assert.rejects(s.call(s.ada.id, 'remember', { text: 'The user does not want emojis anywhere.', scope: 'user' }), refused(409, /already says it/));

    assert.equal((await s.profile()).proposals.length, 1);
    await s.call(s.ada.id, 'remember', { text: 'Keep the replies short.', scope: 'user' });
    assert.equal((await s.profile()).proposals.length, 0, 'the waiting proposal is resolved, so accepting it cannot add a near-duplicate');
  } finally {
    await s.t.stop();
  }
});
