import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { harness, projectDir, settle } from './helpers.ts';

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
  const { asked } = await t.call(t.sup.id, 'ask_user', { question: 'Push main?', options: ['Push', 'Not now'], for_action: { kind: 'push', target: 'main' } }) as { asked: { id: string; options: string[]; forAction?: unknown } };
  assert.ok(asked.forAction);
  assert.equal(asked.options[0], 'Yes, push main');
  const id = await t.demo();
  for (const args of [
    { question: 'Deploy?', options: ['Yes'], for_action: { kind: 'deploy', target: 'site' } },
    { question: 'Does the sidebar look right?', options: ['Ship it', 'Change it'], look_ok: { walkthrough_id: id } },
  ]) {
    await assert.rejects(t.call(t.sup.id, 'ask_user', args), e => status(e) === 400 && /^ALL-D15: one question at a time\. "Push main\?" is still waiting for the user/.test((e as Error).message));
  }
  assert.equal(t.asks().length, 1);
  // Answered (or put aside), the next one may go.
  t.h.manager.answerSuper(asked.id, { answer: 'Push' });
  const next = await t.call(t.sup.id, 'ask_user', { question: 'Does the sidebar look right?', options: ['Ship it', 'Change it'], look_ok: { walkthrough_id: id } }) as { asked: { id: string } };
  t.h.manager.answerSuper(next.asked.id, { dismiss: true });
  await t.call(t.sup.id, 'ask_user', { question: 'Deploy?', options: ['Yes'], for_action: { kind: 'deploy', target: 'site' } });
  assert.equal(t.asks().filter(a => !a.answeredAt).length, 1);
});

test('a look OK names a finished demo: a walkthrough with screens, by any agent; the ask says which', async () => {
  const t = await team();
  await assert.rejects(t.call(t.sup.id, 'ask_user', { question: 'Looks right?', options: ['Ship it'], look_ok: { walkthrough_id: '20261130-deadbeef' } }), e => status(e) === 404 && /No walkthrough 20261130-deadbeef/.test((e as Error).message));
  const words = await t.demo(false);
  await assert.rejects(t.call(t.sup.id, 'ask_user', { question: 'Looks right?', options: ['Ship it'], look_ok: { walkthrough_id: words } }), e => status(e) === 400 && /has no image step/.test((e as Error).message));
  await assert.rejects(t.call(t.sup.id, 'ask_user', { question: 'Looks right?', options: ['Ship it'], look_ok: { walkthrough_id: words }, for_action: { kind: 'merge', target: 'feat/x' } }), e => status(e) === 400 && /not both/.test((e as Error).message));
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
