#!/usr/bin/env node
// The TypeScript oracle for the Rust ClaudePolicy (ACH-392). It runs TypeScript's own code: claude.ts's
// claudeToolPolicy and superMayUse, pushGuard.ts's disablesPushGuard, and an ExternalRunner for a
// Claude agent, whose claudeStart gives the session's `claude` object and whose control answers each
// recorded request from ClaudePolicy (its write is caught, its approvals answered from the case). The
// files the guards look at are made first, in a scratch folder under /var/tmp: never under /tmp, which
// the SuperAgent may read without asking, so a pass can't mean every read was let through. Paths are
// recorded with that folder as <ROOT>. src/turns/claude_policy_tests.rs makes the same folder and
// replays everything byte for byte.
//
//   node rust/podcode-core/testdata/claude-policy/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/claude-policy/oracle.mjs --check   fails if it is stale (npm test)
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.join(here, 'cases.json');

// ---- the scratch folder ------------------------------------------------------------------------------
const ROOT = fs.mkdtempSync('/var/tmp/podcode-claude-policy-');
const REAL = fs.realpathSync(ROOT);
if (['/tmp', '/private/tmp'].some(t => REAL === t || REAL.startsWith(`${t}/`))) throw new Error(`${REAL} is under /tmp`);
/** What the folder holds: files (content) and links (target), by path under <ROOT>. Made in order. */
const layout = [
  { file: 'data/browser-bridge.token', text: 'secret' },
  { file: 'data/machines.json', text: '{}' },
  { file: 'data/remote.json', text: '{}' },
  { file: 'data/user.md', text: '# About you\n' },
  { file: 'data/git-hooks/pre-push', text: '#!/bin/sh\n' },
  { file: 'data/notes/plan.md', text: 'plan' },
  { file: 'data/agents/ada/soul.md', text: 'Build it.' },
  { file: 'data/agents/ada/memory.md', text: '# memory' },
  { file: 'data/agents/ada/notes.txt', text: 'mine' },
  { file: 'data/agents/ada/workspace/scratch.md', text: 'x' },
  { file: 'home/.ssh/id_ed25519', text: 'key' },
  { file: 'work/src/app.ts', text: 'export {}' },
  { file: 'work/..hidden/file.txt', text: 'odd' },
  { file: 'extra/docs/readme.md', text: 'docs' },
  { file: 'outside/secret.txt', text: 'not a root' },
  { link: 'work/token-alias', to: '../data/browser-bridge.token' },
  { link: 'work/data-link', to: '../data' },
  { link: 'work/soul-alias', to: '../data/agents/ada/soul.md' },
  { link: 'work/dangling-proposal', to: '../data/agents/ada/soul.proposed.md' },
  { link: 'work/outside-link', to: '../outside' },
];
for (const item of layout) {
  const at = path.join(ROOT, item.file ?? item.link);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  if (item.file) fs.writeFileSync(at, item.text);
  else fs.symlinkSync(item.to, at);
}
const DATA = path.join(ROOT, 'data');
const HOME = path.join(ROOT, 'home');
const CWD = path.join(ROOT, 'work');
const ADA_HOME = path.join(DATA, 'agents', 'ada');
// DATA_DIR is read when config.ts loads, and os.homedir() reads HOME: set both before the imports.
process.env.PODCODE_HOME = DATA;
process.env.HOME = HOME;

const { claudeToolPolicy, superMayUse, superSideTools } = await import('../../../../server/agents/claude.ts');
const { disablesPushGuard } = await import('../../../../server/pushGuard.ts');
const { ExternalRunner } = await import('../../../../server/agents/external.ts');
const { DATA_DIR } = await import('../../../../server/config.ts');
if (DATA_DIR !== DATA) throw new Error(`DATA_DIR is ${DATA_DIR}, not the scratch ${DATA}`);

/** JSON text with the scratch folder as <ROOT> (its real path first: /var is /private/var on macOS). */
const rooted = value => JSON.parse(JSON.stringify(value ?? null).replaceAll(REAL, '<ROOT>').replaceAll(ROOT, '<ROOT>'));
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

