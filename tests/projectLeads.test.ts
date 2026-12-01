import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { HttpError } from '../server/errors.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import { LOCAL_ONLY_ROUTES, REMOTE_ROUTES, remoteEvent, remoteSnapshot } from '../server/remoteRoutes.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { updatePrompt, type SuperStore } from '../server/superAgent.ts';
import { contextSections, CONTEXT_SECTIONS, refreshedContext, type PromptContext } from '../server/agents/runner.ts';
import { agentLeadsText, BATCH_OVER_PROMPT, LEAD_CHAIN, LEAD_USER_ONLY, roleInstructions, SUPER_LEADS, SUPER_LEADS_UPDATE, superLeadsText } from '../shared/roles.ts';
import type { Agent, Project, SuperIssue } from '../shared/types.ts';
import { remoteId } from '../shared/machines.ts';
import type { PeerMessage } from '../shared/types.ts';
import { harness, projectDir, settle, type Harness } from './helpers.ts';

// ACH-138 (docs/ACH-138-project-leads.md, ALL-D18): the user picks one lead per project. Its workers'
// updates and batch_finished go to the lead; with no lead, or no project, to the SuperAgent, which
// stands in. Only the user sets a lead. Through commsTool and the app's routes, as in use.

const status = (error: unknown) => (error instanceof HttpError ? error.status : -1);
const message = (error: unknown) => (error as Error).message;
const storeOf = (h: { manager: AgentManager }) => (h.manager as unknown as { superStore: SuperStore }).superStore;
const pendingNotes = (h: { manager: AgentManager }) => (h.manager as unknown as { watcher: { pending: { agentId: string; key: string; text: string }[] } }).watcher.pending;
const leadsOf = (h: { manager: AgentManager }, agent: Agent) => (h.manager as unknown as { promptContext(a: Agent): PromptContext }).promptContext(agent).leads ?? '';
const USER = { kind: 'user' } as const;
const CLAIM_PROMPT = 'Ready issues from PodCode';

async function working(h: Harness, agent: Agent): Promise<string> {
  h.manager.send(agent.id, 'Keep going.');
  await settle();
  return h.runner(agent.id).ctx.commsToken!;
}

/**
 * Two projects. On web: Ada and Bo (developers), Dee (role Custom: the one the user will pick as lead,
 * so not an agent PodCode prompts to claim), Lea (role Lead). On api: Cy (a developer). And the SuperAgent.
 */
async function team() {
  const clock = { now: Date.UTC(2026, 11, 1, 10, 0) };
  const h = harness({}, { claimClock: () => clock.now });
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const api = h.manager.addProject({ path: projectDir(h.dir, 'api') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'claude', projectId: web.id });
  const dee = await h.manager.create({ name: 'Dee', engine: 'claude', projectId: web.id, role: 'custom' });
  const lea = await h.manager.create({ name: 'Lea', engine: 'claude', projectId: web.id, role: 'lead' });
  const cy = await h.manager.create({ name: 'Cy', engine: 'claude', projectId: api.id });
  const sup = await h.manager.createSuper();
  const tokens = new Map<string, string>();
  for (const agent of [ada, bo, dee, lea, cy, sup]) tokens.set(agent.id, await working(h, agent));
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  const add = (text: string, projectId: string | null = web.id) => { h.manager.addIssue({ text, projectId }); return storeOf(h).issues().find(i => i.text === text)!; };
  const issue = (id: string) => storeOf(h).issue(id);
  const idle = async (agent: Agent) => { h.runner(agent.id).complete(); await settle(); };
  const work = async (agent: Agent) => { tokens.set(agent.id, await working(h, agent)); };
  const updates = (agent: Agent) => h.store.agents.get(agent.id)?.issueUpdates ?? [];
  const project = (id: string) => h.store.projects.get(id)!;
  /** What the SuperAgent's watcher holds about the issues: feed lines and batches. */
  const superHears = () => pendingNotes(h).filter(n => n.key.startsWith('issue-feed:') || n.key.startsWith('batch:'));
  const clearNotes = () => { pendingNotes(h).length = 0; };
  return { ...h, clock, web, api, ada, bo, dee, lea, cy, sup, tokens, call, add, issue, idle, work, updates, project, superHears, clearNotes };
}

async function served<T>(t: { manager: AgentManager }, run: (http: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>, key: string) => Promise<T>): Promise<T> {
  const auth = new UserKey();
  const server = createApp(t.manager, undefined, undefined, auth).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const http = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    return await run(http, auth.token);
  } finally {
    server.close();
  }
}

test('the user sets and clears a project\'s lead over HTTP; it is saved with the project, sent to the app, and read back from disk', async () => {
  const t = await team();
  assert.equal(t.project(t.web.id).leadId, undefined, 'no lead to begin with');
  await served(t, async (http, key) => {
    const set = await http('PATCH', `/api/projects/${t.web.id}/lead`, { leadId: t.dee.id }, { [USER_HEADER]: key });
    assert.equal(set.status, 200);
    assert.equal(((await set.json()) as Project).leadId, t.dee.id, 'the answer is the project');
    assert.equal(t.project(t.web.id).leadId, t.dee.id);
    assert.equal(t.project(t.api.id).leadId, undefined, 'one project only');
    // Told to the app as a project event, the one the picker reads.
    const event = t.events.filter(e => e.type === 'project').at(-1) as { type: 'project'; project: Project };
    assert.deepEqual([event.project.id, event.project.leadId], [t.web.id, t.dee.id]);
    // The role is the user's own setting: picking a lead does not change it.
    assert.equal(t.store.agents.get(t.dee.id)!.role, 'custom');
    // On disk, as the next start reads it.
    t.store.flush();
    const reloaded = new Store(t.store.dataDir);
    reloaded.load();
    assert.equal(reloaded.projects.get(t.web.id)!.leadId, t.dee.id);
    // Another agent replaces it: at most one lead per project.
    assert.equal((await http('PATCH', `/api/projects/${t.web.id}/lead`, { leadId: t.lea.id }, { [USER_HEADER]: key })).status, 200);
    assert.equal(t.project(t.web.id).leadId, t.lea.id);
    // Cleared with null.
    const cleared = await http('PATCH', `/api/projects/${t.web.id}/lead`, { leadId: null }, { [USER_HEADER]: key });
    assert.equal(cleared.status, 200);
    assert.equal('leadId' in ((await cleared.json()) as Project), false);
    assert.equal(t.project(t.web.id).leadId, undefined);
    t.store.flush();
    const again = new Store(t.store.dataDir);
    again.load();
    assert.equal(again.projects.get(t.web.id)!.leadId, undefined);
    // A rename (the route a paired device may call) never touches the lead, whatever it is sent.
    t.manager.setProjectLead(t.web.id, t.dee.id, USER);
    assert.equal((await http('PATCH', `/api/projects/${t.web.id}`, { name: 'web two', leadId: t.ada.id }, { [USER_HEADER]: key })).status, 200);
    assert.deepEqual([t.project(t.web.id).name, t.project(t.web.id).leadId], ['web two', t.dee.id]);
  });
});

