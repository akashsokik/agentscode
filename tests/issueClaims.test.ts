import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { COMMS_INSTRUCTIONS, createCommsMcpServer } from '../server/comms/tools.ts';
import { systemInstructions } from '../server/agents/runner.ts';
import { ROLES, roleInstructions } from '../shared/roles.ts';
import { HttpError } from '../server/errors.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { CLAIM_LEASE_MS, STUCK_WORKING_MS, SuperStore } from '../server/superAgent.ts';
import type { Agent, PeerMessage, SuperIssue } from '../shared/types.ts';
import { harness, projectDir, settle, type Harness } from './helpers.ts';

// ACH-131 (docs/ACH-131-issue-claims.md): agents claim ready issues themselves, in parallel, with
// dependencies. Tested through commsTool, the path every MCP call takes, and for the race through
// two agents' own MCP servers at once. Agents call tools during their turns (commsTool refuses them
// outside one), so each agent here is mid-turn unless a test lets it go idle.

const MIN = 60_000;
const status = (error: unknown) => (error instanceof HttpError ? error.status : -1);
const storeOf = (h: { manager: AgentManager }) => (h.manager as unknown as { superStore: SuperStore }).superStore;

/** A team on two projects, a clock the test moves, and every agent mid-turn with its own credentials. */
async function team() {
  const clock = { now: Date.UTC(2026, 11, 1, 9, 0) };
  const h = harness({}, { claimClock: () => clock.now });
  // No quiet hours, so PodCode's claim prompts (slice 3) behave the same at any time of day.
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const api = h.manager.addProject({ path: projectDir(h.dir, 'api') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'claude', projectId: web.id });
  const cy = await h.manager.create({ name: 'Cy', engine: 'claude', projectId: api.id });
  const al = await h.manager.create({ name: 'Al', engine: 'claude', projectIds: null });
  const lea = await h.manager.create({ name: 'Lea', engine: 'claude', projectId: web.id, role: 'lead' });
  const tokens = new Map<string, string>();
  for (const agent of [ada, bo, cy, al, lea]) tokens.set(agent.id, await working(h, agent));
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  const add = (text: string, projectId: string | null) => {
    h.manager.addIssue({ text, projectId });
    return storeOf(h).issues().find(i => i.text === text)!;
  };
  const issue = (id: string) => storeOf(h).issue(id);
  const ready = async (agent: Agent) => ((await call(agent, 'list_ready_issues')).issues as SuperIssue[]).map(i => i.key);
  /** Its turn ends: idle. */
  const idle = async (agent: Agent) => { h.runner(agent.id).complete(); await settle(); };
  return { ...h, clock, web, api, ada, bo, cy, al, lea, tokens, call, add, issue, ready, idle, work: (agent: Agent) => working(h, agent) };
}

/** A turn starts and keeps running, so the agent has a provider and credentials and may call tools. */
async function working(h: Harness, agent: Agent): Promise<string> {
  h.manager.send(agent.id, 'Take the next ready issue.');
  await settle();
  return h.runner(agent.id).ctx.commsToken!;
}

/** An agent's own MCP client, as its engine calls the tools. */
async function mcpFor(h: Harness, token: string) {
  const server = createCommsMcpServer((tool, args) => h.manager.commsTool(token, tool, args));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  return async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    return { ok: !result.isError, text: result.content.map(c => c.text).join('') };
  };
}

test('two agents race for the same issues through their own MCP servers: exactly one wins each', async () => {
  const t = await team();
  const [adaMcp, boMcp] = [await mcpFor(t, t.tokens.get(t.ada.id)!), await mcpFor(t, t.tokens.get(t.bo.id)!)];
  const list = Array.from({ length: 12 }, (_, n) => t.add(`Race issue ${n}`, t.web.id));
  for (const target of list) {
    const [a, b] = await Promise.all([adaMcp('claim_issue', { issue_id: target.key }), boMcp('claim_issue', { issue_id: target.key })]);
    assert.equal([a, b].filter(r => r.ok).length, 1, `${target.key}: one winner`);
    const loser = a.ok ? b : a;
    assert.match(loser.text, new RegExp(`${target.key} is claimed by (Ada|Bo)`), 'the loser is told who holds it');
    const won = t.issue(target.id);
    assert.equal(won.status, 'in_progress');
    assert.equal(won.agentId, won.claim!.agentId);
    assert.equal(won.activity.filter(e => e.kind === 'claim').length, 1, 'one claim in its activity');
  }
  assert.deepEqual(await t.ready(t.ada), [], 'nothing left to claim');
});