// ---- the agents -----------------------------------------------------------------------------------
const base = { id: 'a1', name: 'Ada', engine: 'claude', model: '', effort: '', useMcp: false, home: ADA_HOME };
const AGENTS = {
  super: { ...base, id: 's1', name: 'SuperAgent', role: 'super', autonomy: 'readonly' },
  devAsk: { ...base, role: 'dev', autonomy: 'ask' },
  devEdits: { ...base, role: 'dev', autonomy: 'edits' },
  devFull: { ...base, role: 'dev', autonomy: 'full', serviceTier: 'fast' },
  devReadonly: { ...base, role: 'dev', autonomy: 'readonly' },
  devOdd: { ...base, role: 'dev', autonomy: 'sometimes' },
  reviewerMcp: { ...base, role: 'reviewer', autonomy: 'ask', useMcp: true },
  tester: { ...base, role: 'tester', autonomy: 'edits' },
  superFull: { ...base, id: 's1', name: 'SuperAgent', role: 'super', autonomy: 'full' },
  homeless: { ...base, role: 'dev', autonomy: 'ask', home: undefined },
};

// ---- the pure parts ---------------------------------------------------------------------------------
const toolPolicy = Object.entries(AGENTS).flatMap(([name, agent]) => [true, false].map(comms => ({ agent: name, comms, policy: claudeToolPolicy(agent, comms) })));
const mayUse = ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'Edit', 'Bash', 'Task', 'mcp__podcode__send_message', 'mcp__podcode__create_agent', 'mcp__podcode__list_goals',
  'mcp__podcode__browser_open', 'mcp__podcode__browser_click', 'mcp__podcode__gh_prs', 'mcp__podcode__nope', 'mcp__other__send_message', 'mcp__podcode__', 'read']
  .map(tool => ({ tool, may: superMayUse(tool) }));

const HEX24 = 'a1b2c3d4e5f6a7b8c9d0e1f2';
const commands = [
  'git push', 'git push --no-verify', 'git push origin main --no-verify', 'git push --no-v', 'git commit --no-verify && git push', 'git --no-verify push',
  'git push origin main; git status --no-verify', 'git push\\\n --no-verify', 'git push --no-verify', 'git push --no-verify', 'git push﻿--no-verify', 'git push\u0085--no-verify',
  'git pushé --no-verify', 'git épush --no-verify', 'git push_x --no-verify', 'git -c core.hooksPath=/dev/null push', 'git -c CORE.HOOKSPATH=x push', 'git config core.hooksPath x',
  'git send-pack origin', 'git http-push x', 'git send-packs', '/usr/bin/git push', '(/opt/homebrew/bin/git push)', 'x;/usr/local/bin/git -C . push origin', '/usr/bin/git status',
  'BASH_ENV=/x bash -c ls', 'ZDOTDIR=/x zsh', 'MY_ZDOTDIR=/x zsh', 'rm -rf ~/.podcode/git-hooks/bin', 'echo x > git-hooks/pre-push', 'cat git-hooks/pre-push', 'sed -i s/a/b/ git-hooks/env.sh',
  'env -i git push', 'env --ignore-environment sh', 'env -ui git push', 'env FOO=1 git push', `PODCODE_PUSH_OVERRIDE=${HEX24} git push`, `PODCODE_PUSH_OVERRIDE=${HEX24.slice(1)} git push`,
  `PODCODE_PUSH_OVERRIDE=${HEX24}f git push`, `PODCODE_PUSH_OVERRIDE=${HEX24.toUpperCase()} git push`, 'PODCODE_PUSH_OVERRIDE= git push', 'ls -la', '',
].map(command => ({ command, problem: disablesPushGuard(command) }));

// ---- the runner: start and control --------------------------------------------------------------
function runner(agentName, { mail = null, commsToken = 'tok', directories = [path.join(ROOT, 'extra')], decision = null } = {}) {
  const asked = [];
  const ctx = {
    agent: () => AGENTS[agentName],
    cwd: CWD,
    project: null,
    binPath: '/bin/claude',
    commsToken,
    directories: () => directories,
    instructions: () => 'Be brief.',
    midTurnMail: () => mail,
    hooks: { approval: async request => { asked.push(request); return decision ?? { allow: false, message: 'Cancelled.' }; } },
  };
  const r = new ExternalRunner(ctx, '/bin/podcode-engines');
  const written = [];
  r.write = message => { written.push(message); };
  return { r, asked, written };
}

const starts = [['super', 'tok'], ['devAsk', 'tok'], ['devFull', 'tok'], ['reviewerMcp', null], ['devOdd', 'tok'], ['superFull', null]].map(([agent, token]) => {
  const { r } = runner(agent, { commsToken: token });
  return { agent, comms: Boolean(token), directories: rooted([path.join(ROOT, 'extra')]), claude: rooted(r.claudeStart([path.join(ROOT, 'extra')]).claude) };
});