test('only the user sets a lead: the SuperAgent and agents get 403, an agent\'s token on the route gets 401, and the route is local only', async () => {
  const t = await team();
  // The one writer refuses anyone but the user.
  assert.throws(() => t.manager.setProjectLead(t.web.id, t.dee.id, { kind: 'super' }), e => status(e) === 403 && message(e) === LEAD_USER_ONLY);
  assert.throws(() => t.manager.setProjectLead(t.web.id, t.dee.id, { kind: 'agent', id: t.dee.id }), e => status(e) === 403);
  // Clearing is setting too.
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  assert.throws(() => t.manager.setProjectLead(t.web.id, null, { kind: 'super' }), e => status(e) === 403);
  assert.equal(t.project(t.web.id).leadId, t.dee.id, 'still Dee');
  t.manager.setProjectLead(t.web.id, null, USER);
  // No tool sets it: a guessed tool name is refused for the SuperAgent and for agents alike, with why.
  for (const agent of [t.sup, t.dee, t.lea, t.ada]) {
    await assert.rejects(t.call(agent, 'set_project_lead', { project: 'web', agent_id: t.dee.id }), e => status(e) === 403 && /Only the user picks a project's lead/.test(message(e)), agent.name);
  }
  // The SuperAgent's own commands cannot carry one either.
  await t.call(t.sup, 'update_agent', { agent_id: t.dee.id, role: 'lead', why: 'Trying to make a lead.' });
  assert.equal(t.project(t.web.id).leadId, undefined, 'a role is not a project\'s lead');
  // The route is the user's: no key, an agent's comms token, the SuperAgent's token. Each refused, nothing set.
  await served(t, async (http, key) => {
    const path = `/api/projects/${t.web.id}/lead`;
    assert.equal((await http('PATCH', path, { leadId: t.dee.id })).status, 401, 'no key');
    for (const agent of [t.dee, t.sup]) {
      assert.equal((await http('PATCH', path, { leadId: t.dee.id }, { authorization: `Bearer ${t.tokens.get(agent.id)}` })).status, 401, `${agent.name}'s comms token`);
      assert.equal((await http('PATCH', path, { leadId: t.dee.id }, { [USER_HEADER]: t.tokens.get(agent.id)! })).status, 401, `${agent.name}'s token as the key`);
    }
    assert.equal(t.project(t.web.id).leadId, undefined);
    assert.equal((await http('PATCH', path, { leadId: t.dee.id }, { [USER_HEADER]: key })).status, 200, 'the user, with the key');
  });
  // A paired device never reaches it: local only, so the remote listener never registers it.
  assert.ok(LOCAL_ONLY_ROUTES['PATCH /api/projects/:id/lead']);
  assert.ok(!REMOTE_ROUTES.includes('PATCH /api/projects/:id/lead'));
  // It sees who leads, read only: the project goes out whole in its snapshot and in project events.
  assert.equal(remoteSnapshot(t.manager.snapshot()).projects.find(p => p.id === t.web.id)!.leadId, t.dee.id);
  assert.equal((remoteEvent({ type: 'project', project: t.project(t.web.id) }) as { project: Project }).project.leadId, t.dee.id);
});

test('an invalid lead is refused: an agent not on the project, the SuperAgent, an unknown agent or project, a malformed id', async () => {
  const t = await team();
  // Cy works on api, not web.
  assert.throws(() => t.manager.setProjectLead(t.web.id, t.cy.id, USER), e => status(e) === 400 && /Cy does not work on web/.test(message(e)));
  // The SuperAgent works across every project, and still cannot lead one.
  assert.throws(() => t.manager.setProjectLead(t.web.id, t.sup.id, USER), e => status(e) === 400 && /The SuperAgent cannot be a project's lead/.test(message(e)));
  assert.throws(() => t.manager.setProjectLead(t.web.id, 'no-such-agent', USER), e => status(e) === 404);
  assert.throws(() => t.manager.setProjectLead('no-such-project', t.dee.id, USER), e => status(e) === 404);
  for (const bad of [42, {}, [t.dee.id], undefined, true]) assert.throws(() => t.manager.setProjectLead(t.web.id, bad, USER), e => status(e) === 400, String(bad));
  // An agent on a paired machine: refused with why, so a project's issue updates never leave this machine (ACH-D145).
  assert.throws(() => t.manager.setProjectLead(t.web.id, remoteId('mach_0a1b2c3d', t.dee.id), USER), e => status(e) === 400 && /An agent on a paired machine cannot lead a project here/.test(message(e)));
  assert.equal(t.project(t.web.id).leadId, undefined, 'nothing was set');
  // Over HTTP the refusal is the same sentence the app can show.
  await served(t, async (http, key) => {
    const refused = await http('PATCH', `/api/projects/${t.web.id}/lead`, { leadId: t.cy.id }, { [USER_HEADER]: key });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: string }).error, /Cy does not work on web/);
  });
  // An agent on every project works on each of them, so it can lead one.
  const all = await t.manager.create({ name: 'Zed', engine: 'claude', projectIds: null });
  assert.equal(t.manager.setProjectLead(t.api.id, all.id, USER).leadId, all.id);
  // Cy joins web as a second project: now valid there.
  await t.idle(t.cy);
  await t.manager.update(t.cy.id, { projectIds: [t.api.id, t.web.id] });
  assert.equal(t.manager.setProjectLead(t.web.id, t.cy.id, USER).leadId, t.cy.id);
});

