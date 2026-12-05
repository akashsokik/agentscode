import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { findMentions, mentionContext, type MentionRef } from '../shared/mentions.ts';
import type { Agent, Project } from '../shared/types.ts';
import { harness, projectDir } from './helpers.ts';

// ACH-98 (ACH-D134, ACH-D138): "Mentioned in this message" names a paired Mac's agent's Mac when
// another agent here has its name; this Mac's agents keep today's line.

const MINI = { id: 'mach_1a2b3c4d', name: 'Mac-mini.local' };
const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the line names the paired Mac on a clash; this Mac\'s agent and a unique paired name stay plain', () => {
  const lookup = {
    agents: [
      { id: 'ada', name: 'Ada', role: 'dev', projectIds: ['p1'] },
      { id: `${MINI.id}--ada`, name: 'Ada', role: 'dev', projectIds: [`${MINI.id}--p9`], machine: MINI },
      { id: `${MINI.id}--bo`, name: 'Bo', role: 'dev', projectIds: null, machine: MINI },
    ],
    projects: [{ id: 'p1', name: 'app', path: '/Users/me/app' }, { id: `${MINI.id}--p9`, name: 'site', path: '/Users/mini/site' }],
    roleName: () => 'Developer',
  };
  const refs: MentionRef[] = [
    { kind: 'agent', id: `${MINI.id}--ada`, name: 'Ada', start: 0, end: 4 },
    { kind: 'agent', id: 'ada', name: 'Ada', start: 9, end: 13 },
    { kind: 'agent', id: `${MINI.id}--bo`, name: 'Bo', start: 18, end: 21 },
  ];
  assert.equal(mentionContext(refs, lookup), [
    'Mentioned in this message (references to help you; mentioning an agent here does not message it):',
    `- @Ada · Mac mini: the agent Ada on Mac mini (agent id ${MINI.id}--ada, Developer, project site at /Users/mini/site).`,
    '- @Ada: the agent Ada (agent id ada, Developer, project app at /Users/me/app).',
    `- @Bo: the agent Bo (agent id ${MINI.id}--bo, Developer, all projects).`,
  ].join('\n'));
  // Names clash case-insensitively, as mentions match them.
  const lower = { ...lookup, agents: [{ id: 'ada', name: 'ada' }, lookup.agents[1]] };
  assert.match(mentionContext([refs[0]], lower), /^- @Ada · Mac mini: the agent Ada on Mac mini \(/m);
});

test('a message here can mention a paired Mac\'s agent, picked by id; typed without a pick, the name is this Mac\'s', async () => {
  const h = harness();
  const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
  const rhea = await h.manager.create({ name: 'Rhea', engine: 'claude', projectIds: [project.id] });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectIds: [project.id] });
  const miniAda = { id: `${MINI.id}--a1`, name: 'Ada', role: 'reviewer', projectIds: [`${MINI.id}--p9`], machine: MINI } as unknown as Agent;
  const miniSite = { id: `${MINI.id}--p9`, name: 'site', path: '/Users/mini/site', machine: MINI } as unknown as Project;
  h.manager.pairedMentions = () => ({ agents: [miniAda], projects: [miniSite] });

  const text = '@Ada and @Ada, compare your branches';
  h.manager.send(rhea.id, text, undefined, [
    { kind: 'agent', id: miniAda.id, name: 'Ada', start: 0 },
    { kind: 'agent', id: ada.id, name: 'Ada', start: text.indexOf('@', 1) },
  ]);
  const prompt = h.runner(rhea.id).sent[0].text;
  assert.match(prompt, new RegExp(`^- @Ada · Mac mini: the agent Ada on Mac mini \\(agent id ${MINI.id}--a1, Reviewer, project site at /Users/mini/site\\)\\.$`, 'm'));
  assert.match(prompt, new RegExp(`^- @Ada: the agent Ada \\(agent id ${ada.id}, Developer, project app at `, 'm'));
  // The transcript keeps who was picked, by id, for the page's chips.
  const sent = h.manager.entries(rhea.id).filter(e => e.kind === 'user').at(-1) as { mentions?: { id?: string }[] };
  assert.deepEqual(sent.mentions?.map(m => m.id), [miniAda.id, ada.id]);
  h.runner(rhea.id).complete();

  // Typed, with no pick: this Mac's Ada, as before.
  h.manager.send(rhea.id, 'ask @Ada');
  const typed = h.runner(rhea.id).sent.at(-1)!.text;
  assert.match(typed, new RegExp(`^- @Ada: the agent Ada \\(agent id ${ada.id},`, 'm'));
  assert.doesNotMatch(typed, /Mac mini/);
});

test('the paired agents reach direct messages only: channels keep this Mac\'s lookup, and the server wires Machines.paired', () => {
  const manager = read('server/manager.ts');
  // Only for this machine's own windows: a paired device's message never names a third machine's (ACH-105).
  assert.match(manager, /const paired = \(origin === 'local' \? this\.pairedMentions\?\.\(\) : null\) \?\? \{ agents: \[\], projects: \[\] \};/);
  assert.match(manager, /mentionLookup: \(\) => this\.mentionLookup\(\),/, 'channels get this Mac\'s agents only');
  assert.match(read('server/comms/channels.ts'), /this\.host\.mentionLookup\(\)/);
  // Under "core": "rust" its mail goes to the Rust core instead (ACH-355): the third argument.
  assert.match(read('server/index.ts'), /linkMachines\(manager, machines(, core)?\);/);
  assert.match(read('server/pairedMail.ts'), /manager\.pairedMentions = \(\) => machines\.paired\(\);/);
});

test('typed without a pick, a shared name is this Mac\'s agent, however the list is ordered; a pick still wins', () => {
  const paired = { id: `${MINI.id}--ada`, name: 'Ada', machine: MINI };
  const local = { id: 'ada', name: 'Ada' };
  for (const agents of [[paired, local], [local, paired]]) {
    assert.deepEqual(findMentions('ask @Ada', { agents, projects: [] }).map(r => (r.kind === 'agent' ? r.id : r.kind)), ['ada']);
    assert.deepEqual(findMentions('ask @Ada', { agents, projects: [], hints: [{ kind: 'agent', id: paired.id, name: 'Ada', start: 4 }] }).map(r => (r.kind === 'agent' ? r.id : r.kind)), [paired.id]);
  }
  // A project of the same name length still loses to an agent, as before.
  assert.deepEqual(findMentions('@Ada', { agents: [paired], projects: [{ id: 'p', name: 'Ada', path: '/x' }] }).map(r => r.kind), ['agent']);
});