const at = rel => path.join(ROOT, rel);
const use = (tool, input, more = {}) => ({ subtype: 'can_use_tool', tool_name: tool, input, tool_use_id: 'tu1', ...more });
const hook = (n, input) => ({ subtype: 'hook_callback', callback_id: `hook_${n}`, input, tool_use_id: 'tu2' });
const pre = (tool, toolInput, more = {}) => ({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput, ...more });
const yes = { allow: true };
const always = { allow: true, always: true };
const no = { allow: false, message: 'not now' };
const noWords = { allow: false, message: '' };
const SUGGEST = [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }];

/** [agent, request, decision, options]: options may set mail. */
const controls = [
  // The SuperAgent: its second lock, its reads, sensitive reads, and what still asks.
  ['super', use('Edit', { file_path: at('work/src/app.ts'), old_string: 'a', new_string: 'b' })],
  ['super', use('Bash', { command: 'ls' })],
  ['super', use('Read', { file_path: at('work/src/app.ts') })],
  ['super', use('Read', { file_path: 'src/app.ts' })],
  ['super', use('Read', { file_path: at('extra/docs/readme.md') })],
  ['super', use('Read', { file_path: at('data/notes/plan.md') })],
  ['super', use('Read', { file_path: '/tmp/podcode-policy-oracle-x' })],
  ['super', use('Read', { file_path: at('outside/secret.txt') }), yes],
  ['super', use('Read', { file_path: at('work/outside-link/secret.txt') }), always],
  ['super', use('Read', { file_path: at('work/..hidden/file.txt') })],
  ['super', use('Read', { file_path: at('data/browser-bridge.token') }, { permission_suggestions: SUGGEST }), always],
  ['super', use('Read', { file_path: ` ${at('data/browser-bridge.token')}` }), no],
  ['super', use('Read', { file_path: ` ${at('work/src/app.ts')}` }), no],
  ['super', use('Read', { file_path: 'src/app.ts\u00a0' }), yes],
  ['super', use('Read', { file_path: at('work/token-alias') }), yes],
  ['super', use('Read', { file_path: at('data/machines.json') }), noWords],
  ['super', use('Grep', { pattern: 'x', path: at('data') }), yes],
  ['super', use('Grep', { pattern: 'x', path: at('work/data-link') }), yes],
  ['super', use('Grep', { pattern: 'x' })],
  ['super', use('Grep', { pattern: 'x', path: null })],
  ['super', use('Glob', { pattern: '**/*.ts' })],
  ['super', use('Glob', { pattern: '{a,../*}' }), yes],
  ['super', use('Glob', { pattern: '/etc/*' }), yes],
  ['super', use('Glob', { pattern: '~/x' }), yes],
  ['super', use('Glob', { pattern: 5 }), yes],
  ['super', use('Read', { file_path: '~/.ssh/id_ed25519' }), yes],
  ['super', use('Read', { file_path: '~' }), yes],
  ['super', use('Read', { file_path: '~root/x' }), yes],
  ['super', use('Read', { file_path: '' }), yes],
  ['super', use('Read', { file_path: 7 }), yes],
  ['super', use('WebFetch', { url: 'https://example.com', prompt: 'read' }, { permission_suggestions: SUGGEST }), always],
  ['super', use('WebSearch', { query: 'podcode' })],
  ['super', use('Read', { file_path: at('work/src/app.ts') }, { matched_ask_rule: { source: 'userSettings', tool_name: 'Read', rule_content: 'x' } }), yes],
  ['super', use('Read', { file_path: at('work/src/app.ts') }, { matched_ask_rule: {} }), yes],
  ['super', use('Read', { file_path: at('work/src/app.ts') }, { matched_ask_rule: null })],
  ['super', use('Grep', { pattern: 'x', path: at('work') }, { blocked_path: at('data/remote.json') }), yes],
  ['super', use('Grep', { pattern: 'x', path: at('work') }, { blocked_path: at('outside/secret.txt') }), yes],
  ['super', use('Grep', { pattern: 'x', path: at('work') }, { blocked_path: at('work/src/app.ts') })],
  ['super', use('Grep', { pattern: 'x', path: at('work') }, { blocked_path: null }), yes],
  ['super', use('mcp__podcode__send_message', { to_agent_id: 'a1', text: 'hi' }), yes],
  ['superFull', use('Read', { file_path: at('outside/secret.txt') }), yes],
  // Questions and plans.
  ['devAsk', use('AskUserQuestion', { questions: [{ question: 'Which one of these two approaches should we take for the store layer?', options: [] }] }), { allow: true, answers: { q: 'A' } }],
  ['devAsk', use('AskUserQuestion', { questions: [{ question: 'Pick?' }], answers: { old: 1 }, extra: true }), { allow: true }],
  ['devAsk', use('AskUserQuestion', { questions: 'nope' }), no],
  ['devAsk', use('AskUserQuestion', { questions: [] }), noWords],
  ['devAsk', use('AskUserQuestion', { questions: [null] }), yes],
  ['devAsk', use('AskUserQuestion', { questions: [{ question: 42 }] }), yes],
  ['devFull', use('AskUserQuestion', { questions: [{ question: 'Sure?' }] }), { allow: false }],
  ['devReadonly', use('ExitPlanMode', { plan: '1. Do it' }), yes],
  ['devReadonly', use('ExitPlanMode', { plan: '1. Do it' }), no],
  ['devReadonly', use('ExitPlanMode', { plan: 7 }), noWords],
  ['super', use('ExitPlanMode', { plan: 'x' })],
  // Full access, and the user's approval for the rest.
  ['devFull', use('Bash', { command: 'rm -rf build' })],
  ['devFull', use('Bash', { command: 'rm -rf build' }, { matched_ask_rule: { source: 'projectSettings', tool_name: 'Bash' } }), yes],
  ['devAsk', use('Bash', { command: 'npm test', description: 'Run the tests' }, { permission_suggestions: SUGGEST, decision_reason: 'Needs approval', title: 'Run npm test?' }), always],
  ['devAsk', use('Bash', { command: 'npm test' }, { permission_suggestions: SUGGEST, decision_reason: '', title: 'Run npm test?' }), yes],
  ['devAsk', use('Bash', { command: 'npm test' }, { decision_reason: '', title: '', description: 'desc' }), no],
  ['devAsk', use('Bash', { command: 'npm test' }, { decision_reason: 5 }), noWords],
  ['devAsk', use('Bash', { command: 'npm test' }, { permission_suggestions: SUGGEST, suppress_always_allow_rule: true }), always],
  ['devAsk', use('Bash', { command: 'npm test' }, { permission_suggestions: [] }), always],
  ['devAsk', use('Bash', { command: 'npm test' }, { permission_suggestions: 'rules' }), always],
  ['devAsk', use('Bash', { command: 'npm test' }, { permission_suggestions: null }), always],
  ['devAsk', use('Write', { file_path: at('work/src/new.ts'), content: 'x' }), { allow: false }],
  ['devAsk', use('Edit', { file_path: at('work/src/app.ts'), old_string: 'export', new_string: 'import' }), yes],
  ['devAsk', use('Bash', { command: 'ls' }, { tool_use_id: null }), yes],
  ['devAsk', { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } }, yes],
  ['devAsk', { subtype: 'can_use_tool', input: { command: 'ls' }, tool_use_id: 'tu9' }, yes],
  ['devEdits', use('Bash', { command: 'git status' }), null],
  // The hooks.
  ['devAsk', hook(0, pre('Write', { file_path: at('data/agents/ada/soul.md'), content: 'x' }))],
  ['devAsk', hook(0, pre('Edit', { file_path: at('data/agents/ada/Memory.md') }))],
  ['devAsk', hook(0, pre('Write', { file_path: at('data/agents/ada/notes.txt') }))],
  ['devAsk', hook(0, pre('Write', { file_path: at('data/agents/ada/workspace/scratch.md') }))],
  ['devAsk', hook(0, pre('Write', { file_path: 'soul-alias' }))],
  ['devAsk', hook(0, pre('Write', { file_path: at('work/dangling-proposal') }))],
  ['devAsk', hook(0, pre('MultiEdit', { file_path: at('data/user.md') }))],
  ['devAsk', hook(0, pre('Write', { file_path: at('data/USER.proposals.json.tmp') }))],
  ['devAsk', hook(0, pre('NotebookEdit', { notebook_path: at('data/git-hooks/pre-push') }))],
  ['devAsk', hook(0, pre('Write', { file_path: at('data/git-hooks/bin/git') }))],
  ['devAsk', hook(0, pre('Write', { file_path: at('work/src/app.ts') }))],
  ['devAsk', hook(0, pre('Read', { file_path: at('data/agents/ada/soul.md') }))],
  ['devAsk', hook(0, pre('Write', { file_path: '' }))],
  ['devAsk', hook(0, pre('Write', 'not an object'))],
  ['devAsk', hook(0, { hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: at('data/agents/ada/soul.md') } })],
  ['homeless', hook(0, pre('Write', { file_path: at('data/agents/ada/soul.md') }))],
  ['devAsk', hook(1, pre('Bash', { command: 'git push --no-verify origin main' }))],
  ['devFull', hook(1, pre('Bash', { command: `PODCODE_PUSH_OVERRIDE=${HEX24} git push` }))],
  ['devAsk', hook(1, pre('Bash', { command: `echo ${'é'.repeat(150)} && git push --no-verify ${'x'.repeat(100)}` }))],
  ['devAsk', hook(1, pre('Bash', { command: 42 }))],
  ['devAsk', hook(1, pre('Bash', null))],
  ['devAsk', hook(1, pre('Read', { command: 'git push --no-verify' }))],
  ['super', hook(2, pre('Read', { file_path: at('data/browser-bridge.token') }))],
  ['super', hook(2, pre('Read', { file_path: at('work/token-alias ') }))],
  ['super', hook(2, pre('Grep', { pattern: 'x', path: at('data') }))],
  ['super', hook(2, pre('Grep', 'text'))],
  ['super', hook(2, pre('WebFetch', { url: 'https://example.com' }))],
  ['super', hook(2, pre('Read', { file_path: at('work/src/app.ts') }))],
  ['devAsk', hook(2, pre('Read', { file_path: at('data/browser-bridge.token') }))],
  ['devAsk', hook(3, { hook_event_name: 'PostToolUse', tool_name: 'Bash' }), null, { mail: 'Lead: stop and rebase.' }],
  ['devAsk', hook(3, { hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id: 'sub1' }), null, { mail: 'Lead: stop and rebase.' }],
  ['devAsk', hook(3, { hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id: '' }), null, { mail: 'Lead: stop.' }],
  ['devAsk', hook(3, { hook_event_name: 'PostToolUse', tool_name: 'Bash' }), null, { mail: '' }],
  ['devAsk', hook(3, { hook_event_name: 'PostToolUse', tool_name: 'Bash' })],
  ['devAsk', hook(3, { hook_event_name: 'PreToolUse', tool_name: 'Bash' }), null, { mail: 'x' }],
  ['devAsk', { subtype: 'hook_callback', callback_id: 'hook_4', input: {} }],
  ['devAsk', { subtype: 'hook_callback', callback_id: 'hook_01', input: {} }],
  ['devAsk', { subtype: 'hook_callback', input: {} }],
  ['devAsk', { subtype: 'hook_callback', callback_id: null, input: {} }],
  ['devAsk', { subtype: 'interrupt' }],
  ['devAsk', {}],
];