test('with a lead, a worker\'s updates reach the lead and not the SuperAgent; with no lead, or no project, they reach the SuperAgent', async () => {
  const t = await team();
  // No lead yet: the SuperAgent stands in, as before ACH-138.
  const first = t.add('Before a lead');
  await t.call(t.ada, 'claim_issue', { issue_id: first.key });
  await t.call(t.ada, 'post_progress', { issue_id: first.key, note: 'Started.' });
  assert.deepEqual(t.superHears().map(n => n.key).sort(), [`issue-feed:${first.id}:claim`, `issue-feed:${first.id}:progress`]);
  for (const agent of [t.dee, t.lea]) assert.deepEqual(t.updates(agent), [], `${agent.name} leads nothing`);
  await t.call(t.ada, 'release_issue', { issue_id: first.key });
  t.clearNotes();

  // The user picks Dee for web.
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  await t.idle(t.dee);
  const deeTurns = t.runner(t.dee.id).sent.length;
  const x = t.add('Port the parser');
  const y = t.add('Port the printer');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'post_progress', { issue_id: x.key, note: 'Halfway.' });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  await t.call(t.bo, 'claim_issue', { issue_id: y.key });
  await t.call(t.bo, 'fail_issue', { issue_id: y.key, reason: 'No access to the bucket.' });
  for (const pattern of [`Ada claimed ${x.key}`, `Ada on ${x.key} "Port the parser": Halfway\\.`, `Ada submitted ${x.key}`, `Bo claimed ${y.key}`, `Bo failed ${y.key} "Port the printer": No access to the bucket\\.`]) {
    assert.ok(t.updates(t.dee).some(u => new RegExp(pattern).test(u)), `the lead hears: ${pattern}`);
  }
  assert.deepEqual(t.superHears(), [], 'the SuperAgent hears none of it');
  assert.deepEqual(t.updates(t.lea), [], 'an agent with the Lead role that does not lead web hears nothing');
  assert.equal(t.runner(t.dee.id).sent.length, deeTurns, 'feed lines start no turn for the lead');
  // What the SuperAgent does itself is told to the lead (not echoed to the SuperAgent).
  await t.call(t.sup, 'complete_issue', { issue_id: x.key, why: 'Reviewed and merged.' });
  assert.ok(t.updates(t.dee).some(u => u.includes(`${x.key} "Port the parser" is done (the SuperAgent)`)));
  assert.deepEqual(t.superHears(), []);
  // The lead's own doing is not echoed to it, and still not sent to the SuperAgent.
  const z = t.add('Port the lexer');
  await t.work(t.dee);
  const before = t.updates(t.dee).length;
  await t.call(t.dee, 'claim_issue', { issue_id: z.key });
  assert.equal(t.updates(t.dee).length, before, 'no echo to the lead');
  assert.deepEqual(t.superHears(), []);
  // The lead's next turn opens with them, once.
  const opened = (t.manager as unknown as { withIssueUpdates(id: string, text: string): string }).withIssueUpdates(t.dee.id, 'Next.');
  assert.match(opened, /^Issue updates since your last turn/);
  assert.deepEqual(t.updates(t.dee), []);
  assert.equal(t.store.agents.get(t.dee.id)!.ledUpdates, undefined, 'read: nothing is left to hand over');
  await t.manager.stop(t.dee.id);
  assert.deepEqual(pendingNotes(t).filter(n => n.key.startsWith('lead-update:')), [], 'a stop after reading hands nothing over');
  await t.work(t.dee);
  t.clearNotes();

  // Another project has no lead: the SuperAgent hears it, the web lead does not.
  const other = t.add('Rate limit the API', t.api.id);
  await t.call(t.cy, 'claim_issue', { issue_id: other.key });
  assert.deepEqual(t.superHears().map(n => n.key), [`issue-feed:${other.id}:claim`]);
  assert.deepEqual(t.updates(t.dee), []);
  t.clearNotes();
  // An issue in no project: the SuperAgent, even while web has a lead.
  const loose = t.add('Tidy the notes', null);
  const all = await t.manager.create({ name: 'Zed', engine: 'claude', projectIds: null });
  t.tokens.set(all.id, await working(t, all));
  await t.call(all, 'claim_issue', { issue_id: loose.key });
  assert.deepEqual(t.superHears().map(n => n.key), [`issue-feed:${loose.id}:claim`]);
  assert.deepEqual(t.updates(t.dee), []);
  t.clearNotes();

  // The lead cleared by the user: back to the SuperAgent at once.
  t.manager.setProjectLead(t.web.id, null, USER);
  const w = t.add('Port the linter');
  await t.call(t.bo, 'claim_issue', { issue_id: w.key });
  assert.deepEqual(t.superHears().map(n => n.key), [`issue-feed:${w.id}:claim`]);
  assert.deepEqual(t.updates(t.dee), []);
});

