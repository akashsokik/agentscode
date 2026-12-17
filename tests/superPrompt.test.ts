import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
import { autonomyInstructions, SOUL_LINE_TO } from '../shared/autonomy.ts';
import { AGENT_DECIDE, CLAIM_WHEN_IDLE, REVIEW_WHEN_IDLE, roleInstructions, SUPER_PRESET } from '../shared/roles.ts';

// ACH-70 / ACH-D96: a fresh SuperAgent (empty memory and user.md) knows every feature it has and
// staffs work from the team it has, in a prompt that stays within its size budget.

const role = roleInstructions('super');
// ACH-555: prompt assembly and updatePrompt assertions moved to native tests.
// These assertions still exercise shared role text and the shipped MCP catalog.
await ensureRustTestBinaries();
async function nativeClient() {
  const transport = new StdioClientTransport({
    command: path.resolve('rust/target/release/podcode-mcp') + (process.platform === 'win32' ? '.exe' : ''),
    env: { PATH: process.env.PATH ?? '', PODCODE_EXECUTIVE: '1', PODCODE_TOKEN: 'fixture', PODCODE_TOOLS_URL: 'http://127.0.0.1:1/api/comms' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test', version: '1.0.0' });
  try { await client.connect(transport); } catch (error) { await transport.close(); throw error; }
  return { client, close: async () => { await client.close(); await transport.close(); } };
}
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

test('every tool the role names is one the SuperAgent really has', async () => {
  const { client, close } = await nativeClient();
  try {
    const registered = new Set((await client.listTools()).tools.map(t => t.name));
    const named = new Set(role.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []);
    // Words with underscores that are values, not tools.
    for (const value of ['needs_you', 'in_progress', 'in_review', 'for_action', 'look_ok', 'walkthrough_id', 'stopped_agent', 'agent_id', 'approved_ask_id']) named.delete(value);
    assert.ok(named.size >= 15, `found ${named.size}`);
    for (const name of named) assert.ok(registered.has(name), `${name} is not registered`);
  } finally { await close(); }
});

test('the shared role stays within its budget', () => {
  assert.ok(role.length <= 5890, `role ${role.length} characters`);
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

  // ask_user's own description says the same.
  const { client, close } = await nativeClient();
  try {
    const ask = (await client.listTools()).tools.find(t => t.name === 'ask_user')?.description ?? '';
    assert.match(ask, /It is only for three things: a step your Autonomy section makes ask-first \(with for_action; a step it lets you take is refused here: do it with take_action\), one final OK on a finished look demo[^.]*\(with look_ok \{walkthrough_id\}\), and restarting an agent the user stopped \(with stopped_agent \{agent_id\}/);
    assert.match(ask, decide);
    assert.match(ask, /batch it into one ask, never several in a row/);
    assert.match(ask, /Only one question waits at a time: while one is open, any other ask is refused/, 'the guard\'s one-at-a-time rule, as the tool says it');
    assert.doesNotMatch(ask, /anything you are unsure the user wants/);
  } finally { await close(); }

  // Leads and every other agent bring choices to the SuperAgent, never to the user, and never AskUserQuestion.
  for (const r of ['lead', 'dev', 'reviewer', 'tester', 'planner', 'scout', 'custom'] as const) {
    const text = roleInstructions(r);
    assert.ok(text.includes(AGENT_DECIDE), r);
    assert.match(text, /report what you chose in one line/, r);
    assert.match(text, /to the SuperAgent with send_message[^.]*never to the user, and never use AskUserQuestion for a choice/, r);
  }
  // The level text keeps its logic: ask-first steps go through ask_user with for_action.
  assert.match(autonomyInstructions('ask', { deleteData: true, outsideAccounts: true, removeUserAgents: true, forcePush: true }, false), /is ask-first: ask with ask_user and for_action/);
});