const warnings = [];
console.warn = (...args) => { warnings.push(args.join(' ')); };
const steps = [];
for (const [agent, request, decision = null, options = {}] of controls) {
  const { r, asked, written } = runner(agent, { decision, mail: options.mail ?? null });
  r.claudeStart([path.join(ROOT, 'extra')]);
  warnings.length = 0;
  await r.control('c1', request);
  await settle();
  const answer = written.find(w => w.t === 'control.result');
  steps.push(rooted({ agent, request, decision, mail: options.mail ?? null, asked, answer: answer && ('error' in answer ? { error: answer.error } : { response: answer.response }), warnings: [...warnings] }));
}

const cases = { root: '<ROOT>', layout, agents: rooted(AGENTS), toolPolicy, mayUse, sideTools: superSideTools(), commands, starts, steps };
fs.rmSync(ROOT, { recursive: true, force: true });
const text = `${JSON.stringify(cases, null, 2)}\n`;
const summary = `${toolPolicy.length} policies, ${mayUse.length} tools, ${commands.length} commands, ${starts.length} starts, ${steps.length} control steps`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(out) || fs.readFileSync(out, 'utf8') !== text) {
    console.error('cases.json is stale: TypeScript\'s ClaudePolicy now answers differently. Run this script without --check, then cargo test -p podcode-core claude_policy.');
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(out, text);
  console.log(`${summary} written to cases.json`);
}
