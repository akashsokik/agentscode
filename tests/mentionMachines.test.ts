import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { findMentions, mentionContext, type MentionRef } from '../shared/mentions.ts';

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

// ACH-541 (R14-E3b): "a message here can mention a paired Mac's agent, picked by id; typed without a
// pick, the name is this Mac's" runs natively on the same message, picks and agents:
// rust/podcode-core/tests/r14_e3b_parity.rs
// a_message_here_can_mention_a_paired_macs_agent_picked_by_id_typed_without_a_pick_the_name_is_this_macs.

test('the paired agents reach direct messages only: channels keep this Mac\'s lookup, and the core wires the machines\' paired view', () => {
  const turns = read('rust/podcode-core/src/core/turns.rs');
  // Only for this machine's own windows: a paired device's message never names a third machine's (ACH-105).
  assert.match(turns, /let paired = if origin == "local" \{ self\.core\.paired_mentions\(\) \} else \{ None \};/);
  const comms = read('rust/podcode-core/src/core/comms.rs');
  assert.match(comms, /Lookup \{ agents: store\.agents\(\)\.map\(MentionAgent::from_record\)\.collect\(\), projects: store\.projects\(\)\.map\(MentionProject::from_record\)\.collect\(\) \}/, 'channels get this Mac\'s agents only');
  assert.doesNotMatch(comms, /paired_mentions/);
  // The machines family gives the core its paired view (pairedMail.ts pairedMentions, ACH-428).
  assert.match(read('rust/podcode-core/src/core/runtime.rs'), /pub fn set_paired_mentions\(&self, paired: PairedMentions\)/);
  assert.match(read('rust/podcode-core/src/families/machines.rs'), /core\.set_paired_mentions\(Arc::new\(move \|\| paired\.upgrade\(\)\.map_or_else\(\|\| json!\(\{ "agents": \[\], "projects": \[\] \}\), \|m\| m\.paired\(\)\)\)\);/);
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