test('batch_finished reaches the project\'s lead, wakes it once and asks for a rollup to the SuperAgent; with no lead it reaches the SuperAgent', async () => {
  const t = await team();
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  // The project's lead creates a batch whatever its role (Dee's is Custom, not Lead).
  const made = await t.call(t.dee, 'create_issues', { issues: [{ ref: 'a', text: 'First part' }, { ref: 'b', text: 'Second part', needs: ['a'] }] });
  const [a, b] = made.created as { id: string; key: string }[];
  await t.idle(t.dee);
  const wakes = (agent: Agent) => t.runner(agent.id).sent.filter(s => s.task?.summary === 'Batch finished');
  t.clearNotes();
  t.manager.updateIssue(a.id, { status: 'done' });
  assert.equal(wakes(t.dee).length, 0, 'one is still open');
  assert.equal(t.updates(t.dee).filter(l => l.includes(`${a.key} "First part" is done`)).length, 1, 'the lead that made the batch hears each line once, not twice');
  t.manager.updateIssue(b.id, { status: 'canceled' });
  await settle();
  const lines = t.updates(t.dee).filter(l => l.startsWith('batch_finished'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`batch_finished: your batch of 2 \\(${a.key}, ${b.key}\\) is over: 1 done, 0 failed, 1 canceled`));
  assert.equal(wakes(t.dee).length, 1, 'the idle lead gets one turn');
  // Its turn asks for the rollup, to the SuperAgent.
  assert.equal(wakes(t.dee)[0].text.endsWith(BATCH_OVER_PROMPT), true);
  assert.match(BATCH_OVER_PROMPT, /send the SuperAgent a short rollup with send_message: what is done, what failed or was canceled, and what is left/);
  assert.deepEqual(t.superHears(), [], 'not the SuperAgent: it hears the lead\'s rollup');
  // The rollup itself is plain mail to the SuperAgent, which any agent may send.
  await t.call(t.dee, 'send_message', { to_agent_id: t.sup.id, text: 'Rollup: first part done, second canceled.' });
  assert.ok(t.store.messages.some(m => m.fromAgentId === t.dee.id && m.toAgentId === t.sup.id && /Rollup/.test(m.text)));
  // Once per batch.
  t.manager.updateIssue(b.id, { status: 'todo' });
  t.manager.updateIssue(b.id, { status: 'done' });
  await settle();
  assert.equal(wakes(t.dee).length, 1);

  // No lead (the user clears it): a role-Lead agent's batch is told to it and to the SuperAgent, as before.
  t.manager.setProjectLead(t.web.id, null, USER);
  const old = await t.call(t.lea, 'create_issues', { issues: [{ ref: 'c', text: 'Third part' }] });
  const [c] = old.created as { id: string; key: string }[];
  await t.idle(t.lea);
  t.clearNotes();
  t.manager.updateIssue(c.id, { status: 'done' });
  await settle();
  assert.ok(t.superHears().some(n => n.key.startsWith('batch:') && /Lea's batch of 1/.test(n.text)), 'the SuperAgent stands in');
  assert.equal(wakes(t.lea).length, 1, 'and its creator still hears its own batch');

  // A batch made before the lead was picked: once web has a lead, the lead hears it (as someone else's
  // batch), its creator still hears its own, and the SuperAgent does not.
  const legacy = await t.call(t.lea, 'create_issues', { issues: [{ ref: 'd', text: 'Fourth part' }] });
  const [d] = legacy.created as { id: string; key: string }[];
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  await t.idle(t.dee);
  (t.manager as unknown as { withIssueUpdates(id: string, text: string): string }).withIssueUpdates(t.dee.id, '');
  await t.idle(t.lea);
  t.clearNotes();
  // Its updates too: a worker's claim in that batch is told to the lead and to the maker, once each, and not to the SuperAgent.
  await t.call(t.ada, 'claim_issue', { issue_id: d.key });
  for (const agent of [t.dee, t.lea]) assert.equal(t.updates(agent).filter(l => l.startsWith(`Ada claimed ${d.key}`)).length, 1, `${agent.name} hears the claim once`);
  assert.deepEqual(t.superHears(), []);
  t.manager.updateIssue(d.id, { status: 'done' });
  await settle();
  assert.ok(t.updates(t.dee).some(l => new RegExp(`^batch_finished: Lea's batch of 1 \\(${d.key}\\)`).test(l)), 'the project\'s lead');
  assert.ok(t.updates(t.lea).some(l => new RegExp(`^batch_finished: your batch of 1 \\(${d.key}\\)`).test(l)), 'its creator');
  assert.deepEqual(t.superHears(), []);
  // One wake per batch: the lead. The creator, idle too, gets its line and no turn.
  assert.equal(wakes(t.dee).length, 2, 'the lead: its own batch earlier, and this one');
  assert.equal(wakes(t.lea).length, 1, 'the creator is not woken for a batch in a led project');
  assert.equal(t.runner(t.lea.id).busy, false);
});

test('a report_result logged on an issue is told to the project\'s lead, not when it was sent to the lead, and never as a feed line where there is no lead', async () => {
  const t = await team();
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  const x = t.add('Ship dark mode');
  // The SuperAgent hands it to Ada; Ada reports to the SuperAgent. The lead hears of the report.
  const receipt = await t.call(t.sup, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Build it', acceptance_criteria: 'Tests pass', issue: x.key });
  await settle();
  await t.work(t.ada);
  t.clearNotes();
  await t.call(t.ada, 'report_result', { message_id: receipt.id, outcome: 'done', summary: 'Built on feat/dark-mode.', evidence: 'npm test' });
  assert.ok(t.updates(t.dee).some(u => u.includes(`Ada on ${x.key} "Ship dark mode": Reported done: Built on feat/dark-mode.`)), 'the lead hears the report');
  assert.deepEqual(t.superHears(), [], 'no feed line for the SuperAgent: the report itself went to it');
  // A lead that delegates a slice gets the report as mail: no second copy in its updates. Delegating
  // stays with the Lead role (and the SuperAgent), so the user picks Lea here; Dee, without that role, cannot.
  const y = t.add('Ship the toggle');
  await assert.rejects(t.call(t.dee, 'delegate_task', { to_agent_id: t.bo.id, kind: 'implementation', task: 'Build the toggle', acceptance_criteria: 'Tests pass', issue: y.key }), e => status(e) === 403, 'leading a project does not give delegate_task');
  t.manager.setProjectLead(t.web.id, t.lea.id, USER);
  const own = await t.call(t.lea, 'delegate_task', { to_agent_id: t.bo.id, kind: 'implementation', task: 'Build the toggle', acceptance_criteria: 'Tests pass', issue: y.key });
  await settle();
  await t.work(t.bo);
  const before = t.updates(t.lea).filter(u => u.includes('Reported')).length;
  await t.call(t.bo, 'report_result', { message_id: own.id, outcome: 'done', summary: 'Toggle built.', evidence: 'npm test' });
  assert.equal(t.updates(t.lea).filter(u => u.includes('Reported')).length, before, 'the report was sent to the lead itself');
  assert.ok(t.store.messages.some(m => m.fromAgentId === t.bo.id && m.toAgentId === t.lea.id), 'as mail');
  // No lead: a report makes no feed line at all, as before.
  t.manager.setProjectLead(t.web.id, null, USER);
  const z = t.add('Ship the picker');
  const third = await t.call(t.sup, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Build the picker', acceptance_criteria: 'Tests pass', issue: z.key });
  await settle();
  await t.work(t.ada);
  t.clearNotes();
  await t.call(t.ada, 'report_result', { message_id: third.id, outcome: 'done', summary: 'Picker built.', evidence: 'npm test' });
  assert.ok(!t.superHears().some(n => n.key.endsWith(':report')), 'unled: as today');
});

test('a removed lead clears leadId and falls back to the SuperAgent, which is told once; so does a lead that leaves the project', async () => {
  const t = await team();
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  t.manager.setProjectLead(t.api.id, t.cy.id, USER);
  const x = t.add('Port the parser');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  assert.deepEqual(t.superHears(), [], 'led: the SuperAgent hears nothing');
  // Dee is removed.
  t.clearNotes();
  await t.manager.remove(t.dee.id);
  assert.equal(t.project(t.web.id).leadId, undefined, 'cleared');
  assert.equal(t.project(t.api.id).leadId, t.cy.id, 'another project keeps its lead');
  const told = pendingNotes(t).filter(n => n.key === `lead-cleared:${t.web.id}`);
  assert.equal(told.length, 1, 'told once');
  assert.match(told[0].text, /^Dee led web and was removed\. web has no lead now, so you stand in: its issue updates come to you\. Only the user picks a lead\.$/);
  // The app hears the project without a lead.
  const event = t.events.filter(e => e.type === 'project').at(-1) as { type: 'project'; project: Project };
  assert.deepEqual([event.project.id, 'leadId' in event.project], [t.web.id, false]);
  // On disk too.
  t.store.flush();
  const reloaded = new Store(t.store.dataDir);
  reloaded.load();
  assert.equal(reloaded.projects.get(t.web.id)!.leadId, undefined);
  // Routing falls back at once: the next update goes to the SuperAgent.
  await t.call(t.ada, 'post_progress', { issue_id: x.key, note: 'Still going.' });
  assert.deepEqual(t.superHears().map(n => n.key), [`issue-feed:${x.id}:progress`]);
  // Removing someone who led nothing tells nothing.
  t.clearNotes();
  await t.manager.remove(t.lea.id);
  assert.deepEqual(pendingNotes(t).filter(n => n.key.startsWith('lead-cleared:')), []);

  // Cy leaves api (its projects change to web only): api has no lead, and the SuperAgent is told once.
  await t.idle(t.cy);
  t.clearNotes();
  await t.manager.update(t.cy.id, { projectIds: [t.web.id] });
  assert.equal(t.project(t.api.id).leadId, undefined);
  const left = pendingNotes(t).filter(n => n.key === `lead-cleared:${t.api.id}`);
  assert.equal(left.length, 1);
  assert.match(left[0].text, /^Cy led api and no longer works on it\. api has no lead now, so you stand in/);
  // A change that keeps the project keeps the lead.
  t.manager.setProjectLead(t.web.id, t.cy.id, USER);
  await t.manager.update(t.cy.id, { projectIds: [t.web.id, t.api.id] });
  assert.equal(t.project(t.web.id).leadId, t.cy.id);
});

test('at start, a lead that no longer exists or no longer works on the project is cleared', async () => {
  const t = await team();
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  t.manager.setProjectLead(t.api.id, t.cy.id, USER);
  await t.manager.shutdown();
  const store = new Store(t.store.dataDir);
  store.load();
  assert.equal(store.projects.get(t.web.id)!.leadId, t.dee.id, 'kept across a restart');
  // By the next start Dee is gone (its state lost, say); Cy is still there.
  store.agents.delete(t.dee.id);
  const available = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const restarted = new AgentManager(store, { broadcast: () => {} }, { claude: available, codex: available, orcacode: available, antigravity: available }, {});
  restarted.init();
  assert.equal(store.projects.get(t.web.id)!.leadId, undefined, 'Dee no longer exists');
  assert.equal(store.projects.get(t.api.id)!.leadId, t.cy.id, 'a lead that is still valid stays');
  assert.ok(pendingNotes({ manager: restarted }).some(n => n.key === `lead-cleared:${t.web.id}` && /^Its lead led web and was removed/.test(n.text)));
  await restarted.shutdown();
});

test('a stopped lead keeps the user\'s pick while the SuperAgent stands in: its unread updates pass to the SuperAgent, and routing returns on restart with nothing told twice', async () => {
  const t = await team();
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  const x = t.add('Port the parser');
  await t.idle(t.dee);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'post_progress', { issue_id: x.key, note: 'Halfway.' });
  const unread = [...t.updates(t.dee)];
  assert.deepEqual(unread.map(u => u.replace(/ ".*/, '')), [`Ada claimed ${x.key}`, `Ada on ${x.key}`], 'two lines wait for the idle lead');
  assert.deepEqual(t.superHears(), [], 'the SuperAgent has neither');
  t.clearNotes();
  await t.manager.stop(t.dee.id);
  assert.equal(t.project(t.web.id).leadId, t.dee.id, 'the pick stays');
  const told = pendingNotes(t).filter(n => n.key.startsWith(`lead-stopped:${t.dee.id}:`));
  assert.equal(told.length, 1, 'the SuperAgent is told once');
  assert.match(told[0].text, /^Dee, lead of web, was stopped\. You stand in as its lead until the user restarts Dee/);
  // The switch: what the lead had not read is the SuperAgent's now, after the notice and in order, and no longer the lead's.
  const handed = pendingNotes(t).filter(n => n.key.startsWith(`lead-update:${t.dee.id}:`));
  assert.deepEqual(handed.map(n => n.text), unread);
  // Each is keyed by the time of the handover and its place in it (the claim clock), never by a count kept in memory.
  assert.deepEqual(handed.map(n => n.key), [`lead-update:${t.dee.id}:${t.clock.now}:0`, `lead-update:${t.dee.id}:${t.clock.now}:1`]);
  assert.ok(pendingNotes(t).indexOf(told[0]) < pendingNotes(t).indexOf(handed[0]), 'the notice comes first');
  assert.deepEqual(t.updates(t.dee), [], 'nothing waits on the stopped lead');
  assert.equal(t.store.agents.get(t.dee.id)!.ledUpdates, undefined);
  // A second Stop says nothing new and hands nothing twice.
  t.clearNotes();
  await t.manager.stop(t.dee.id);
  assert.deepEqual(pendingNotes(t), []);
  // While stopped: the SuperAgent hears the project, the lead does not.
  await t.call(t.ada, 'post_progress', { issue_id: x.key, note: 'Three quarters.' });
  assert.deepEqual(t.superHears().map(n => n.key), [`issue-feed:${x.id}:progress`]);
  assert.deepEqual(t.updates(t.dee), []);
  // Stopping an agent that leads nothing tells nothing.
  await t.manager.stop(t.bo.id);
  assert.deepEqual(pendingNotes(t).filter(n => n.key.startsWith('lead-stopped:') || n.key.startsWith('lead-update:')), []);
  // The user gives Dee a new task: it leads again, from here on. Nothing from before the switch comes back to it.
  t.clearNotes();
  await t.work(t.dee);
  assert.deepEqual(t.updates(t.dee), [], 'no duplicate of what the SuperAgent was handed or heard');
  await t.call(t.ada, 'post_progress', { issue_id: x.key, note: 'Nearly there.' });
  assert.deepEqual(t.superHears(), [], 'not the SuperAgent any more');
  assert.equal(t.updates(t.dee).length, 1);
  assert.match(t.updates(t.dee)[0], /Nearly there\./);
  // A second stop, later, is told again: each stop has its own notice.
  t.clock.now += 60_000;
  await t.manager.stop(t.dee.id);
  const keys = pendingNotes(t).filter(n => n.key.startsWith(`lead-stopped:${t.dee.id}:`)).map(n => n.key);
  assert.equal(keys.length, 1);
  assert.notEqual(keys[0], told[0].key, 'a new key for the new stop');
  assert.deepEqual(pendingNotes(t).filter(n => n.key.startsWith('lead-update:')).map(n => n.text.replace(/.*: /, '')), ['Nearly there.'], 'and its one unread line is handed over');
});

test('a removed lead\'s unread updates pass to the SuperAgent; one that leaves a project hands over that project\'s only; a replaced lead hands them to the new lead', async () => {
  const t = await team();
  // Dee leads web and api (it works on both).
  await t.idle(t.dee);
  await t.manager.update(t.dee.id, { projectIds: [t.web.id, t.api.id] });
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  t.manager.setProjectLead(t.api.id, t.dee.id, USER);
  const x = t.add('Port the parser');
  const y = t.add('Rate limit the API', t.api.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.cy, 'claim_issue', { issue_id: y.key });
  assert.equal(t.updates(t.dee).length, 2);
  // Dee leaves api: api's line goes to the SuperAgent, web's stays with Dee, who still leads web.
  t.clearNotes();
  await t.manager.update(t.dee.id, { projectIds: [t.web.id] });
  assert.deepEqual(pendingNotes(t).filter(n => n.key.startsWith('lead-update:')).map(n => n.text.replace(/ ".*/, '')), [`Cy claimed ${y.key}`]);
  assert.deepEqual(t.updates(t.dee).map(u => u.replace(/ ".*/, '')), [`Ada claimed ${x.key}`]);
  // The user replaces Dee with Lea on web: Lea gets what Dee had not read; the SuperAgent does not.
  t.clearNotes();
  await t.idle(t.lea);
  t.manager.setProjectLead(t.web.id, t.lea.id, USER);
  assert.deepEqual(t.updates(t.lea).map(u => u.replace(/ ".*/, '')), [`Ada claimed ${x.key}`]);
  assert.deepEqual(t.updates(t.dee), []);
  assert.deepEqual(pendingNotes(t).filter(n => n.key.startsWith('lead-update:')), []);
  // Lea is removed with that line unread: the SuperAgent gets it, after the notice.
  await t.manager.remove(t.lea.id);
  const cleared = pendingNotes(t).find(n => n.key === `lead-cleared:${t.web.id}`)!;
  const handed = pendingNotes(t).filter(n => n.key.startsWith(`lead-update:${t.lea.id}:`));
  assert.deepEqual(handed.map(n => n.text.replace(/ ".*/, '')), [`Ada claimed ${x.key}`]);
  assert.ok(pendingNotes(t).indexOf(cleared) < pendingNotes(t).indexOf(handed[0]));
  // The user clears a lead: its unread lines go to the SuperAgent.
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  await t.call(t.ada, 'post_progress', { issue_id: x.key, note: 'Halfway.' });
  t.clearNotes();
  t.manager.setProjectLead(t.web.id, null, USER);
  assert.equal(pendingNotes(t).filter(n => n.key.startsWith(`lead-update:${t.dee.id}:`)).length, 1);
  assert.deepEqual(t.updates(t.dee), []);
  // Lines an agent holds as a batch's maker, not as a lead, are its own and are never handed on.
  const lia = await t.manager.create({ name: 'Lia', engine: 'claude', projectId: t.api.id, role: 'lead' });
  t.tokens.set(lia.id, await working(t, lia));
  const made = (await t.call(lia, 'create_issues', { issues: [{ ref: 'a', text: 'Own batch' }] })).created as { key: string }[];
  await t.idle(lia);
  await t.call(t.cy, 'claim_issue', { issue_id: made[0].key });
  assert.equal(t.updates(lia).length, 1);
  t.clearNotes();
  await t.manager.stop(lia.id);
  assert.equal(t.updates(lia).length, 1, 'kept: the SuperAgent heard this one already, api has no lead');
  assert.deepEqual(pendingNotes(t).filter(n => n.key.startsWith('lead-update:')), []);
});

test('who creates a batch: a project\'s lead whatever its role; in a led project nobody else; with no lead, an agent with the Lead role, as before', async () => {
  const t = await team();
  const one = (ref: string) => ({ issues: [{ ref, text: `Part ${ref}` }] });
  // No lead: Lea (role Lead) creates one, as before; Dee and Ada (without that role) are refused.
  assert.equal(((await t.call(t.lea, 'create_issues', one('a'))).created as unknown[]).length, 1);
  for (const agent of [t.dee, t.ada]) await assert.rejects(t.call(agent, 'create_issues', one('x')), e => status(e) === 403 && message(e) === 'Only a lead creates issues in a batch.', agent.name);
  // The user picks Dee: Dee creates one though its role is not Lead; Lea is refused, told who leads.
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  const made = (await t.call(t.dee, 'create_issues', one('b'))).created as { id: string }[];
  assert.equal(t.issue(made[0].id).batch?.leadId, t.dee.id);
  await assert.rejects(t.call(t.lea, 'create_issues', one('c')), e => status(e) === 403 && message(e) === 'Dee leads web: only a project\'s lead creates a batch there.');
  await assert.rejects(t.call(t.ada, 'create_issues', one('d')), e => status(e) === 403);
  // Leading web gives nothing in api: Dee does not work there, and Cy (a developer, api has no lead) is not a lead.
  await assert.rejects(t.call(t.dee, 'create_issues', { project: 'api', ...one('e') }), e => status(e) === 403 && /only in a project you work on/.test(message(e)));
  await assert.rejects(t.call(t.cy, 'create_issues', one('f')), e => status(e) === 403);
  // An agent that leads one project and also works on another, unled one is not a lead there.
  await t.idle(t.dee);
  await t.manager.update(t.dee.id, { projectIds: [t.web.id, t.api.id] });
  await t.work(t.dee);
  await assert.rejects(t.call(t.dee, 'create_issues', { project: 'api', ...one('g') }), e => status(e) === 403 && message(e) === 'Only a lead creates issues in a batch.');
  // A plan-only lead hears the updates but cannot create a batch.
  await t.manager.update(t.dee.id, { autonomy: 'readonly' });
  await assert.rejects(t.call(t.dee, 'create_issues', one('h')), e => status(e) === 403 && /Plan-only/.test(message(e)));
  // Cleared: Lea creates batches again.
  t.manager.setProjectLead(t.web.id, null, USER);
  assert.equal(((await t.call(t.lea, 'create_issues', one('i'))).created as unknown[]).length, 1);
});

test('the prompts say who reports to whom: the leads section for the lead, its workers and the SuperAgent, and the role and update texts', async () => {
  const t = await team();
  // Until the user picks a lead, nobody's instructions gain anything.
  for (const agent of [t.dee, t.ada, t.cy, t.sup]) assert.equal(leadsOf(t, agent), '', agent.name);
  t.manager.setProjectLead(t.web.id, t.dee.id, USER);
  // The lead.
  assert.equal(leadsOf(t, t.dee), agentLeadsText(['web'], []));
  assert.match(leadsOf(t, t.dee), /^The user picked you as the lead of web \(ALL-D18\)\. Split the work there into claimable issues with create_issues[\s\S]*come to you as issue updates at your next turn\. Send the SuperAgent a rollup with send_message when a batch is over or work is blocked\. You do not merge: the SuperAgent merges after a reviewer's pass\.$/);
  // Its workers, on that project only.
  assert.equal(leadsOf(t, t.ada), agentLeadsText([], [{ project: 'web', lead: 'Dee' }]));
  assert.match(leadsOf(t, t.ada), /^Dee leads web \(the user's pick, ALL-D18\): it hears your claims, progress and results there\. Bring blockers on that work to Dee with send_message; choices beyond your task still go to the SuperAgent\.$/);
  assert.equal(leadsOf(t, t.cy), '', 'api has no lead: the SuperAgent stands in, as before');
  // The SuperAgent: who leads what, and where it stands in.
  assert.equal(leadsOf(t, t.sup), superLeadsText([{ project: 'web', lead: 'Dee', stopped: false }]));
  assert.match(leadsOf(t, t.sup), /^Project leads, picked by the user \(ALL-D18\); you never pick or change one:\n- web: Dee\nA lead splits its project's work into issues and hears its workers' claims, progress, results and batch_finished; it sends you a rollup\. You stand in as lead for every other project and for issues in no project: their updates come to you\./);
  await t.manager.stop(t.dee.id);
  assert.match(leadsOf(t, t.sup), /\n- web: Dee \(stopped: you stand in until the user restarts it\)\n/);
  // It is one of the sections refreshed mid-session, so a pick reaches a running session at its next turn.
  assert.ok(CONTEXT_SECTIONS.includes('leads'));
  assert.equal(contextSections(t.ada, t.web, { leads: 'Dee leads web.' }).leads, 'Dee leads web.');
  assert.match(refreshedContext({ leads: 'Dee leads web.' }, 'Hi'), /^Since this session started, the following changed\. It replaces what you were given before:\n\nDee leads web\.\n\n---\n\nHi$/);
  assert.match(refreshedContext({ leads: '' }, 'Hi'), /No project you work on has a lead now: the SuperAgent stands in as lead \(ALL-D18\)\./);
  // A lead of two projects, and a worker with two leads.
  assert.match(agentLeadsText(['web', 'api'], []), /the lead of web and api \(ALL-D18\)/);
  assert.equal(agentLeadsText([], [{ project: 'web', lead: 'Dee' }, { project: 'api', lead: 'Cy' }]).split('\n').length, 2);
  assert.equal(superLeadsText([]), '');
  // The role texts and the SuperAgent's update turn carry the chain, in one wording each.
  assert.ok(roleInstructions('lead').includes(LEAD_CHAIN));
  assert.match(LEAD_CHAIN, /Workers report to their project's lead, and a lead reports to the SuperAgent, which merges after a reviewer's pass\./);
  assert.ok(roleInstructions('super').includes(SUPER_LEADS));
  assert.equal(SUPER_LEADS, 'A project\'s lead, which only the user picks, splits that project\'s work and sends you a rollup; with no lead, and for issues in no project, you stand in as lead.');
  // The role texts are defaults: generic, with no decision ids (tests/superPrompt.test.ts keeps the SuperAgent's within its budget).
  for (const text of [SUPER_LEADS, LEAD_CHAIN]) assert.doesNotMatch(text, /\b[A-Z]{2,5}-[DN]\d+/);
  assert.ok(updatePrompt([], [], Date.UTC(2026, 11, 1, 10, 0), [] as SuperIssue[]).includes(SUPER_LEADS_UPDATE));
  assert.match(SUPER_LEADS_UPDATE, /A project's lead follows its own project and sends you a rollup; you stand in as lead where a project has none and for issues in no project, so those updates come to you\. Only the user picks a lead\./);
  for (const r of ['dev', 'reviewer', 'tester', 'planner', 'scout', 'custom'] as const) assert.ok(!roleInstructions(r).includes(LEAD_CHAIN), `${r} is not told it leads`);
});

test('a lead is never prompted to claim in the project it leads; elsewhere, and by hand, it claims like its role', async () => {
  const clock = { now: Date.UTC(2026, 11, 1, 10, 0) };
  const h = harness({}, { claimClock: () => clock.now });
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const api = h.manager.addProject({ path: projectDir(h.dir, 'api') });
  // Eve is a developer on both projects; the user picks her to lead web. Nobody else is there to take the work.
  const eve = await h.manager.create({ name: 'Eve', engine: 'claude', projectIds: [web.id, api.id] });
  await h.manager.createSuper();
  h.manager.setProjectLead(web.id, eve.id, USER);
  const prompts = () => h.runner(eve.id).sent.filter(s => s.task?.summary === CLAIM_PROMPT);
  const token = await working(h, eve);
  h.runner(eve.id).complete();
  await settle();
  // A ready issue in the project she leads: no prompt, on the change or on the minute tick.
  h.manager.addIssue({ text: 'Split me among the workers', projectId: web.id });
  await settle();
  (h.manager as unknown as { promptIdleToClaim(): void }).promptIdleToClaim();
  await settle();
  assert.equal(prompts().length, 0, 'not for her own project');
  // A ready issue in the project she only works on: prompted, as any developer.
  h.manager.addIssue({ text: 'Rate limit the API', projectId: api.id });
  await settle();
  assert.equal(prompts().length, 1);
  assert.match(prompts()[0].text, /API-1 "Rate limit the API" is ready for you/);
  // By hand she may still claim in her own project.
  const store = storeOf(h);
  const own = store.issues().find(i => i.text === 'Split me among the workers')!;
  const mid = h.runner(eve.id).ctx.commsToken ?? token;
  const claimed = await h.manager.commsTool(mid, 'claim_issue', { issue_id: own.key }) as { claimed: SuperIssue };
  assert.equal(claimed.claimed.claim?.agentId, eve.id);
  assert.ok(((await h.manager.commsTool(mid, 'list_ready_issues', {})) as { issues: SuperIssue[] }).issues.every(i => i.id !== own.id));
  // No longer the lead: she is prompted for web's issues again.
  h.manager.setProjectLead(web.id, null, USER);
  await h.manager.commsTool(mid, 'release_issue', { issue_id: own.key });
  h.runner(eve.id).complete();
  await settle();
  assert.ok(prompts().some(p => new RegExp(`${own.key} "Split me among the workers" is ready for you`).test(p.text)), 'web is like any project for her now');
});

test('a batch\'s needs write into another project\'s issues only where its maker leads that project, or it has no lead', async () => {
  const t = await team();
  // Lea (role Lead) works on web and api. api is led by Cy; web has no lead.
  await t.idle(t.lea);
  await t.manager.update(t.lea.id, { projectIds: [t.web.id, t.api.id] });
  await t.work(t.lea);
  const theirs = t.add('Rate limit the API', t.api.id);
  const count = () => storeOf(t).issues().length;
  const one = { issues: [{ ref: 'a', text: 'Show the limit', needs: [theirs.key] }] };
  // api has no lead: the need writes the blocks relation, as before.
  const first = (await t.call(t.lea, 'create_issues', one)).created as { id: string }[];
  assert.ok(t.issue(theirs.id).relations.some(r => r.type === 'blocks' && r.issueId === first[0].id));
  // The user picks Cy for api: Lea's batch in web may no longer add a dependency to api's issue.
  t.manager.setProjectLead(t.api.id, t.cy.id, USER);
  const before = { issues: count(), relations: t.issue(theirs.id).relations.length, activity: t.issue(theirs.id).activity.length };
  await assert.rejects(t.call(t.lea, 'create_issues', { issues: [{ ref: 'b', text: 'Show the quota', needs: [theirs.key] }] }),
    e => status(e) === 403 && message(e) === `Cy leads api: only a project's lead adds a dependency to its issues, so the batch cannot need ${theirs.key}.`);
  assert.deepEqual({ issues: count(), relations: t.issue(theirs.id).relations.length, activity: t.issue(theirs.id).activity.length }, before, 'nothing was written');
  // Needs inside the batch, and on an issue of a project with no lead, are untouched by the rule.
  const local = t.add('Port the parser');
  const ok = (await t.call(t.lea, 'create_issues', { issues: [{ ref: 'c', text: 'Part c', needs: [local.key] }, { ref: 'd', text: 'Part d', needs: ['c'] }] })).created as unknown[];
  assert.equal(ok.length, 2);
  // The lead of api itself may: Cy leads api, so its own batch there needs api's issue.
  const mine = (await t.call(t.cy, 'create_issues', { issues: [{ ref: 'e', text: 'Document the limit', needs: [theirs.key] }] })).created as { id: string }[];
  assert.ok(t.issue(theirs.id).relations.some(r => r.type === 'blocks' && r.issueId === mine[0].id));
});

test('paired-machine mail is never routed to a lead: not a message to a worker, and not a paired machine\'s report on an issue (ACH-D145)', async () => {
  const t = await team();
  t.manager.setProjectLead(t.web.id, t.lea.id, USER);
  await t.idle(t.lea);
  const leaTurns = t.runner(t.lea.id).sent.length;
  // Mail from an agent on a paired machine to a worker of the led project.
  const mailbox = (t.manager as unknown as { mailbox: { fromPeer(device: string, m: Record<string, unknown>): PeerMessage } }).mailbox;
  await t.idle(t.ada);
  mailbox.fromPeer('dev_paired1', { id: 'c-1', fromAgentId: 'rex', fromName: 'Rex', toAgentId: t.ada.id, text: 'Can you look at the export bug on my machine?', expectsReply: false });
  await settle();
  assert.deepEqual(t.updates(t.lea), [], 'the lead hears nothing of it');
  assert.equal(t.runner(t.lea.id).sent.length, leaTurns, 'and gets no turn');
  // A report from a paired machine's agent, logged on an issue of the led project: it reaches the agent
  // it answered (as mail), and is not a line for the lead. The same report by a local agent is.
  const x = t.add('Ship dark mode');
  const receipt = await t.call(t.sup, 'delegate_task', { to_agent_id: t.bo.id, kind: 'implementation', task: 'Build it', acceptance_criteria: 'Tests pass', issue: x.key });
  await settle();
  const log = (agentId: string, id: string) => (t.manager as unknown as { logReportOnIssue(agentId: string, requestId: string, report: { outcome: string; summary: string }, sent: PeerMessage): PeerMessage })
    .logReportOnIssue(agentId, receipt.id as string, { outcome: 'done', summary: 'Built on their machine.' }, { id, toAgentId: t.sup.id } as PeerMessage);
  const lines = () => t.updates(t.lea).filter(u => u.includes('Reported done'));
  log(remoteId('mach_0a1b2c3d', 'rex'), 'remote-report-1');
  assert.equal(t.issue(x.id).activity.at(-1)!.text, 'Reported done: Built on their machine.', 'logged on the issue, as before');
  assert.deepEqual(lines(), [], 'a paired machine\'s report is not routed to the lead');
  log(t.bo.id, 'local-report-1');
  assert.equal(lines().length, 1, 'a local agent\'s report is');
});