test('ready means unblocked: a dependent is held back until its blocker is done, then it can be claimed', async () => {
  const t = await team();
  const schema = t.add('Design the schema', t.web.id);
  const api = t.add('Build the API on the schema', t.web.id);
  const ui = t.add('Build the UI on the API', t.web.id);
  // X stores { blocks, Y }: X blocks Y.
  t.manager.updateIssue(schema.id, { relations: [{ type: 'blocks', issueId: api.id }] });
  t.manager.updateIssue(api.id, { relations: [{ type: 'blocks', issueId: ui.id }] });
  assert.deepEqual(await t.ready(t.ada), [schema.key]);
  assert.equal((await t.call(t.ada, 'list_ready_issues')).blocked, 2);
  await assert.rejects(t.call(t.ada, 'claim_issue', { issue_id: api.key }), e => status(e) === 409 && new RegExp(`blocked by ${schema.key}`).test((e as Error).message));
  await t.call(t.ada, 'claim_issue', { issue_id: schema.key });
  await t.call(t.ada, 'submit_issue', { issue_id: schema.key, note: 'Schema in docs/schema.md.' });
  assert.deepEqual(await t.ready(t.bo), [], 'in review still blocks');
  t.manager.updateIssue(schema.id, { status: 'done' });
  assert.deepEqual(await t.ready(t.bo), [api.key], 'its blocker done: the API is ready, the UI still waits on it');
  await t.call(t.bo, 'claim_issue', { issue_id: api.key });
  // A canceled blocker clears too.
  t.manager.updateIssue(api.id, { status: 'canceled' });
  assert.deepEqual(await t.ready(t.ada), [ui.key]);
});

test('the order: most urgent first, then the backlog\'s order; labels filter', async () => {
  const t = await team();
  const low = t.add('Tidy the logs', t.web.id);
  const urgent = t.add('Fix the login crash', t.web.id);
  const normal = t.add('Add a search box', t.web.id);
  t.manager.updateIssue(low.id, { priority: 'low', labels: ['chore'] });
  t.manager.updateIssue(urgent.id, { priority: 'urgent', labels: ['bug'] });
  t.manager.updateIssue(normal.id, { priority: 'normal' });
  assert.deepEqual(await t.ready(t.ada), [urgent.key, normal.key, low.key]);
  assert.deepEqual(((await t.call(t.ada, 'list_ready_issues', { labels: ['bug'] })).issues as SuperIssue[]).map(i => i.key), [urgent.key]);
  const one = await t.call(t.ada, 'list_ready_issues', { limit: 1 });
  assert.equal((one.issues as SuperIssue[]).length, 1);
  assert.equal(one.more, 2);
});

