import assert from 'node:assert/strict';
import test from 'node:test';
import type { Settings } from '../shared/types.ts';
import { harness, projectDir, settle } from './helpers.ts';

// ACH-122: a lead always sees, messages and delegates to the agents of its own projects, whatever the
// awareness setting. Awareness decides only about other projects' agents: Off and Same project hide
// them, All projects shows them.

const status = (e: unknown) => (e as { status?: number }).status;

async function team() {
  const h = harness();
  const ach = h.manager.addProject({ path: projectDir(h.dir, 'agent-comms-harness') });
  const site = h.manager.addProject({ path: projectDir(h.dir, 'orca-site') });
  const dee = await h.manager.create({ name: 'Dee', engine: 'claude', role: 'lead', projectIds: [ach.id] });
  const hal = await h.manager.create({ name: 'Hal', engine: 'claude', role: 'dev', projectIds: [ach.id] });
  const kai = await h.manager.create({ name: 'Kai', engine: 'claude', role: 'reviewer', projectIds: [ach.id] });
  const gus = await h.manager.create({ name: 'Gus', engine: 'claude', role: 'dev', projectIds: [site.id] });
  h.manager.send(dee.id, 'Run ACH-122.');
  await settle();
  const call = (tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(h.runner(dee.id).ctx.commsToken!, tool, args);
  const names = async () => ((await call('list_agents')) as { name: string; canMessage: boolean }[]).map(a => `${a.name}${a.canMessage ? '' : ' (no)'}`).sort();
  const set = (awareness: Settings['awareness']) => h.manager.updateSettings({ awareness });
  return { h, dee, hal, kai, gus, call, names, set };
}

test('awareness off: a lead sees its own project\'s dev and reviewer and can message and delegate to them; another project stays hidden', async () => {
  const t = await team();
  t.set('off');
  assert.deepEqual(await t.names(), ['Hal', 'Kai']);
  const sent = await t.call('send_message', { to_agent_id: t.hal.id, text: 'Pull main first.' }) as { toAgentId: string; status: string };
  assert.equal(sent.toAgentId, t.hal.id);
  const delegated = await t.call('delegate_task', { to_agent_id: t.kai.id, kind: 'review', task: 'Review feat/ACH-122.', acceptance_criteria: 'Findings ranked.' }) as { toAgentId: string; delegation: { kind: string } };
  assert.equal(delegated.toAgentId, t.kai.id);
  assert.equal(delegated.delegation.kind, 'review');
  for (const [tool, args] of [
    ['send_message', { to_agent_id: t.gus.id, text: 'Hi.' }],
    ['delegate_task', { to_agent_id: t.gus.id, kind: 'implementation', task: 'Do it.', acceptance_criteria: 'Done.' }],
  ] as const) {
    await assert.rejects(t.call(tool, args), e => status(e) === 403 && /not visible to you under the current team settings/.test((e as Error).message), tool);
  }
});

test('the other levels are unchanged: Same project shows the own team only, All projects shows everyone', async () => {
  const t = await team();
  t.set('project');
  assert.deepEqual(await t.names(), ['Hal', 'Kai']);
  await assert.rejects(t.call('send_message', { to_agent_id: t.gus.id, text: 'Hi.' }), e => status(e) === 403);
  t.set('all');
  assert.deepEqual(await t.names(), ['Gus', 'Hal', 'Kai']);
  const sent = await t.call('send_message', { to_agent_id: t.gus.id, text: 'Hi from ACH.' }) as { toAgentId: string };
  assert.equal(sent.toAgentId, t.gus.id);
});

test('an agent of another project sees the same rule from its side, and an agent on every project still sees all', async () => {
  const t = await team();
  t.set('off');
  t.h.manager.send(t.gus.id, 'Look around.');
  await settle();
  const gus = (await t.h.manager.commsTool(t.h.runner(t.gus.id).ctx.commsToken!, 'list_agents', {})) as { name: string }[];
  assert.deepEqual(gus.map(a => a.name), [], 'alone in its project, it sees no one');
  const nova = await t.h.manager.create({ name: 'Nova', engine: 'claude', projectIds: null });
  t.h.manager.send(nova.id, 'Look around.');
  await settle();
  const all = (await t.h.manager.commsTool(t.h.runner(nova.id).ctx.commsToken!, 'list_agents', {})) as { name: string }[];
  assert.deepEqual(all.map(a => a.name).sort(), ['Dee', 'Gus', 'Hal', 'Kai']);
  assert.ok((await t.names()).includes('Nova'), 'and everyone sees it');
});
