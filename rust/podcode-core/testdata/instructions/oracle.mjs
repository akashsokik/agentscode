#!/usr/bin/env node
// The TypeScript oracle for the agent instructions (ACH-391, R11-7a): server/agents/runner.ts's
// memorySection, profileSection, contextSections, agentContext, systemInstructions,
// refreshedContext and fullContext over fixed inputs; the memory and profile caps that build the
// PromptContext (agentHome.ts capMemory, userProfile.ts capProfile); and the seen-sections step of
// preparePrompt and instructions() (manager.ts execution()), driven through a real AgentManager
// with a stand-in runner, as tests/agentHome.test.ts drives it. src/prompts/instructions_tests.rs
// replays it byte for byte.
//
// It also writes the two texts the Rust port embeds rather than copies by hand: COMMS_INSTRUCTIONS
// (server/comms/tools.ts) and roleInstructions(role) for every role (shared/roles.ts), into
// src/prompts/instructions/. `--check` fails when either is stale too.
//
//   node rust/podcode-core/testdata/instructions/oracle.mjs           rewrites cases.json and the texts
//   node rust/podcode-core/testdata/instructions/oracle.mjs --check   fails if any is stale (npm test)
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const textsDir = path.join(root, 'rust/podcode-core/src/prompts/instructions');
const { harness, projectDir, settle } = await import(`${root}/tests/helpers.ts`);
const runner = await import(`${root}/server/agents/runner.ts`);
const { COMMS_INSTRUCTIONS } = await import(`${root}/server/comms/tools.ts`);
const { roleInstructions } = await import(`${root}/shared/roles.ts`);
const { capMemory, renderMemory } = await import(`${root}/server/agentHome.ts`);
const { capProfile, renderProfile } = await import(`${root}/server/userProfile.ts`);
const { memorySection, profileSection, contextSections, agentContext, systemInstructions, refreshedContext, fullContext, CONTEXT_SECTIONS } = runner;

const ROLES = ['dev', 'lead', 'reviewer', 'tester', 'planner', 'scout', 'custom', 'super'];

// ---- the embedded texts ----------------------------------------------------------------------------

const roles = Object.fromEntries([...ROLES.map(role => [role, roleInstructions(role)]), ['*', roleInstructions('no-such-role')]]);
const texts = { 'comms.txt': `${COMMS_INSTRUCTIONS}\n`, 'roles.json': `${JSON.stringify(roles, null, 2)}\n` };

// ---- pure cases ------------------------------------------------------------------------------------

const mem = (id, text, why) => ({ id, text, ...(why !== undefined ? { why } : {}), createdAt: 1_796_000_000_000 });
const agent = (over = {}) => ({ name: 'Ada', role: 'dev', instructions: '', home: '/Users/u/.podcode/agents/a1', projectIds: undefined, worktree: null, ...over });
const WEB = { name: 'web', path: '/Users/u/code/web' };
const API = { name: 'api', path: '/Users/u/code/api' };
const DOCS = { name: 'docs', path: '/Users/u/code/docs' };
const FULL = {
  memory: [mem('m1', 'Prefer small diffs.', 'The user said so.'), mem('m2', 'Run the linter first.'), mem('m3', 'Tabs, not spaces.', '')],
  memoryOmitted: 1,
  profile: [mem('p1', 'Likes short replies.', 'Asked twice.'), mem('p2', 'No emojis.')],
  profileOmitted: 2,
  refs: 'Project notes and decisions (shared by every agent; active decisions first).\n- ACH-D1 Keep it short (active)',
  leads: 'Leads: Dee leads web.',
};

