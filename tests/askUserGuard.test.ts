import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { harness, projectDir, settle } from './helpers.ts';
import { SuperStore } from '../server/superAgent.ts';

// ACH-120 (ALL-D15): the SuperAgent decides by default. ask_user takes only an Autonomy ask-first step
// (for_action) or the one final OK on a finished look demo (look_ok with its walkthrough), and only
// one question at a time; anything else is refused with what to do instead.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const status = (e: unknown) => (e as { status?: number }).status;

async function team() {
  const h = harness();
  const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
  const sup = await h.manager.createSuper();
  const lux = await h.manager.create({ name: 'Lux', engine: 'claude', projectIds: [project.id] });
  h.manager.send(sup.id, 'Ship the new sidebar once it looks right.');
  h.manager.send(lux.id, 'Make the sidebar demo.');
  await settle();
  const call = (agentId: string, tool: string, args: Record<string, unknown>) => h.manager.commsTool(h.runner(agentId).ctx.commsToken!, tool, args);
  const asks = () => (h.manager.snapshot().super as { asks: { id: string; question: string; answeredAt?: number; lookOk?: unknown; detail?: string }[] }).asks;
  /** A walkthrough by Lux; with a screen unless `screens` is false. */
  const demo = async (screens = true) => {
    const shot = path.join(h.dir, `shot-${Math.random().toString(36).slice(2)}.png`);
    fs.writeFileSync(shot, PNG);
    const steps = screens
      ? [{ kind: 'note', title: 'What', body: 'The new sidebar.' }, { kind: 'image', title: 'Light', body: '', path: shot }]
      : [{ kind: 'note', title: 'What', body: 'Words only.' }];
    const { created } = await call(lux.id, 'create_walkthrough', { title: 'Sidebar look', summary: 'The finished look.', steps }) as { created: { id: string } };
    return created.id;
  };
  return { h, sup, lux, call, asks, demo };
}

test('an ask with no ask-first step and no look demo is refused: decide and report instead', async () => {
  const t = await team();
  for (const args of [
    { question: 'Which colour for the badge?', options: ['Blue', 'Red'] },
    { question: 'Should I rework the sidebar?', detail: 'Two ways to do it.', options: ['Option A', 'Option B', 'Both'] },
  ]) {
    await assert.rejects(t.call(t.sup.id, 'ask_user', args), e => status(e) === 400 && /^ALL-D15: decide this yourself and report what you chose in one line/.test((e as Error).message));
  }
  assert.deepEqual(t.asks(), [], 'nothing reached the user');
});

test('an ask-first step is asked, and while it waits no second question goes out, whatever its kind', async () => {
  const t = await team();
  const { asked } = await t.call(t.sup.id, 'ask_user', { question: 'Delete the old backups?', options: ['Delete', 'Not now'], for_action: { kind: 'delete_data', target: 'old backups' } }) as { asked: { id: string; options: string[]; forAction?: unknown } };
  assert.ok(asked.forAction);
  assert.equal(asked.options[0], 'Yes, delete data old backups');
  const id = await t.demo();
  for (const args of [
    { question: 'Sign up for the CI service?', options: ['Yes'], for_action: { kind: 'outside_account', target: 'CI service' } },
    { question: 'Does the sidebar look right?', options: ['Ship it', 'Change it'], look_ok: { walkthrough_id: id } },
  ]) {
    await assert.rejects(t.call(t.sup.id, 'ask_user', args), e => status(e) === 400 && /^ALL-D15: one question at a time\. "Delete the old backups\?" is still waiting for the user/.test((e as Error).message));
  }
  assert.equal(t.asks().length, 1);
  // Answered (or put aside), the next one may go.
  t.h.manager.answerSuper(asked.id, { answer: 'Delete' });
  const next = await t.call(t.sup.id, 'ask_user', { question: 'Does the sidebar look right?', options: ['Ship it', 'Change it'], look_ok: { walkthrough_id: id } }) as { asked: { id: string } };
  t.h.manager.answerSuper(next.asked.id, { dismiss: true });
  await t.call(t.sup.id, 'ask_user', { question: 'Sign up for the CI service?', options: ['Yes'], for_action: { kind: 'outside_account', target: 'CI service' } });
  assert.equal(t.asks().filter(a => !a.answeredAt).length, 1);
});