test('a lease expires 30 minutes after the claim unless its agent is working; the owner renews it', async () => {
  const t = await team();
  const x = t.add('Write the migration', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).claim!.leaseUntil, t.clock.now + CLAIM_LEASE_MS);
  // The owner claiming again renews it.
  t.clock.now += 20 * MIN;
  const again = await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  assert.equal(again.renewed, true);
  assert.equal(t.issue(x.id).claim!.leaseUntil, t.clock.now + CLAIM_LEASE_MS);
  // Working past the lease never expires it, while the turn shows signs of life (ACH-198).
  for (let step = 0; step < 3; step++) {
    t.clock.now += 15 * MIN;
    t.runner(t.ada.id).ctx.hooks.entry({ id: `work-${step}`, kind: 'tool', text: '', tool: { name: 'Bash', summary: 'npm test', status: 'ok' } });
  }
  assert.deepEqual(await t.ready(t.bo), [], 'Ada is mid-turn, 25 minutes past her lease');
  assert.equal(t.issue(x.id).claim!.agentId, t.ada.id);
  // Its turn ends: the lease runs 30 minutes from then.
  await t.idle(t.ada);
  assert.equal(t.issue(x.id).claim!.leaseUntil, t.clock.now + CLAIM_LEASE_MS, 'renewed at the end of its turn');
  t.clock.now += CLAIM_LEASE_MS - MIN;
  assert.deepEqual(await t.ready(t.bo), [], 'idle, but within the lease');
  // Idle past the lease: freed, lazily on the next list.
  t.clock.now += 2 * MIN;
  assert.deepEqual(await t.ready(t.bo), [x.key]);
  const freed = t.issue(x.id);
  assert.equal(freed.status, 'todo');
  assert.equal(freed.claim, undefined);
  assert.equal(freed.agentId, undefined);
  assert.deepEqual(freed.activity.at(-1), { at: t.clock.now, by: { kind: 'podcode' }, kind: 'release', from: t.ada.id, text: 'lease expired' });
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
});

test('an issue in review keeps its claim past the lease; the review\'s paths close it', async () => {
  const t = await team();
  const x = t.add('Add rate limits', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  const submitted = await t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'On feat/x, 4 tests.' });
  assert.equal((submitted.submitted as SuperIssue).status, 'in_review');
  t.clock.now += 3 * CLAIM_LEASE_MS;
  await t.call(t.bo, 'list_ready_issues');
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id, 'review takes as long as it takes');
  // The review sends it back: a fresh lease, so it is not freed for having sat in review. (At the
  // store, with the test's clock: the app's routes stamp the real time, which is the claim clock in use.)
  storeOf(t).updateIssue(x.id, { status: 'in_progress' }, t.clock.now);
  assert.equal(t.issue(x.id).claim!.leaseUntil, t.clock.now + CLAIM_LEASE_MS);
  await t.idle(t.ada);
  t.clock.now += 5 * MIN;
  assert.deepEqual(await t.ready(t.bo), [], 'still Ada\'s');
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id);
  t.manager.updateIssue(x.id, { status: 'done' });
  assert.equal(t.issue(x.id).claim, undefined, 'done drops the claim');
});

test('a stop or a removal frees the agent\'s claims at once', async () => {
  const t = await team();
  const x = t.add('Port the parser', t.web.id);
  const y = t.add('Port the printer', t.web.id);
  const z = t.add('Port the lexer', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'claim_issue', { issue_id: z.key });
  await t.call(t.ada, 'submit_issue', { issue_id: z.key });
  await t.call(t.bo, 'claim_issue', { issue_id: y.key });
  await t.manager.stop(t.ada.id);
  assert.equal(t.issue(x.id).status, 'todo');
  assert.equal(t.issue(x.id).claim, undefined);
  assert.equal(t.issue(x.id).activity.at(-1)!.text, 'stopped');
  assert.equal(t.issue(z.id).status, 'in_review', 'in review keeps its status');
  assert.equal(t.issue(z.id).claim, undefined);
  assert.equal(t.issue(z.id).agentId, undefined);
  await t.manager.remove(t.bo.id);
  assert.equal(t.issue(y.id).status, 'todo');
  assert.equal(t.issue(y.id).activity.at(-1)!.text, 'removed');
  assert.deepEqual(await t.ready(t.al), [x.key, y.key]);
});

