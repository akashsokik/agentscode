import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { claudeToolPolicy, superMayUse } from '../server/agents/claude.ts';
import { createCommsMcpServer } from '../server/comms/tools.ts';
import { HttpError } from '../server/errors.ts';
import type { SuperIssue } from '../shared/types.ts';
import { harness, projectDir, settle } from './helpers.ts';

// Issues phase 2 (ACH-D41, ACH-D43; proposal phase 2 and section 6.5): the agent tools take every
// field and filter, and delegate_task carries an issue. Tested through the engine's tool path
// (ALL-N5): the Claude tool policy, then the MCP server's schemas, then the IDE's handling.

function status(error: unknown): number {
  assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
  return error.status;
}

/** The SuperAgent's MCP server, wired to the real manager, as an engine calls it. */
async function team() {
  const h = harness();
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const lea = await h.manager.create({ name: 'Lea', engine: 'claude', projectId: web.id, role: 'lead' });
  const sup = await h.manager.createSuper();
  h.manager.send(sup.id, 'Run the team.');
  await settle();
  const token = h.runner(sup.id).ctx.commsToken!;
  const server = createCommsMcpServer((tool, args) => h.manager.commsTool(token, tool, args), { executive: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  /** A tool call as the engine makes it: MCP schemas first, then the IDE. Throws with the error text. */
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { type: string; text: string }[] };
    const text = result.content.map(c => c.text).join('');
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  };
  return { ...h, web, ada, lea, sup, client, mcp };
}

test('the SuperAgent\'s engine lets the issue tools and delegate_task through; other agents get no issue tools', () => {
  for (const name of ['list_issues', 'add_issue', 'update_issue', 'complete_issue', 'delegate_task']) assert.equal(superMayUse(`mcp__podcode__${name}`), true, name);
  const allowed = claudeToolPolicy({ role: 'super', autonomy: 'readonly', useMcp: false }, true).allowedTools ?? [];
  for (const name of ['list_issues', 'add_issue', 'update_issue', 'delegate_task']) assert.ok(allowed.includes(`mcp__podcode__${name}`), name);
  const dev = claudeToolPolicy({ role: 'dev', autonomy: 'full', useMcp: false }, true).allowedTools ?? [];
  assert.ok(!dev.includes('mcp__podcode__add_issue'));
});