test('a look OK names a finished demo: a walkthrough with screens, by any agent; the ask says which', async () => {
  const t = await team();
  await assert.rejects(t.call(t.sup.id, 'ask_user', { question: 'Looks right?', options: ['Ship it'], look_ok: { walkthrough_id: '20261130-deadbeef' } }), e => status(e) === 404 && /No walkthrough 20261130-deadbeef/.test((e as Error).message));
  const words = await t.demo(false);
  await assert.rejects(t.call(t.sup.id, 'ask_user', { question: 'Looks right?', options: ['Ship it'], look_ok: { walkthrough_id: words } }), e => status(e) === 400 && /has no image step/.test((e as Error).message));
  await assert.rejects(t.call(t.sup.id, 'ask_user', { question: 'Looks right?', options: ['Ship it'], look_ok: { walkthrough_id: words }, for_action: { kind: 'merge', target: 'feat/x' } }), e => status(e) === 400 && /one ask has one purpose/.test((e as Error).message));
  assert.deepEqual(t.asks(), []);

  const id = await t.demo();
  const { asked } = await t.call(t.sup.id, 'ask_user', { question: 'Does the new sidebar look right?', detail: 'Light and dark.', options: ['Ship it', 'Change it'], look_ok: { walkthrough_id: id } }) as { asked: { id: string; options: string[]; detail: string; lookOk: unknown } };
  assert.deepEqual(asked.lookOk, { walkthroughId: id, agentId: t.lux.id, title: 'Sidebar look' });
  assert.deepEqual(asked.options, ['Ship it', 'Change it'], 'its own choices, unlike an ask-first step');
  assert.equal(asked.detail, `Light and dark.\n\nThe look demo: walkthrough "Sidebar look" by Lux (${id}).`);
  assert.deepEqual(t.asks().map(a => a.lookOk), [{ walkthroughId: id, agentId: t.lux.id, title: 'Sidebar look' }], 'kept with the question, for the app to link');
});

test('no tool message or hint sends an agent to ask the user outside ALL-D15', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  for (const file of ['server/manager.ts', 'server/agents/claude.ts', 'server/agents/runner.ts', 'server/comms/tools.ts', 'server/superAgent.ts']) {
    const hits = fs.readFileSync(path.join(root, file), 'utf8').split('\n')
      .filter(line => /\bask (the user|them)\b/i.test(line))
      .filter(line => !/^\s*(\/\/|\*|\/\*\*)/.test(line)) // comments
      .filter(line => !/for_action/.test(line)) // an ask-first step, asked the one allowed way
      .filter(line => !/^\s*description: 'Ask the user, with 1 to 4 short options/.test(line)); // ask_user's own description
    assert.deepEqual(hits, [], file);
  }
});