test('claims survive a shutdown and a reload from disk (a new Store and manager on the same data dir); claims by agents that are gone are freed', async () => {
  const t = await team();
  const x = t.add('Ship the importer', t.web.id);
  const y = t.add('Ship the exporter', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.bo, 'claim_issue', { issue_id: y.key });
  const lease = t.issue(x.id).claim!;
  await t.manager.shutdown();
  // On disk, as the next start reads it.
  const onDisk = JSON.parse(fs.readFileSync(path.join(t.store.dataDir, 'issues.json'), 'utf8')) as { issues: SuperIssue[] };
  assert.deepEqual(onDisk.issues.find(i => i.id === x.id)!.claim, lease);
  // Bo is gone by the next start (its state lost, say).
  const store = new Store(t.store.dataDir);
  store.load();
  store.agents.delete(t.bo.id);
  const available = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const restarted = new AgentManager(store, { broadcast: () => {} }, { claude: available, codex: available, orcacode: available, antigravity: available }, { claimClock: () => t.clock.now });
  restarted.init();
  const after = storeOf({ manager: restarted });
  assert.deepEqual(after.issue(x.id).claim, lease, 'Ada\'s claim and its lease, as they were');
  assert.equal(after.issue(x.id).status, 'in_progress');
  assert.equal(after.issue(y.id).claim, undefined, 'Bo no longer exists');
  assert.equal(after.issue(y.id).status, 'todo');
  assert.equal(after.issue(y.id).activity.at(-1)!.text, 'the agent no longer exists');
  await restarted.shutdown();
});

test('scope: an agent sees and claims only its projects\' issues; issues in no project are for all-projects agents', async () => {
  const t = await team();
  const web = t.add('Web work', t.web.id);
  const api = t.add('API work', t.api.id);
  const loose = t.add('Work in no project', null);
  assert.deepEqual(await t.ready(t.ada), [web.key]);
  assert.deepEqual(await t.ready(t.cy), [api.key]);
  assert.deepEqual((await t.ready(t.al)).sort(), [web.key, api.key, loose.key].sort());
  await assert.rejects(t.call(t.cy, 'claim_issue', { issue_id: web.key }), e => status(e) === 403);
  await assert.rejects(t.call(t.ada, 'claim_issue', { issue_id: loose.key }), e => status(e) === 403);
  await t.call(t.al, 'claim_issue', { issue_id: loose.key });
  // Only the owner releases or submits.
  await assert.rejects(t.call(t.ada, 'release_issue', { issue_id: loose.key }), e => status(e) === 409);
  await assert.rejects(t.call(t.ada, 'submit_issue', { issue_id: loose.key }), e => status(e) === 409);
  const released = await t.call(t.al, 'release_issue', { issue_id: loose.key, note: 'Needs a decision first.' });
  assert.equal((released.released as SuperIssue).status, 'todo');
  assert.deepEqual(t.issue(loose.id).activity.at(-1), { at: t.clock.now, by: { kind: 'agent', id: t.al.id }, kind: 'release', from: t.al.id, text: 'Needs a decision first.' });
});

test('the SuperAgent assigns instead of claiming: an assigned issue is not ready, and reassigning ends a claim', async () => {
  const t = await team();
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const sup = await t.manager.createSuper();
  const supToken = await working(t, sup);
  const x = t.add('Assigned directly', t.web.id);
  const y = t.add('Claimed, then reassigned', t.web.id);
  await assert.rejects(t.manager.commsTool(supToken, 'claim_issue', { issue_id: x.key }), e => status(e) === 403);
  t.manager.updateIssue(x.id, { assignee: t.bo.id });
  assert.deepEqual(await t.ready(t.ada), [y.key], 'assigned to Bo: not ready for anyone else');
  await assert.rejects(t.call(t.ada, 'claim_issue', { issue_id: x.key }), e => status(e) === 409 && /assigned to Bo/.test((e as Error).message));
  // Bo may claim what he was given, which starts a lease.
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).claim?.agentId, t.bo.id);
  // Reassigning through the SuperAgent's own tools ends the claim: update_issue, then delegate_task with the issue.
  await t.call(t.ada, 'claim_issue', { issue_id: y.key });
  await t.manager.commsTool(supToken, 'update_issue', { issue_id: y.key, assignee: t.bo.id, why: 'Bo knows this code.' });
  const moved = t.issue(y.id);
  assert.equal(moved.agentId, t.bo.id);
  // Ada's claim ended; the SuperAgent's assignment is Bo's claim now (ACH-147), never Ada's beside Bo.
  assert.equal(moved.claim?.agentId, t.bo.id, 'the claim moved to Bo');
  assert.ok(moved.activity.some(e => e.kind === 'release' && e.from === t.ada.id && e.text === 'reassigned' && e.by.kind === 'super'));
  const z = t.add('Claimed, then delegated', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: z.key });
  await t.manager.commsTool(supToken, 'delegate_task', { to_agent_id: t.bo.id, kind: 'implementation', task: 'Take this over.', acceptance_criteria: 'Tests pass.', issue: z.key });
  const handed = t.issue(z.id);
  assert.equal(handed.agentId, t.bo.id);
  // The claim follows the handoff to Bo (ACH-147): never Ada's beside Bo's assignment.
  assert.equal(handed.claim?.agentId, t.bo.id, 'the claim is the assignee\'s');
  assert.ok(handed.activity.some(e => e.kind === 'release' && e.from === t.ada.id && e.text === 'reassigned'));
});