test('the MCP schemas: new fields and filters, old status names accepted, nothing for git, branch or activity', async () => {
  const t = await team();
  const { tools } = await t.client.listTools();
  const props = (name: string) => Object.keys((tools.find(x => x.name === name)!.inputSchema as { properties: Record<string, unknown> }).properties);
  assert.deepEqual(props('list_issues').sort(), ['assignee', 'due', 'label', 'parent', 'priority', 'project', 'query', 'status']);
  for (const f of ['title', 'priority', 'due_date', 'labels', 'parent', 'assignee', 'status']) assert.ok(props('add_issue').includes(f), `add_issue ${f}`);
  for (const f of ['title', 'priority', 'due_date', 'labels', 'parent', 'relations', 'assignee', 'comment']) assert.ok(props('update_issue').includes(f), `update_issue ${f}`);
  for (const name of ['add_issue', 'update_issue']) {
    for (const f of ['branch', 'activityText', 'activity_text', 'activityRef', 'actor', 'by']) assert.ok(!props(name).includes(f), `${name} has no ${f}`);
  }
  assert.ok(props('delegate_task').includes('issue'));
  const update = tools.find(x => x.name === 'update_issue')!;
  assert.match(update.description!, /needs_you[\s\S]*the old names queued and blocked still work/);
  // ACH-131 (ALL-D17): agents claim; the SuperAgent monitors and assigns only for a stall, an urgent item or the user's ask.
  const listIssues = tools.find(x => x.name === 'list_issues')!.description!;
  assert.match(listIssues, /assignee, claim, parent/);
  assert.match(listIssues, /Agents claim ready issues themselves \(claim_issue\); you monitor: watch for claims that stall, reviews nobody picks up, failed reviews and blocked items, and give an issue to an agent yourself only for a stall, an urgent item or the user's own ask/);
  assert.doesNotMatch(listIssues, /when an agent is free, give it the next todo issue/);
  assert.match(tools.find(x => x.name === 'add_issue')!.description!, /Leave the assignee empty so an idle agent claims it once it is ready/);
  assert.match(update.description!, /\{ type: 'blocks', issue: Y \} here means this issue blocks Y[\s\S]*a new assignee ends an agent's claim/);
  assert.match(tools.find(x => x.name === 'delegate_task')!.description!, /Not for handing out the backlog: idle agents claim ready issues themselves/);
  // Validated by the schema before the IDE sees it.
  await assert.rejects(t.mcp('add_issue', { text: 'X', priority: 'asap', why: 'x' }), /priority|Invalid/i);
  await assert.rejects(t.mcp('add_issue', { text: 'X', due_date: 'tomorrow', why: 'x' }), /due_date|Invalid/i);
  await assert.rejects(t.mcp('list_issues', { due: 'someday' }), /due|Invalid/i);
});

test('add, update and list through the engine: every field, keys for refs, filters, and the agent as the actor', async () => {
  const t = await team();
  const { added: parent } = await t.mcp('add_issue', { text: 'Dark mode. All of it.', project: 'web', why: 'asked' }) as { added: SuperIssue };
  assert.equal(parent.key, 'WEB-1');
  const { added: child } = await t.mcp('add_issue', {
    text: 'Settings toggle\n\n- persists\n- follows the system', title: 'Toggle', project: 'web', status: 'backlog', priority: 'high',
    due_date: '2026-12-01', labels: ['UI'], parent: 'WEB-1', assignee: 'user', why: 'part of it',
  }) as { added: SuperIssue };
  assert.deepEqual([child.key, child.title, child.status, child.priority, child.dueDate, child.labels, child.parentId, child.forUser], ['WEB-2', 'Toggle', 'backlog', 'high', '2026-12-01', ['ui'], parent.id, true]);
  assert.equal(child.text, 'Settings toggle\n\n- persists\n- follows the system');

  // Old status names still work; refs by key; the whole relation list; a comment; the assignee by name.
  const { updated } = await t.mcp('update_issue', {
    issue_id: 'web-2', status: 'queued', relations: [{ type: 'blocks', issue: 'WEB-1' }], comment: 'Started on it.\nTwo lines.', assignee: 'Ada', labels: ['ui', 'settings'], due_date: '', why: 'go',
  }) as { updated: SuperIssue };
  // The SuperAgent's assignment is a claim (ACH-147): in progress, with Ada on it.
  assert.deepEqual([updated.status, updated.relations, updated.agentId, updated.forUser, updated.labels, updated.dueDate], ['in_progress', [{ type: 'blocks', issueId: parent.id }], t.ada.id, undefined, ['ui', 'settings'], undefined]);
  assert.equal(updated.claim?.agentId, t.ada.id);
  const comment = updated.activity.find(e => e.kind === 'comment')!;
  assert.deepEqual([comment.text, comment.by], ['Started on it.\nTwo lines.', { kind: 'super' }], 'the actor is the SuperAgent, never git');
  assert.ok(!updated.activity.some(e => e.by.kind === 'git'));
  // An agent cannot pass git-only fields: the schema drops them, so the branch stays unset.
  const sneaky = await t.mcp('update_issue', { issue_id: 'WEB-2', priority: 'low', branch: 'feat/x', activityText: 'Merged', why: 'x' }) as { updated: SuperIssue };
  assert.equal(sneaky.updated.branch, undefined);
  assert.ok(!sneaky.updated.activity.some(e => e.text === 'Merged'));
  await t.mcp('update_issue', { issue_id: 'WEB-2', parent: '', why: 'top level' });
  const cleared = await t.mcp('update_issue', { issue_id: 'WEB-1', assignee: 'none', why: 'nobody' }) as { updated: SuperIssue };
  assert.equal(cleared.updated.agentId, undefined, '"none" clears, as list_issues names it');

  const list = async (args: Record<string, unknown>) => ((await t.mcp('list_issues', args)) as { issues: (SuperIssue & { activityCount: number })[] }).issues.map(i => i.key);
  assert.deepEqual(await list({}), ['WEB-1', 'WEB-2']);
  assert.deepEqual(await list({ status: ['in_progress'], priority: ['low'] }), ['WEB-2'], 'in progress with Ada since the assignment (ACH-147)');
  assert.deepEqual(await list({ assignee: 'Ada' }), ['WEB-2']);
  assert.deepEqual(await list({ assignee: 'none' }), ['WEB-1']);
  assert.deepEqual(await list({ label: 'UI' }), ['WEB-2']);
  assert.deepEqual(await list({ project: 'ALL' }), []);
  assert.deepEqual(await list({ query: 'dark' }), ['WEB-1']);
  assert.deepEqual(await list({ due: 'none' }), ['WEB-1', 'WEB-2']);
  const [first] = ((await t.mcp('list_issues', {})) as { issues: Record<string, unknown>[] }).issues;
  assert.equal(first.activity, undefined, 'activity is left out of the list');
  assert.equal(typeof first.activityCount, 'number');
  await assert.rejects(t.mcp('update_issue', { issue_id: 'WEB-99', priority: 'low', why: 'x' }), /No issue WEB-99/);
});

test('delegate_task with an issue: the key and branch rule in the handoff, the delegation on the issue, the report logged back', async () => {
  const t = await team();
  const { added } = await t.mcp('add_issue', { text: 'Ship dark mode', project: 'web', why: 'asked' }) as { added: SuperIssue };
  const receipt = await t.mcp('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Build it', acceptance_criteria: 'Tests pass', issue: 'WEB-1' }) as { id: string; text: string };
  assert.match(receipt.text, /^Issue: WEB-1 Ship dark mode$/m);
  assert.match(receipt.text, /branch named feat\/WEB-1-<short-slug> \(for example feat\/WEB-1-ship-dark-mode\)/);
  assert.match(receipt.text, /cite WEB-1 in every commit/);
  const issue = t.manager.superView().issues.find(i => i.id === added.id)!;
  assert.deepEqual([issue.agentId, issue.delegationId], [t.ada.id, receipt.id]);
  const handoff = issue.activity.find(e => /Handed to Ada as implementation/.test(e.text ?? ''))!;
  assert.deepEqual(handoff.by, { kind: 'super' });
  // The handoff takes the claim for Ada (ACH-147), so the issue is never free while she has it as a task.
  assert.equal(issue.claim?.agentId, t.ada.id);
  assert.equal(issue.status, 'in_progress');

  await settle();
  const adaToken = t.runners.get(t.ada.id)!.at(-1)!.ctx.commsToken!;
  const report = await t.manager.commsTool(adaToken, 'report_result', { message_id: receipt.id, outcome: 'done', summary: 'Built on feat/WEB-1-ship-dark-mode.', evidence: 'npm test' }) as { id: string; text: string };
  assert.match(report.text, /^IMPLEMENTATION RESULT: DONE\n\nIssue: WEB-1 Ship dark mode\n/);
  const after = t.manager.superView().issues.find(i => i.id === added.id)!;
  const logged = after.activity.at(-1)!;
  assert.deepEqual([logged.by, logged.text], [{ kind: 'agent', id: t.ada.id }, 'Reported done: Built on feat/WEB-1-ship-dark-mode.']);
  // The same report again is the same receipt and logs nothing more.
  await t.manager.commsTool(adaToken, 'report_result', { message_id: receipt.id, outcome: 'done', summary: 'Built on feat/WEB-1-ship-dark-mode.', evidence: 'npm test' });
  assert.equal(t.manager.superView().issues.find(i => i.id === added.id)!.activity.length, after.activity.length);

  // A lead may hand out an issue too; the issue records it by that agent. An unknown issue is refused.
  t.manager.send(t.lea.id, 'Lead the review.');
  await settle();
  const leaToken = t.runners.get(t.lea.id)!.at(-1)!.ctx.commsToken!;
  await t.manager.commsTool(leaToken, 'delegate_task', { to_agent_id: t.ada.id, kind: 'review', task: 'Review it', acceptance_criteria: 'Read it', issue: added.key });
  const reviewed = t.manager.superView().issues.find(i => i.id === added.id)!;
  assert.deepEqual(reviewed.activity.at(-1)!.by, { kind: 'agent', id: t.lea.id });
  assert.match(reviewed.activity.at(-1)!.text!, /Handed to Ada as review/);
  assert.deepEqual([reviewed.agentId, reviewed.delegationId], [t.ada.id, receipt.id], 'a review leaves the implementer\'s handoff alone');
  // A lead hands out only issues of its own projects.
  const api = t.manager.addProject({ path: projectDir(t.dir, 'api') });
  const { added: other } = await t.mcp('add_issue', { text: 'API work', project: api.id, why: 'x' }) as { added: SuperIssue };
  await assert.rejects(t.manager.commsTool(leaToken, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'X', acceptance_criteria: 'Y', issue: other.key }), e => status(e) === 403);
  await assert.rejects(t.mcp('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'X', acceptance_criteria: 'Y', issue: 'WEB-9' }), /No issue WEB-9/);
});

test('a plain delegate_task (no issue) is unchanged', async () => {
  const t = await team();
  const receipt = await t.mcp('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Build it', acceptance_criteria: 'Tests pass' }) as { text: string };
  assert.doesNotMatch(receipt.text, /Issue:|feat\//);
});

test('relations survive a removed target through the tools: drop one, add one, keep the gone one; list_issues marks it (Ivy M1)', async () => {
  const t = await team();
  const add = async (text: string) => ((await t.mcp('add_issue', { text, project: 'web', why: 'x' })) as { added: SuperIssue }).added;
  const a = await add('A'); const b = await add('B'); const c = await add('C'); const d = await add('D');
  await t.mcp('update_issue', { issue_id: a.key, relations: [{ type: 'related', issue: b.key }, { type: 'blocks', issue: c.key }], why: 'x' });
  t.manager.removeIssue(b.id);
  const listed = ((await t.mcp('list_issues', { query: 'A' })) as { issues: { key: string; relations: { issueId: string; key?: string; gone?: true }[] }[] }).issues.find(i => i.key === a.key)!;
  assert.deepEqual(listed.relations.map(r => [r.issueId, r.key, r.gone]), [[b.id, undefined, true], [c.id, c.key, undefined]]);
  // Resend the list as list_issues gave it, without C and with D: the gone B is kept by its id.
  const { updated } = await t.mcp('update_issue', { issue_id: a.key, relations: [{ type: 'related', issue: b.id }, { type: 'blocks', issue: d.key }], why: 'x' }) as { updated: SuperIssue };
  assert.deepEqual(updated.relations, [{ type: 'related', issueId: b.id }, { type: 'blocks', issueId: d.id }]);
  // A removed issue that was not already related is still refused.
  t.manager.removeIssue(c.id);
  await assert.rejects(t.mcp('update_issue', { issue_id: a.key, relations: [{ type: 'blocks', issue: c.id }], why: 'x' }), /No issue/);
  // Label limits match the store's: at most 10, each at most 30 characters.
  await assert.rejects(t.mcp('update_issue', { issue_id: a.key, labels: Array.from({ length: 11 }, (_, i) => `l${i}`), why: 'x' }), /labels|Invalid|10/i);
  await assert.rejects(t.mcp('update_issue', { issue_id: a.key, labels: ['x'.repeat(31)], why: 'x' }), /labels|Invalid|30/i);
});

test('an issue removed while its handoff is sent: the handoff stands, no error to retry on (Ivy L2)', async () => {
  const t = await team();
  const { added } = await t.mcp('add_issue', { text: 'Gone soon', project: 'web', why: 'x' }) as { added: SuperIssue };
  const store = (t.manager as unknown as { superStore: { updateIssue: (...a: unknown[]) => unknown } }).superStore;
  const real = store.updateIssue.bind(store);
  store.updateIssue = () => { throw new HttpError(404, 'No issue with that id.'); };
  try {
    const receipt = await t.mcp('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Build it', acceptance_criteria: 'Tests pass', issue: added.key }) as { text: string };
    assert.match(receipt.text, /Issue: WEB-1 Gone soon/);
  } finally { store.updateIssue = real; }
});