test('an unknown project: add it yourself where Autonomy allows; ask-first only where it says so', async () => {
  const t = await team();
  const unknown = () => t.call(t.sup.id, 'create_agent', { name: 'Nope', project: 'mobile', why: 'x' }).then(() => '', e => (e as Error).message);
  t.h.manager.updateSettings({ superAutonomy: 'full' });
  assert.match(await unknown(), /^No project called mobile\. Use one of the user's projects; add a new one yourself with take_action \(kind project\) if the work needs it, and say so in one line\.$/);
  t.h.manager.updateSettings({ superAutonomy: 'ask' });
  assert.match(await unknown(), /adding a new one is an ask-first step at your Autonomy level \(ask_user with for_action, kind project\)\.$/);
});

test('for_action only for a step the Autonomy setting makes ask-first: one it lets the SuperAgent take is refused (Kai, ACH-120)', async () => {
  const t = await team();
  const ask = (kind: string, target: string) => t.call(t.sup.id, 'ask_user', { question: `${kind} ${target}?`, options: ['Yes'], for_action: { kind, target } });
  const settle1 = async (p: Promise<unknown>) => p.then(r => { const id = (r as { asked: { id: string } }).asked.id; t.h.manager.answerSuper(id, { dismiss: true }); return 'asked'; }, e => (e as Error).message);
  // Full, every ask-first switch on (the default): merge, push, deploy and restart are act-level.
  for (const kind of ['merge', 'push', 'deploy', 'restart', 'cleanup', 'project', 'costly']) {
    assert.match(await settle1(ask(kind, 'x')), new RegExp(`^ALL-D15: ${kind} is not ask-first at your Autonomy level \\(full\\): do it with take_action, without asking`), kind);
  }
  assert.match(await settle1(ask('rewrite_history', 'main')), /^ALL-D15: rewrite history is never allowed, at any Autonomy level/);
  for (const kind of ['delete_data', 'outside_account', 'remove_user_agent', 'force_push']) assert.equal(await settle1(ask(kind, 'x')), 'asked', kind);
  // A switch turned off makes its kind act-level at Full; Standard asks for push but not merge; Ask asks for all.
  t.h.manager.updateSettings({ superAskFirst: { deleteData: false, outsideAccounts: true, removeUserAgents: true, forcePush: true } });
  assert.match(await settle1(ask('delete_data', 'x')), /delete data is not ask-first at your Autonomy level \(full\)/);
  t.h.manager.updateSettings({ superAutonomy: 'standard' });
  assert.equal(await settle1(ask('push', 'main')), 'asked');
  assert.match(await settle1(ask('merge', 'feat/x')), /merge is not ask-first at your Autonomy level \(standard\)/);
  t.h.manager.updateSettings({ superAutonomy: 'ask' });
  assert.equal(await settle1(ask('merge', 'feat/x')), 'asked');
});

test('a question unanswered for a day is put aside and logged; it never holds up a newer one (Kai, ACH-120)', async () => {
  const t = await team();
  const store = new SuperStore(t.h.store.dataDir);
  const stale = store.ask({ question: 'Which colour?', options: ['Blue', 'Red'] }, Date.now() - 25 * 3_600_000);
  const fresh = store.ask({ question: 'Anything else?', options: ['No'] }, Date.now() - 23 * 3_600_000);
  // A question under a day old still holds the next one.
  await assert.rejects(t.call(t.sup.id, 'ask_user', { question: 'Delete the old backups?', options: ['Yes'], for_action: { kind: 'delete_data', target: 'old backups' } }), e => /"Anything else\?" is still waiting/.test((e as Error).message));
  const view = () => t.h.manager.superView();
  const old = view().asks.find(a => a.id === stale.id)!;
  assert.equal(old.dismissed, true, 'the day-old one was put aside on that ask');
  assert.equal(old.expired, true);
  assert.ok(view().log.some(a => a.tool === 'ask_user' && a.summary === 'Put aside a question the user had not answered in a day: "Which colour?"'), 'and logged in Decisions');
  // Once the fresher one is a day old too, a new ask goes straight through.
  store.answer(fresh.id, null);
  const look = view().asks.find(a => a.id === fresh.id)!;
  assert.equal(look.expired, undefined, 'answered or dismissed by the user is not expired');
  const { asked } = await t.call(t.sup.id, 'ask_user', { question: 'Delete the old backups?', options: ['Yes'], for_action: { kind: 'delete_data', target: 'old backups' } }) as { asked: { id: string } };
  assert.ok(asked.id);
});

test('restarting an agent the user stopped: asked with stopped_agent, then one new_session or send_message with the yes (Kai, ACH-120)', async () => {
  const t = await team();
  const sup = (tool: string, args: Record<string, unknown>) => t.call(t.sup.id, tool, args);
  const msg = (e: unknown) => (e as Error).message;
  // Not stopped: nothing to ask.
  await assert.rejects(sup('ask_user', { question: 'Restart Lux?', options: ['Yes'], stopped_agent: { agent_id: 'Lux' } }), e => /Lux is not stopped by the user; there is nothing to ask/.test(msg(e)));
  await t.h.manager.stop(t.lux.id);
  // Without a yes, both ways in are refused with how to ask.
  await assert.rejects(sup('new_session', { agent_id: 'Lux', why: 'Pick the work up again.' }), e => status(e) === 409 && /^The user stopped Lux, so restarting it needs their yes\. If the work needs it, ask once with ask_user and stopped_agent \{agent_id\}/.test(msg(e)));
  await assert.rejects(sup('send_message', { to_agent_id: t.lux.id, text: 'Carry on.' }), e => status(e) === 409 && /^The user stopped Lux/.test(msg(e)));

  const ask = async () => (await sup('ask_user', { question: 'Restart Lux for the sidebar demo?', options: ['Sure'], stopped_agent: { agent_id: 'Lux' } }) as { asked: { id: string; options: string[]; stoppedAgent: unknown } }).asked;
  const first = await ask();
  assert.deepEqual(first.options, ['Yes, restart Lux', 'No'], 'PodCode writes the choices');
  assert.deepEqual(first.stoppedAgent, { agentId: t.lux.id, name: 'Lux' });
  await assert.rejects(sup('new_session', { agent_id: 'Lux', why: 'x', approved_ask_id: first.id }), e => /the user has not answered it yet/.test(msg(e)));
  t.h.manager.answerSuper(first.id, { answer: 'No' });
  await assert.rejects(sup('new_session', { agent_id: 'Lux', why: 'x', approved_ask_id: first.id }), e => /the user did not choose Yes/.test(msg(e)));

  // A yes: one new_session, which lifts the stop; the same yes never works twice.
  const second = await ask();
  t.h.manager.answerSuper(second.id, { answer: 'Yes, restart Lux' });
  assert.deepEqual(await sup('new_session', { agent_id: 'Lux', why: 'The user said yes.', approved_ask_id: second.id }), { done: true, agent: 'Lux' });
  assert.equal(t.h.manager.superView().asks.find(a => a.id === second.id)!.consumedBy, `new_session:${t.lux.id}`);
  assert.ok(t.h.manager.superView().log.some(a => a.summary.startsWith('Restarted Lux, whom the user had stopped, with their yes')));
  await t.h.manager.stop(t.lux.id);
  await assert.rejects(sup('new_session', { agent_id: 'Lux', why: 'x', approved_ask_id: second.id }), e => /that yes was used already/.test(msg(e)));

  // Or one send_message with it; only the SuperAgent's own asks approve anything, and only for that agent.
  const third = await ask();
  t.h.manager.answerSuper(third.id, { answer: 'Yes, restart Lux' });
  const kim = await t.h.manager.create({ name: 'Kim', engine: 'claude', projectIds: null });
  t.h.manager.send(kim.id, 'Help out.');
  await settle();
  await assert.rejects(t.call(kim.id, 'send_message', { to_agent_id: t.lux.id, text: 'Hi.', approved_ask_id: third.id }), e => status(e) === 403 && /Only the SuperAgent uses approved_ask_id/.test(msg(e)));
  const sent = await sup('send_message', { to_agent_id: t.lux.id, text: 'Carry on with the demo.', approved_ask_id: third.id }) as { toAgentId: string; status: string };
  assert.equal(sent.toAgentId, t.lux.id);
  await assert.rejects(sup('send_message', { to_agent_id: t.lux.id, text: 'Again.', approved_ask_id: third.id }), e => /approved_ask_id is for an agent the user stopped, and this one is not stopped/.test(msg(e)));
});