test('the claim tools are every agent\'s; plan-only agents may list but not claim', async () => {
  const t = await team();
  const x = t.add('Something to plan', t.web.id);
  await t.manager.update(t.ada.id, { autonomy: 'readonly' });
  assert.deepEqual(await t.ready(t.ada), [x.key]);
  await assert.rejects(t.call(t.ada, 'claim_issue', { issue_id: x.key }), e => status(e) === 403);
  const mcp = await mcpFor(t, t.tokens.get(t.bo.id)!);
  const listed = await mcp('list_ready_issues', {});
  assert.equal(listed.ok, true);
  assert.deepEqual((JSON.parse(listed.text).issues as SuperIssue[]).map(i => i.key), [x.key]);
});

/** A paired machine's agent, and a send to it that waits until the test lets it go (ACH-112's path awaits). */
const REMOTE = 'mach_0a1b2c3d--rex';
function slowPairedSend(manager: AgentManager): () => void {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  (manager as unknown as { sendPaired: () => Promise<PeerMessage> }).sendPaired = async () => {
    await gate;
    return { id: `remote-${Math.random().toString(36).slice(2, 8)}`, toName: 'Rex' } as PeerMessage;
  };
  return release;
}

test('a claim made while a handoff awaits a paired machine stands against a lead; the SuperAgent still reassigns it', async () => {
  const t = await team();
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const handoff = { to_agent_id: REMOTE, kind: 'implementation', task: 'Build it.', acceptance_criteria: 'Tests pass.' };
  // The lead's handoff reads the issue, awaits the send, then writes; Ada claims it in between.
  const x = t.add('Raced against a lead', t.web.id);
  let release = slowPairedSend(t.manager);
  const leadSends = t.call(t.lea, 'delegate_task', { ...handoff, issue: x.key });
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  release();
  const sent = await leadSends;
  const kept = t.issue(x.id);
  assert.equal(kept.claim?.agentId, t.ada.id, 'Ada\'s claim stands');
  assert.equal(kept.agentId, t.ada.id, 'and she is still on it');
  assert.match(String(sent.issueNote), new RegExp(`${x.key} was claimed by Ada while this was being sent`));
  assert.ok(kept.activity.some(e => e.kind === 'comment' && /not assigned: it was claimed meanwhile/.test(e.text ?? '')), 'the handoff is logged, unassigned');
  // The SuperAgent's handoff in the same race reassigns: the claim ends, never beside another agent.
  const sup = await t.manager.createSuper();
  const supToken = await working(t, sup);
  const y = t.add('Raced against the SuperAgent', t.web.id);
  release = slowPairedSend(t.manager);
  const superSends = t.manager.commsTool(supToken, 'delegate_task', { ...handoff, issue: y.key });
  await t.call(t.ada, 'claim_issue', { issue_id: y.key });
  release();
  await superSends;
  const moved = t.issue(y.id);
  assert.equal(moved.agentId, REMOTE);
  assert.equal(moved.claim, undefined);
  assert.ok(moved.activity.some(e => e.kind === 'release' && e.from === t.ada.id && e.text === 'reassigned'));
});