const cases = [
  { name: 'a dev on one project, with everything', agent: agent({ instructions: '  Write tests first.\n' }), project: WEB, context: FULL },
  { name: 'nothing at all', agent: agent(), project: WEB, context: {} },
  { name: 'memory empty but over its limit', agent: agent(), project: WEB, context: { memory: [], memoryOmitted: 1, profile: [], profileOmitted: 1 } },
  { name: 'one entry left out says entry, more say entries', agent: agent(), project: WEB, context: { memory: [mem('m1', 'a')], memoryOmitted: 2, profile: [mem('p1', 'b')], profileOmitted: 1 } },
  { name: 'a worktree', agent: agent({ worktree: { cwd: '/Users/u/.podcode/worktrees/web-1/agent-ada', branch: 'agent/ada-1', base: 'main' } }), project: WEB, context: FULL },
  { name: 'a worktree but no project: the project line stays', agent: agent({ projectIds: undefined, worktree: { cwd: '/w', branch: 'b', base: 'main' } }), project: null, context: { projects: [WEB] } },
  { name: 'several projects, read and write', agent: agent(), project: WEB, context: { alsoProjects: [API, DOCS] } },
  { name: 'several projects, read only', agent: agent({ name: 'Cy' }), project: WEB, context: { alsoProjects: [API], readOnlyOthers: true } },
  { name: 'no project: every project', agent: agent({ projectIds: null }), project: null, context: { projects: [WEB, API] } },
  { name: 'no project and none added', agent: agent({ projectIds: null, home: '/Users/u/.podcode/agents/a1///' }), project: null, context: {} },
  { name: 'no projects: the choice could not be read', agent: agent({ projectIds: [] }), project: null, context: { projects: [WEB] } },
  { name: 'a soul of only spaces', agent: agent({ instructions: ' \t\n ' }), project: WEB, context: {} },
  { name: 'the SuperAgent, with its Autonomy', agent: agent({ name: 'SuperAgent', role: 'super', projectIds: null }), project: null, context: { ...FULL, projects: [WEB, API], autonomy: 'Autonomy: Full. Ask first before pushes.' } },
  ...ROLES.filter(r => r !== 'dev' && r !== 'super').map(role => ({ name: `the ${role} role`, agent: agent({ role, instructions: 'Be careful.' }), project: WEB, context: { leads: 'Leads: you lead web.' } })),
  { name: 'an unknown role', agent: agent({ role: 'no-such-role' }), project: WEB, context: {} },
];

const pure = cases.map(c => ({
  ...c,
  sections: contextSections(c.agent, c.project, c.context),
  agentContext: agentContext(c.agent, c.project, c.context),
  systemInstructions: systemInstructions(c.agent, c.project, c.context),
}));

const memorySections = [
  [[], 0], [[], 3], [[mem('m1', 'x')], 0], [[mem('m1', 'x', 'y'), mem('m2', 'line one\nline two')], 1],
].map(([entries, omitted]) => ({ entries, omitted, memory: memorySection(entries, omitted), profile: profileSection(entries, omitted) }));

const refreshed = [
  { soul: 'Your standing instructions: Be brief.' },
  { soul: '' },
  { memory: '', user: '', refs: '', projects: '', leads: '', autonomy: '' },
  { refs: 'Notes.', projects: 'You are not tied to one project.', memory: 'Your memory (memory.md) is empty.' },
  {},
].map(changed => ({ changed, text: refreshedContext(changed, 'Go on.') }));

const full = { block: 'Your memory (memory.md) is empty.', text: fullContext('Your memory (memory.md) is empty.', 'Hello.') };

// The caps: entries past memory.md's and user.md's limits are left out, oldest kept.
const long = Array.from({ length: 30 }, (_, i) => mem(`m${i}`, `Entry ${i} ${'x'.repeat(400)}`, i % 2 ? `because ${i}` : undefined));
const caps = { name: 'Ada', entries: long, memory: capMemory('Ada', long), profile: capProfile(long) };

// ---- the seen-sections step, through the real AgentManager ------------------------------------------

