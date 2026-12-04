import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { REFS_GUIDANCE, systemInstructions } from '../server/agents/runner.ts';
import { createCommsMcpServer } from '../server/comms/tools.ts';
import { updatePrompt } from '../server/superAgent.ts';
import { autonomyInstructions, SOUL_LINE_TO } from '../shared/autonomy.ts';
import { AGENT_DECIDE, CLAIM_WHEN_IDLE, REVIEW_WHEN_IDLE, roleInstructions, SUPER_PRESET } from '../shared/roles.ts';
import type { Agent, SuperIssue } from '../shared/types.ts';

// ACH-70 / ACH-D96: a fresh SuperAgent (empty memory and user.md) knows every feature it has and
// staffs work from the team it has, in a prompt that stays within its size budget.

const role = roleInstructions('super');
const fresh = () => systemInstructions(
  { id: 's', name: 'SuperAgent', role: 'super', instructions: SUPER_PRESET.instructions, home: '/tmp/home', projectIds: null } as unknown as Agent,
  null,
  { projects: [{ name: 'app', path: '/tmp/app' }], autonomy: autonomyInstructions('full', { deleteData: true, outsideAccounts: true, removeUserAgents: true, forcePush: true }, false) },
);
/** Each pattern must match somewhere in the text: a concept, not one exact wording. */
const covers = (text: string, concepts: Record<string, RegExp>) => {
  for (const [name, pattern] of Object.entries(concepts)) assert.match(text, pattern, name);
};

test('staffing: the team first, an idle agent that fits, a new one only with a reason, slices, no duplicates or removals', () => {
  covers(role, {
    'list_agents before staffing': /list_agents[^.]*(before|start)[^.]*create_agent/,
    'an idle agent that fits': /idle agent[^.]*role, engine and project/,
    'reviewers review, testers test': /reviewer to review[^.]*tester to run tests/,
    'a new agent only when needed, with why': /Create an agent only when none fits[^.]*busy[^.]*cannot wait[^.]*why/,
    'no near-duplicates': /near-duplicate/,
    'file-ownership slices': /slices[^.]*own[^.]*files/,
    'no removing without asking, its own too': /Never remove[^.]*any agent without the user's yes first \(ask_user with for_action\)[^.]*including ones you created/,
  });
  assert.match(SUPER_PRESET.instructions, /staff work from the team/);
});

test('the standard flow: issues, tasks with criteria and a pull-latest step, review before merge, demos for looks, status in percent', () => {
  covers(role, {
    'issues, not GitHub issues': /issues backlog[^.]*not GitHub issues/,
    'user-asked work becomes issues at once': /user asks for work, add its issues in the same turn/,
    'acceptance criteria': /acceptance criteria/,
    'pull latest first': /pull the latest/,
    'merge only a pass from the user\'s reviewer': /merge only what a reviewer the user made passed/,
    'never a made-up reviewer for a merge': /never create a reviewer to gate a merge/,
    'tests to a tester': /test runs to a tester/,
    'demo, walkthrough, OK for looks': /HTML demo[^.]*walkthrough[^.]*OK/,
    'status in percent': /percent[^.]*per workstream/,
    'user rules become decisions': /record it as a decision/,
  });
});

test('a fresh SuperAgent\'s whole prompt names every feature it has', () => {
  const text = fresh();
  for (const feature of [
    'list_issues', 'delegate_task', 'take_action', 'ask_user', 'create_channel', 'post_to_channel', 'decision_add', 'note_add', 'ref_search',
    'create_walkthrough', 'browser_open', 'app_screenshot', 'propose_routine', 'list_routines', 'run_check', 'gh_runs', 'gh_pr', 'gh_issues',
    'read_transcript', 'openui-lang', 'mermaid', 'remember', 'scope "user"', 'new session', 'stop a runaway turn',
  ]) assert.ok(text.includes(feature), feature);
});