test('a lead cannot hand out an issue someone else claimed; a review can still be delegated on it', async () => {
  const t = await team();
  const x = t.add('Claimed by Ada', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  const handoff = { kind: 'implementation', task: 'Take it.', acceptance_criteria: 'Tests pass.', issue: x.key };
  await assert.rejects(t.call(t.lea, 'delegate_task', { ...handoff, to_agent_id: t.bo.id }), e => status(e) === 409 && /claimed by Ada\. Only the SuperAgent/.test((e as Error).message));
  // To the claimant itself, or as a review: fine, and the claim stays.
  await t.call(t.lea, 'delegate_task', { ...handoff, to_agent_id: t.ada.id });
  await t.call(t.lea, 'delegate_task', { ...handoff, kind: 'review', to_agent_id: t.bo.id });
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id);
  assert.equal(t.issue(x.id).agentId, t.ada.id);
});

test('an issue left in review when its claimant stops is unowned in list_issues, and the SuperAgent is told', async () => {
  const t = await team();
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const sup = await t.manager.createSuper();
  const supToken = await working(t, sup);
  const x = t.add('Submitted, then stopped', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  await t.manager.stop(t.ada.id);
  const listed = (await t.manager.commsTool(supToken, 'list_issues', { status: ['in_review'] }) as { issues: (SuperIssue & { unowned?: true })[] }).issues;
  const row = listed.find(i => i.id === x.id)!;
  assert.equal(row.status, 'in_review');
  assert.equal(row.unowned, true);
  assert.equal(row.agentId, undefined);
  assert.deepEqual(t.issue(x.id).activity.at(-1), { at: t.clock.now, by: { kind: 'podcode' }, kind: 'release', from: t.ada.id, text: 'stopped' });
  const pending = (t.manager as unknown as { watcher: { pending: { key: string; text: string }[] } }).watcher.pending;
  assert.ok(pending.some(e => e.key.startsWith(`unowned:${x.id}`) && new RegExp(`${x.key} .* is in review with nobody on it \\(Ada: stopped\\); reassign it`).test(e.text)), 'an update for the SuperAgent');
});

test('a canceled blocker clears its dependents, and each says so for whoever takes it next', async () => {
  const t = await team();
  const plan = t.add('Plan the rollout', t.web.id);
  const roll = t.add('Roll it out', t.web.id);
  t.manager.updateIssue(plan.id, { relations: [{ type: 'blocks', issueId: roll.id }] });
  assert.deepEqual(await t.ready(t.ada), [plan.key]);
  t.manager.updateIssue(plan.id, { status: 'canceled' });
  assert.deepEqual(await t.ready(t.ada), [roll.key]);
  const note = t.issue(roll.id).activity.at(-1)!;
  assert.equal(note.kind, 'comment');
  assert.equal(note.text, `Blocker ${plan.key} was canceled; check scope.`);
  // Once only: canceling again changes nothing.
  t.manager.updateIssue(plan.id, { status: 'canceled' });
  assert.equal(t.issue(roll.id).activity.filter(e => e.kind === 'comment').length, 1);
});

test('a turn stuck past STUCK_WORKING_MS no longer holds its claim: the lease runs out as if idle', async () => {
  const t = await team();
  const x = t.add('Held by a stuck turn', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  // Ada's turn has run for longer than a turn may before it counts as stuck.
  t.store.agents.get(t.ada.id)!.turnStartedAt = Date.now() - STUCK_WORKING_MS - 1000;
  t.clock.now += CLAIM_LEASE_MS + MIN;
  assert.deepEqual(await t.ready(t.bo), [x.key]);
  assert.equal(t.issue(x.id).activity.at(-1)!.text, 'lease expired');
});

test('the SuperAgent\'s update turn marks an issue left in review with nobody on it', async () => {
  const { updatePrompt } = await import('../server/superAgent.ts');
  const issue = (status: SuperIssue['status'], extra: Partial<SuperIssue> = {}) => ({ id: 'i1', key: 'WEB-1', title: 'Ship it', text: 'Ship it', projectId: null, status, priority: 'none', labels: [], relations: [], activity: [], order: 0, createdAt: 0, updatedAt: 0, by: 'user', ...extra }) as SuperIssue;
  assert.match(updatePrompt([], [], 0, [issue('in_review')]), /1\. \[i1\] WEB-1 in_review, unowned in review: Ship it/);
  assert.doesNotMatch(updatePrompt([], [], 0, [issue('in_review', { agentId: 'a1' })]), /unowned/);
  assert.doesNotMatch(updatePrompt([], [], 0, [issue('todo')]), /unowned/);
});

test('no one reviews its own work: an agent that once held an issue cannot claim its review, even after its claim was freed and its role changed', async () => {
  const t = await team();
  const x = t.add('Add rate limits', t.web.id);
  // Bo builds a while, then lets it go.
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
  await t.call(t.bo, 'release_issue', { issue_id: x.key, note: 'Ada knows this code better.' });
  assert.equal(t.issue(x.id).claim, undefined);
  // The user makes Bo a reviewer; Ada takes the issue and submits it.
  await t.manager.update(t.bo.id, { role: 'reviewer' });
  const rhea = await t.manager.create({ name: 'Rhea', engine: 'claude', projectId: t.web.id, role: 'reviewer' });
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).status, 'in_review');
  const bo = await t.work(t.bo);
  const rheaToken = await t.work(rhea);
  const readyFor = async (token: string) => ((await t.manager.commsTool(token, 'list_ready_issues', {}) as { issues: SuperIssue[] }).issues).map(i => i.key);
  // list_ready_issues never offers Bo the review of what he built; Rhea sees it.
  assert.ok(!(await readyFor(bo)).includes(x.key), 'Bo is not offered the review of his own work');
  assert.ok((await readyFor(rheaToken)).includes(x.key), 'Rhea is offered it');
  await assert.rejects(t.manager.commsTool(bo, 'claim_issue', { issue_id: x.key }), e => status(e) === 409 && /was yours to build/.test((e as Error).message), 'Bo built it');
  assert.equal(t.issue(x.id).review, undefined, 'no review claim was written');
  // Another reviewer the user made takes it.
  await t.manager.commsTool(rheaToken, 'claim_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).review?.agentId, rhea.id);
});

test('each claim tool is registered once, with one description that no prompt text repeats', async () => {
  const t = await team();
  const sup = await t.manager.createSuper();
  const tools = async (executive: boolean) => {
    const server = createCommsMcpServer(async () => ({}), { executive });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    const listed = (await client.listTools()).tools;
    await client.close();
    return listed;
  };
  // The prompt texts an agent reads beside the tool descriptions: the comms rules, every role's
  // instructions (where the SuperAgent's and Hal's claim lines live once the branches are combined),
  // and the system instructions of a developer, a reviewer and the SuperAgent.
  const reviewer = await t.manager.create({ name: 'Rex', engine: 'claude', projectId: t.web.id, role: 'reviewer' });
  const prompts = [COMMS_INSTRUCTIONS, ...ROLES.map(r => roleInstructions(r.id)), roleInstructions('super'), ...[t.ada, reviewer, sup].map(a => systemInstructions(t.store.agents.get(a.id)!, null))].join('\n');
  for (const executive of [false, true]) {
    const listed = await tools(executive);
    // The wake-up tools (ACH-136) follow the same rule.
    for (const name of ['list_ready_issues', 'claim_issue', 'release_issue', 'submit_issue', 'review_issue', 'schedule_checkback', 'cancel_checkback', 'watch_issue', 'unwatch_issue']) {
      const found = listed.filter(tool => tool.name === name);
      assert.equal(found.length, 1, `${name}: registered once (${executive ? 'SuperAgent' : 'agents'})`);
      const description = found[0].description ?? '';
      assert.ok(description.length > 40, `${name}: described`);
      // No sentence of it is said again elsewhere: the tool description is the one place.
      for (const sentence of description.split(/(?<=[.:;])\s+/).filter(part => part.length >= 40)) {
        assert.ok(!prompts.includes(sentence), `${name}: "${sentence.slice(0, 60)}..." is repeated in a prompt text`);
        for (const other of listed.filter(tool => tool.name !== name)) assert.ok(!(other.description ?? '').includes(sentence), `${name}: "${sentence.slice(0, 60)}..." is repeated in ${other.name}`);
      }
    }
  }
});