const h = harness();
const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id, instructions: 'Prefer small diffs.' });
const live = () => h.store.agents.get(ada.id);
const home = live().home;
// Paths change from run to run; the steps never print them (a one-project agent's sections hold none).
const mask = text => text.split(fs.realpathSync(web.path)).join('/work/web').split(web.path).join('/work/web').split(home).join('/home/ada');
const view = a => ({ name: a.name, role: a.role, instructions: a.instructions, home: '/home/ada', projectIds: a.projectIds == null ? null : a.projectIds.map(() => 'project-id'), worktree: a.worktree ?? null });
const contextOf = () => {
  const c = h.manager.promptContext(live());
  return JSON.parse(mask(JSON.stringify(c)));
};
const seenFile = path.join(home, '.prompt.json');
const readSeen = () => (fs.existsSync(seenFile) ? JSON.parse(fs.readFileSync(seenFile, 'utf8')) : {});
h.manager.send(ada.id, 'Go.');
await settle();
const ctx = h.runner(ada.id).ctx;
const project = { name: 'web', path: '/work/web' };
const steps = [];
const writeMemory = entries => fs.writeFileSync(path.join(home, 'memory.md'), renderMemory('Ada', entries));
const writeProfile = entries => fs.writeFileSync(path.join(h.store.dataDir, 'user.md'), renderProfile(entries));
const record = async (name, act, before) => {
  if (before) await before();
  const seen = readSeen();
  const context = contextOf();
  const agentView = view(live());
  const out = act === 'instructions' ? ctx.instructions() : ctx.preparePrompt(act);
  steps.push({ name, call: act === 'instructions' ? 'instructions' : 'prepare', text: act === 'instructions' ? null : act, agent: agentView, project, context, seenBefore: seen, prompt: mask(out), seenAfter: readSeen() });
};
await record('a new session: instructions, and the sections it saw', 'instructions');
await record('nothing changed: nothing repeated', 'Next.');
await record('soul.md edited by hand', 'Next.', () => fs.writeFileSync(path.join(home, 'soul.md'), 'Always run the linter.\n'));
await record('repeated once, not every turn', 'Again.');
await record('memory written', 'Next.', () => writeMemory([mem('a1b2c3d4', 'Use pnpm.', 'The user said so.')]));
await record('the profile, first written', 'Next.', () => writeProfile([mem('0f0e0d0c', 'Likes short replies.', 'Asked twice.')]));
await record('a session from before sections were tracked: the whole changeable part', 'Next.', () => fs.rmSync(seenFile, { force: true }));
await record('memory emptied: the section says so', 'Again.', () => writeMemory([]));
await record('soul emptied', 'Again.', () => fs.writeFileSync(path.join(home, 'soul.md'), ''));
await record('a seen file that knows only some sections', 'Once more.', () => fs.writeFileSync(seenFile, JSON.stringify({ soul: readSeen().soul })));
// Up to date but for the sections that are empty, which it never saw: nothing to tell, and nothing written.
await record('a seen file without the empty sections: nothing written', 'Last.', () => {
  const seen = readSeen();
  fs.writeFileSync(seenFile, JSON.stringify({ soul: seen.soul, memory: seen.memory, user: seen.user }));
});
fs.rmSync(h.dir, { recursive: true, force: true });

// ---- out ---------------------------------------------------------------------------------------------

const out = { sections: CONTEXT_SECTIONS, refsGuidance: runner.REFS_GUIDANCE, pure, memorySections, refreshed, full, caps, steps };
const file = path.join(here, 'cases.json');
const writes = [[file, `${JSON.stringify(out, null, 2)}\n`], ...Object.entries(texts).map(([name, text]) => [path.join(textsDir, name), text])];
const summary = `${pure.length} cases, ${memorySections.length} sections, ${refreshed.length} refreshes, ${steps.length} seen steps`;
if (process.argv.includes('--check')) {
  const stale = writes.filter(([f, text]) => !fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== text).map(([f]) => path.relative(root, f));
  if (stale.length) {
    console.error(`stale: ${stale.join(', ')}. TypeScript's agent instructions changed: run this script without --check, then cargo test -p podcode-core instructions.`);
    process.exit(1);
  }
  console.log(`${summary} match cases.json and the embedded texts`);
} else {
  fs.mkdirSync(textsDir, { recursive: true });
  for (const [f, text] of writes) fs.writeFileSync(f, text);
  console.log(`wrote ${summary}`);
}
process.exit(0);