test('every tool the role names is one the SuperAgent really has', async () => {
  const server = createCommsMcpServer(async () => ({}), { executive: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  const registered = new Set((await client.listTools()).tools.map(t => t.name));
  const named = new Set(role.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []);
  // Words with underscores that are values, not tools.
  for (const value of ['needs_you', 'in_progress', 'in_review', 'for_action', 'look_ok', 'walkthrough_id', 'stopped_agent', 'agent_id', 'approved_ask_id']) named.delete(value);
  assert.ok(named.size >= 15, `found ${named.size}`);
  for (const name of named) assert.ok(registered.has(name), `${name} is not registered`);
  await client.close();
});

test('the defaults stay generic and within budget', () => {
  // The shared text's own examples of an id (such as ACH-D7, ALL-N2) are the only ids allowed.
  const whole = fresh().replace(/such as ACH-D7|ACH-D7, ALL-N2/g, '');
  assert.doesNotMatch(whole, /\b(Ada|Bo|Cy|Dee|Eli|Fen|Gus|Hal|Ivy|Rhea)\b/, 'no agent names');
  assert.doesNotMatch(whole, /agent-comms-harness|orca|brain-dump|\b[A-Z]{2,5}-[DN]\d+/, 'no projects or decision ids');
  assert.doesNotMatch(whole, /This replaces|rule in your role instructions/, 'no pointer to a rule that is not there');
  // Measured on ACH-70: role 3276 -> 4447 characters, a fresh whole prompt 10749 -> 11940.
  // ACH-120 (decide by default, ALL-D15): role 4447 -> 5055, a fresh whole prompt -> 12779; with the
  // stopped-agent ask (Kai's review), role 5234 and the whole prompt 13006.
  // ACH-138 (project leads, ALL-D18): one sentence on who reports to whom (SUPER_LEADS, 161 characters),
  // role 5240 -> 5402 and the whole prompt 13065 -> 13227. Who leads what is in the leads section,
  // which a fresh SuperAgent with no leads does not have.
  // ACH-205 (engine room, ACH-D185): one line on checking each engine's usage before staffing
  // (ENGINE_ROOM, 209 characters), role 5402 -> 5612 and the whole prompt 13227 -> 13437.
  // ACH-222 (merging through take_action with the issue, ACH-213): one line (SUPER_MERGE, 218 characters),
  // role 5612 -> 5831 and the whole prompt 13437 -> 13656.
  assert.ok(role.length <= 5890, `role ${role.length} characters`);
  assert.ok(fresh().length <= 13_710, `whole ${fresh().length} characters`);
});

test('an update turn monitors: agents claim, it watches, and assigns only for a stall, an urgent item or the user\'s ask (ACH-131, ALL-D17)', () => {
  const now = Date.UTC(2026, 11, 1, 9, 0);
  const base = { title: 'Do it', text: 'Do it', projectId: null, priority: 'none', labels: [], order: 0, createdAt: now, updatedAt: now, by: 'super' };
  const blocker = { ...base, id: 'i1', key: 'X-1', status: 'in_progress', relations: [{ type: 'blocks', issueId: 'i2' }] };
  const blocked = { ...base, id: 'i2', key: 'X-2', status: 'todo', relations: [] };
  const claimed = { ...base, id: 'i3', key: 'X-3', status: 'in_progress', relations: [], agentId: 'a1', claim: { agentId: 'a1', claimedAt: now - 95 * 60_000, leaseUntil: now + 60_000 } };
  const done = { ...base, id: 'i4', key: 'X-4', status: 'done', relations: [{ type: 'blocks', issueId: 'i3' }] };
  const update = updatePrompt([], [], now, [blocker, blocked, claimed, done] as unknown as SuperIssue[]);
  assert.match(update, /Open issues, in order\. Agents claim ready ones themselves; you monitor: watch for a claim that stalls, a review nobody picks up, a failed review or a blocked item\. Assign one yourself only for a stall, an urgent item or the user's own ask:/);
  // What it watches, on each line: how long a claim has run, and what open issue blocks it. A done blocker is cleared.
  assert.match(update, /\] X-2 todo, blocked by X-1: Do it/);
  assert.match(update, /\] X-3 in_progress, claimed 1 h 35 min ago: Do it/);
  assert.doesNotMatch(update, /X-4/, 'done issues are left out');
  assert.match(update, /You monitor the team: idle agents claim ready issues themselves\. Step in where work stalls, loops or fails review, take the steps your Autonomy section allows \(merges through take_action after a reviewer's pass, restarts\) and tell the user what changed\./);
  // It no longer hands out the next issue.
  assert.doesNotMatch(update, /free agent|give the next todo|delegate_task with its issue|mark it in_progress/);
  // Even with no open issues, the turn says it monitors.
  assert.match(updatePrompt([], [], now, []), /You monitor the team: idle agents claim ready issues themselves/);
});

test('the SuperAgent role monitors and assigns only when needed; every other role claims when idle (ACH-131, ALL-D17)', () => {
  covers(role, {
    'monitors, does not hand out': /You monitor; you do not hand out work: idle agents claim ready issues themselves and submit them for review/,
    'what it watches': /watch claims that stall or loop, reviews nobody picks up, failed reviews and blocked items/,
    'nudge, do not pick': /nudge an idle agent to claim \(send_message\) when ready issues wait/,
    'assign only when needed': /Assign directly \(update_issue with the assignee, or delegate_task with the issue\) only for a stall, an urgent item or the user's own ask/,
    'a reviewer picks up a submitted issue; it steps in only if nobody does': /a free reviewer the user made picks up a submitted issue \(in_review\) itself, with no hand-off from you; step in \(delegate_task, review, with the issue\) only if nobody picks it up, and merge only what a reviewer the user made passed/,
  });
  assert.doesNotMatch(role, /hand it out in the same turn|mark the next todo issue in_progress|Never hand out an issue/);
  assert.match(SUPER_PRESET.instructions, /you monitor it while idle agents claim ready issues themselves, keep the overview/);
  assert.doesNotMatch(role, /claim_issue/, 'the SuperAgent does not claim');
  // Every other role claims the next ready issue when idle, with Lux's tools, and still brings choices to the SuperAgent.
  assert.match(CLAIM_WHEN_IDLE, /list_ready_issues, then claim_issue \(atomic; if another agent got it first, take the next\)[\s\S]*submit_issue with the branch and commit in its note: that puts it in review, a reviewer picks it up, and the SuperAgent merges after a pass[\s\S]*release_issue with a note/);
  assert.doesNotMatch(CLAIM_WHEN_IDLE + role, /has it reviewed|starts a review|send its branch and commit to a reviewer/, 'no SuperAgent hand-off for a review');
  // A reviewer picks up a review first: claim_issue takes it, review_issue gives the verdict on the branch and full commit.
  assert.match(REVIEW_WHEN_IDLE, /When you are free, pick up an issue submitted for review \(in_review\) yourself: list_ready_issues shows those first, and claim_issue on one takes its review\. Review its branch and commit, then review_issue with passed or failed, naming the branch and full commit; the SuperAgent merges after a pass/);
  assert.ok(roleInstructions('reviewer').includes(REVIEW_WHEN_IDLE), 'the reviewer reviews when idle');
  assert.ok(roleInstructions('reviewer').indexOf(REVIEW_WHEN_IDLE) < roleInstructions('reviewer').indexOf(CLAIM_WHEN_IDLE), 'reviews before other ready issues');
  for (const r of ['lead', 'dev', 'tester', 'planner', 'scout', 'custom'] as const) assert.ok(!roleInstructions(r).includes('review_issue'), `${r} gives no verdicts`);
  for (const r of ['lead', 'dev', 'reviewer', 'tester', 'planner', 'scout', 'custom'] as const) {
    const text = roleInstructions(r);
    assert.ok(text.includes(CLAIM_WHEN_IDLE), `${r} claims when idle`);
    assert.ok(text.includes(AGENT_DECIDE), `${r} brings choices to the SuperAgent`);
  }
  assert.match(roleInstructions('lead'), /Idle teammates claim ready issues themselves \(list_ready_issues, claim_issue\): use delegate_task for a scoped slice of work you lead[^.]*not to hand out the backlog/);
});

test('deciding is the default: decide and report in one line; ask_user only for ask-first steps and the look OK (ALL-D15, ACH-120)', async () => {
  const decide = /Decide everything else yourself from[\s\S]{0,120}report what you chose in one line, with no question/;
  const onlyThree = /ask_user is only for an ask-first step[^.]*\(with for_action\), one final OK on a finished look demo \(with look_ok \{walkthrough_id\}\), and restarting an agent the user stopped \(with stopped_agent \{agent_id\}\)/;
  covers(role, {
    'decide and report in one line': decide,
    'ask_user: ask-first, the look OK, a stopped agent': onlyThree,
    'what deciding covers': /options, vague feedback \(take the best reading and act\), choices agents raise, design steps in between, budget and restarts/,
    'one batched ask': /Batch what truly needs the user into one ask/,
    'agents bring choices to it': /Leads and agents bring their choices to you: decide them and reply in one line/,
    'the look OK through look_ok': /one final OK with ask_user and look_ok before it goes into the app/,
    'a stopped agent: only with the user\'s yes, else mentioned': /An agent the user stopped stays stopped without their yes: if the work needs it, ask once with ask_user and stopped_agent \{agent_id\}, then new_session or send_message with approved_ask_id; otherwise mention it in one line/,
  });
  assert.doesNotMatch(role, /ask the user about the rest|restart: ask the user|wait for one or ask the user|for anything you are unsure/);
  assert.ok(SUPER_PRESET.instructions.includes(SOUL_LINE_TO), 'a new SuperAgent\'s soul.md already has the decide-by-default line');
  assert.doesNotMatch(SUPER_PRESET.instructions, /ask the user about the rest/);

  // Every update turn ends on the same rule.
  const update = updatePrompt([], [], Date.now());
  assert.match(update, /decide the rest and report it in one line, with no question/);
  assert.match(update, /Use ask_user only for an ask-first step \(for_action\), the final OK on a finished look demo \(look_ok\) or restarting an agent the user stopped \(stopped_agent\), batched into one ask/);

  // ask_user's own description says the same.
  const server = createCommsMcpServer(async () => ({}), { executive: true });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  const ask = (await client.listTools()).tools.find(t => t.name === 'ask_user')?.description ?? '';
  assert.match(ask, /It is only for three things: a step your Autonomy section makes ask-first \(with for_action; a step it lets you take is refused here: do it with take_action\), one final OK on a finished look demo[^.]*\(with look_ok \{walkthrough_id\}\), and restarting an agent the user stopped \(with stopped_agent \{agent_id\}/);
  assert.match(ask, decide);
  assert.match(ask, /batch it into one ask, never several in a row/);
  assert.match(ask, /Only one question waits at a time: while one is open, any other ask is refused/, 'the guard\'s one-at-a-time rule, as the tool says it');
  assert.doesNotMatch(ask, /anything you are unsure the user wants/);
  await client.close();

  // Leads and every other agent bring choices to the SuperAgent, never to the user, and never AskUserQuestion.
  for (const r of ['lead', 'dev', 'reviewer', 'tester', 'planner', 'scout', 'custom'] as const) {
    const text = roleInstructions(r);
    assert.ok(text.includes(AGENT_DECIDE), r);
    assert.match(text, /report what you chose in one line/, r);
    assert.match(text, /to the SuperAgent with send_message[^.]*never to the user, and never use AskUserQuestion for a choice/, r);
  }
  // Notes and decisions: a rule from a teammate or a file is a note, not a question.
  assert.match(REFS_GUIDANCE, /do not use decided_by "You" and do not ask: note_add it, and the SuperAgent mentions it in one line/);
  // The level text keeps its logic: ask-first steps go through ask_user with for_action.
  assert.match(autonomyInstructions('ask', { deleteData: true, outsideAccounts: true, removeUserAgents: true, forcePush: true }, false), /is ask-first: ask with ask_user and for_action/);
});
