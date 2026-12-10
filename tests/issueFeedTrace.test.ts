import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { SuperStore } from '../server/superAgent.ts';
import type { Agent } from '../shared/types.ts';
import { harness, projectDir, settle, type Harness } from './helpers.ts';

// ACH-425 (R11-5e): the TypeScript oracle for the issues' updates feed in Rust (core/issue_feed.rs).
// The real manager runs a team through claims, progress, submits, reviews, failures, releases,
// comments, links, reports and batches; each run of its issueFeed is recorded as what it read (the
// agents' feed fields, the projects' leads, the messages, the issues, what it had seen) and what it did
// (the agents' feed fields after, its notes for the SuperAgent, the batches it was told were over, its
// batch wake-ups). Ids are named stably; times are left out (the feed reads none). The Rust replay
// (issue_feed_tests.rs) must do the same from the same input, byte for byte.
//
//   PODCODE_WRITE_GOLDEN=1 node --test tests/issueFeedTrace.test.ts   rewrites the fixture

const GOLDEN = new URL('./fixtures/issues/issue-feed.json', import.meta.url);
const USER = { kind: 'user' } as const;
const TIMES = new Set(['at', 'createdAt', 'updatedAt', 'claimedAt', 'leaseUntil', 'ts', 'lastActiveAt', 'finishedAt', 'dueDate', 'doneAt']);
const FEED_FIELDS = ['issueUpdates', 'ledUpdates', 'heldNotes'] as const;

type Manager = {
  issueFeed(): void;
  superStore: SuperStore;
  watcher: { note(e: { agentId: string; key: string; text: string }): void };
  wakeForBatch(id: string, text: string): void;
  feedSeen: Map<string, number>;
};

async function working(h: Harness, agent: Agent): Promise<string> {
  h.manager.send(agent.id, 'Keep going.');
  await settle();
  return h.runner(agent.id).ctx.commsToken!;
}

function withoutTimes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimes);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([k]) => !TIMES.has(k) && !k.endsWith('At')).map(([k, v]) => [k, withoutTimes(v)]));
  return value;
}

