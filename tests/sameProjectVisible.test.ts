import assert from 'node:assert/strict';
import test from 'node:test';
import type { Settings } from '../shared/types.ts';
import { startRust, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-122: a lead always sees, messages and delegates to the agents of its own projects, whatever the
// awareness setting. Awareness decides only about other projects' agents: Off and Same project hide
// them, All projects shows them.
// ACH-541 (R14-E3b): the same assertions, against the Rust core alone: the tools are called over
// POST /api/comms with the agent's own token, as its MCP server calls them.

const status = (e: unknown) => (e as { status?: number }).status;

/** An agent's tool call; a refusal is thrown with its status and words, as manager.commsTool threw it. */
async function tool(target: Target, token: string, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const answer = await target.api.comms(token, name, args);
  if (answer.status < 200 || answer.status >= 300) throw Object.assign(new Error(String(answer.json?.error ?? answer.text)), { status: answer.status });
  return answer.json;
}

/** Sends `text` to the agent and gives its turn's comms token. */
async function tokenOf(target: Target, agentId: string, text: string): Promise<string> {
  await target.api.send(agentId, text);
  const turn = await target.engines.nextTurn({ text, where: t => t.token !== null && !taken.has(t.token) });
  const token = turn.token;
  assert.ok(token, 'the turn has its comms token');
  taken.add(token);
  return token;
}
const taken = new Set<string>();

async function team() {
  const target = await startRust();
  await target.api.settings({ superPaused: true });
  const ach = await target.api.addProject({ path: target.dir('agent-comms-harness') });
  const site = await target.api.addProject({ path: target.dir('orca-site') });
  const create = (input: Record<string, unknown>) => target.api.createAgent({ engine: 'claude', worktree: false, ...input });
  const dee = await create({ name: 'Dee', role: 'lead', projectIds: [ach.id] });
  const hal = await create({ name: 'Hal', role: 'dev', projectIds: [ach.id] });
  const kai = await create({ name: 'Kai', role: 'reviewer', projectIds: [ach.id] });
  const gus = await create({ name: 'Gus', role: 'dev', projectIds: [site.id] });
  const token = await tokenOf(target, dee.id, 'Run ACH-122.');
  const call = (name: string, args: Record<string, unknown> = {}) => tool(target, token, name, args);
  const names = async () => ((await call('list_agents')) as { name: string; canMessage: boolean }[]).map(a => `${a.name}${a.canMessage ? '' : ' (no)'}`).sort();
  const set = (awareness: Settings['awareness']) => target.api.settings({ awareness });
  return { target, create, dee, hal, kai, gus, call, names, set };
}

test('awareness off: a lead sees its own project\'s dev and reviewer and can message and delegate to them; another project stays hidden', async () => {
  const t = await team();
  try {
  await t.set('off');
  assert.deepEqual(await t.names(), ['Hal', 'Kai']);
  const sent = await t.call('send_message', { to_agent_id: t.hal.id, text: 'Pull main first.' }) as { toAgentId: string; status: string };
  assert.equal(sent.toAgentId, t.hal.id);
  const delegated = await t.call('delegate_task', { to_agent_id: t.kai.id, kind: 'review', task: 'Review feat/ACH-122.', acceptance_criteria: 'Findings ranked.' }) as { toAgentId: string; delegation: { kind: string } };
  assert.equal(delegated.toAgentId, t.kai.id);
  assert.equal(delegated.delegation.kind, 'review');
  for (const [name, args] of [
    ['send_message', { to_agent_id: t.gus.id, text: 'Hi.' }],
    ['delegate_task', { to_agent_id: t.gus.id, kind: 'implementation', task: 'Do it.', acceptance_criteria: 'Done.' }],
  ] as const) {
    await assert.rejects(t.call(name, args), e => status(e) === 403 && /not visible to you under the current team settings/.test((e as Error).message), name);
  }
  } finally { await t.target.stop(); }
});

test('the other levels are unchanged: Same project shows the own team only, All projects shows everyone', async () => {
  const t = await team();
  try {
  await t.set('project');
  assert.deepEqual(await t.names(), ['Hal', 'Kai']);
  await assert.rejects(t.call('send_message', { to_agent_id: t.gus.id, text: 'Hi.' }), e => status(e) === 403);
  await t.set('all');
  assert.deepEqual(await t.names(), ['Gus', 'Hal', 'Kai']);
  const sent = await t.call('send_message', { to_agent_id: t.gus.id, text: 'Hi from ACH.' }) as { toAgentId: string };
  assert.equal(sent.toAgentId, t.gus.id);
  } finally { await t.target.stop(); }
});

test('an agent of another project sees the same rule from its side, and an agent on every project still sees all', async () => {
  const t = await team();
  try {
  await t.set('off');
  const gus = (await tool(t.target, await tokenOf(t.target, t.gus.id, 'Look around.'), 'list_agents', {})) as { name: string }[];
  assert.deepEqual(gus.map(a => a.name), [], 'alone in its project, it sees no one');
  const nova = await t.create({ name: 'Nova', projectIds: null });
  const all = (await tool(t.target, await tokenOf(t.target, nova.id, 'Look around.'), 'list_agents', {})) as { name: string }[];
  assert.deepEqual(all.map(a => a.name).sort(), ['Dee', 'Gus', 'Hal', 'Kai']);
  assert.ok((await t.names()).includes('Nova'), 'and everyone sees it');
  } finally { await t.target.stop(); }
});