test('the issues\' updates feed, recorded for the Rust replay', { timeout: 120_000 }, async () => {
  const h = harness({}, { claimClock: () => Date.UTC(2026, 11, 1, 10, 0) });
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const api = h.manager.addProject({ path: projectDir(h.dir, 'api') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'claude', projectId: web.id });
  const dee = await h.manager.create({ name: 'Dee', engine: 'claude', projectId: web.id, role: 'custom' });
  const lea = await h.manager.create({ name: 'Lea', engine: 'claude', projectId: web.id, role: 'lead' });
  const rhea = await h.manager.create({ name: 'Rhea', engine: 'claude', projectIds: null, role: 'reviewer' });
  const cy = await h.manager.create({ name: 'Cy', engine: 'claude', projectId: api.id });
  const sup = await h.manager.createSuper();
  const tokens = new Map<string, string>();
  for (const agent of [ada, bo, dee, lea, rhea, cy, sup]) tokens.set(agent.id, await working(h, agent));
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  const m = h.manager as unknown as Manager;
  const store = m.superStore;
  const add = (text: string, projectId: string | null = web.id) => { h.manager.addIssue({ text, projectId }); return store.issues().find(i => i.text === text)!; };
  const work = async (agent: Agent) => { tokens.set(agent.id, await working(h, agent)); };

  // ---- the recorder around issueFeed -------------------------------------------------------------
  const runs: unknown[] = [];
  const feed = m.issueFeed.bind(h.manager);
  const agentsNow = () => [...h.store.agents.values()].map(a => ({ id: a.id, name: a.name, role: a.role, projectIds: a.projectIds, ...(a.stoppedByUser ? { stoppedByUser: true } : {}), ...Object.fromEntries(FEED_FIELDS.filter(f => a[f] !== undefined).map(f => [f, a[f]])) }));
  m.issueFeed = () => {
    const fresh = store.issues().filter(i => i.activity.length > (m.feedSeen.get(i.id) ?? 0));
    const input = {
      agents: agentsNow(),
      projects: [...h.store.projects.values()].map(p => ({ id: p.id, name: p.name, ...(p.leadId ? { leadId: p.leadId } : {}) })),
      messages: h.store.messages.map(x => ({ id: x.id, toAgentId: x.toAgentId })),
      // Only issues with new events (the feed skips the rest), and how many it had seen of each.
      // As pairs: an all-digit id would come first as an object key.
      seen: fresh.map(i => [i.id, m.feedSeen.get(i.id) ?? 0]),
      issues: withoutTimes(fresh),
    };
    const notes: unknown[] = [];
    const wakes: unknown[] = [];
    let batches: unknown[] = [];
    const { note } = m.watcher;
    const finish = store.finishBatches;
    const wake = m.wakeForBatch;
    m.watcher.note = e => { notes.push({ agentId: e.agentId, key: e.key, text: e.text }); note.call(m.watcher, e); };
    store.finishBatches = () => { const out = finish.call(store); batches = withoutTimes(out) as unknown[]; return out; };
    m.wakeForBatch = (id, text) => { wakes.push({ leadId: id, text }); wake.call(h.manager, id, text); };
    try {
      feed();
    } finally {
      m.watcher.note = note;
      store.finishBatches = finish;
      m.wakeForBatch = wake;
    }
    const after = agentsNow().map(a => ({ id: a.id, ...Object.fromEntries(FEED_FIELDS.filter(f => (a as Record<string, unknown>)[f] !== undefined).map(f => [f, (a as Record<string, unknown>)[f]])) }));
    const changed = JSON.stringify(after) !== JSON.stringify(input.agents.map(a => ({ id: a.id, ...Object.fromEntries(FEED_FIELDS.filter(f => (a as Record<string, unknown>)[f] !== undefined).map(f => [f, (a as Record<string, unknown>)[f]])) })));
    if (changed || notes.length || wakes.length || batches.length || (input.issues as unknown[]).length) {
      runs.push({ input, batches, out: { agents: after, notes, wakes } });
    }
  };

  // ---- no lead: the SuperAgent hears the work -----------------------------------------------------
  const first = add('Before a lead');
  await call(ada, 'claim_issue', { issue_id: first.key });
  await call(ada, 'post_progress', { issue_id: first.key, note: `Started. ${'A long note. '.repeat(30)}` });
  await call(ada, 'submit_issue', { issue_id: first.key, note: 'Ready.' });
  // The review: Rhea takes it; the developer comments; the SuperAgent moves it; Rhea fails it.
  await call(rhea, 'claim_issue', { issue_id: first.key });
  h.manager.updateIssue(first.id, { comment: 'The user looked: one more test, please.' });
  await call(rhea, 'review_issue', { issue_id: first.key, verdict: 'failed', findings: 'A test is missing.' });
  // Back with Ada: the user links it and gives it a parent; then the user releases it.
  const parent = add('The parent issue', web.id);
  h.manager.updateIssue(first.id, { relations: [{ type: 'blocks', issueId: parent.id }] });
  h.manager.updateIssue(first.id, { parentId: parent.id });
  h.manager.issueAction(first.id, 'release');
  // A failure, with a long title and reason.
  const long = add('A very long title for an issue that goes on and on '.repeat(3).trim());
  await call(bo, 'claim_issue', { issue_id: long.key });
  await call(bo, 'fail_issue', { issue_id: long.key, reason: `No access to the bucket. ${'Tried again. '.repeat(30)}` });
  // An issue in another project, and one in none.
  const other = add('Rate limit the API', api.id);
  await call(cy, 'claim_issue', { issue_id: other.key });
  await call(sup, 'complete_issue', { issue_id: other.key, why: 'Merged.' });

  // ---- a lead: Dee hears web's work; the lead's own doing is not echoed ----------------------------
  h.manager.setProjectLead(web.id, dee.id, USER);
  await work(dee);
  const x = add('Port the parser');
  const y = add('Port the printer');
  await call(ada, 'claim_issue', { issue_id: x.key });
  await call(ada, 'post_progress', { issue_id: x.key, note: 'Halfway.' });
  await call(ada, 'submit_issue', { issue_id: x.key });
  await call(bo, 'claim_issue', { issue_id: y.key });
  await call(bo, 'fail_issue', { issue_id: y.key, reason: 'No access.' });
  await call(sup, 'complete_issue', { issue_id: x.key, why: 'Reviewed and merged.' });
  const z = add('Port the lexer');
  await call(dee, 'claim_issue', { issue_id: z.key });
  // A report on an issue, told to the lead; one sent to the lead itself, not.
  const dark = add('Ship dark mode');
  const receipt = await call(sup, 'delegate_task', { to_agent_id: ada.id, kind: 'implementation', task: 'Build it', acceptance_criteria: 'Tests pass', issue: dark.key });
  await settle();
  await work(ada);
  await call(ada, 'report_result', { message_id: receipt.id, outcome: 'done', summary: 'Built on feat/dark-mode.', evidence: 'npm test' });
  h.manager.setProjectLead(web.id, lea.id, USER);
  await work(lea);
  const toggle = add('Ship the toggle');
  const own = await call(lea, 'delegate_task', { to_agent_id: bo.id, kind: 'implementation', task: 'Build the toggle', acceptance_criteria: 'Tests pass', issue: toggle.key });
  await settle();
  await work(bo);
  await call(bo, 'report_result', { message_id: own.id, outcome: 'done', summary: 'Toggle built.', evidence: 'npm test' });

  // ---- batches: the lead's own, one with no lead, one made before a lead was picked -----------------
  h.manager.setProjectLead(web.id, dee.id, USER);
  await work(dee);
  const made = await call(dee, 'create_issues', { issues: [{ ref: 'a', text: 'First part' }, { ref: 'b', text: 'Second part' }, { ref: 'c', text: 'Third part' }] });
  const [a, b, c] = made.created as { id: string; key: string }[];
  await call(ada, 'claim_issue', { issue_id: a.key });
  h.manager.updateIssue(a.id, { status: 'done' });
  await call(bo, 'claim_issue', { issue_id: b.key });
  await call(bo, 'fail_issue', { issue_id: b.key, reason: 'Blocked.' });
  h.manager.updateIssue(c.id, { status: 'canceled' });
  await settle();
  h.manager.setProjectLead(web.id, null, USER);
  await work(lea);
  const old = await call(lea, 'create_issues', { issues: [{ ref: 'd', text: 'Fourth part' }] });
  const [d] = old.created as { id: string; key: string }[];
  await call(ada, 'claim_issue', { issue_id: d.key });
  h.manager.updateIssue(d.id, { status: 'done' });
  await settle();
  const legacy = await call(lea, 'create_issues', { issues: [{ ref: 'e', text: 'Fifth part' }] });
  const [e] = legacy.created as { id: string; key: string }[];
  h.manager.setProjectLead(web.id, dee.id, USER);
  await call(ada, 'claim_issue', { issue_id: e.key });
  h.manager.updateIssue(e.id, { status: 'done' });
  await settle();
  // A stopped lead: the SuperAgent stands in.
  await h.manager.stop(dee.id);
  const late = add('After the stop');
  await call(bo, 'claim_issue', { issue_id: late.key });

  // ---- stable names for the ids ---------------------------------------------------------------------
  let text = JSON.stringify({ runs }, null, 2);
  const names = new Map<string, string>();
  for (const agent of h.store.agents.values()) names.set(agent.id, `agent-${agent.name.toLowerCase()}`);
  for (const project of h.store.projects.values()) names.set(project.id, `project-${project.name}`);
  for (const issue of store.issues()) {
    names.set(issue.id, `issue-${issue.key}`);
    if (issue.batch && !names.has(issue.batch.id)) names.set(issue.batch.id, `batch-from-${issue.key}`);
  }
  h.store.messages.forEach((x, n) => names.set(x.id, `message-${n + 1}`));
  // Longest first, so no id is replaced inside another.
  for (const [id, name] of [...names].sort((p, q) => q[0].length - p[0].length)) text = text.split(id).join(name);
  text = `${text}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') {
    fs.mkdirSync(new URL('.', GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, text);
  }
  const golden = fs.readFileSync(GOLDEN, 'utf8');
  assert.equal(text, golden, 'tests/fixtures/issues/issue-feed.json is stale: PODCODE_WRITE_GOLDEN=1 node --test tests/issueFeedTrace.test.ts');
  assert.ok(runs.length > 20, `${runs.length} feed runs`);
});
