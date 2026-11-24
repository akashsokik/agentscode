import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { agentDisplayName, nameQualifier } from '../shared/agentName.ts';
import { friendlyMachineName } from '../shared/machineName.ts';
import { findMentions } from '../shared/mentions.ts';

// ACH-98 (ACH-D134, ACH-D138): a paired Mac's agent whose name another agent has reads "Ada · Mac
// mini"; this Mac's agents and unique names stay plain; mentions resolve by id. Names clash
// case-insensitively, as mentions match them (the rule chosen for "case sensitivity").

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const MINI = { id: 'mach_1a2b3c4d', name: 'Mac-mini.local' };
const STUDIO = { id: 'mach_2b3c4d5e', name: 'Studio' };
const ADA = { id: 'ada', name: 'Ada' };
const MINI_ADA = { id: 'mach_1a2b3c4d--ada', name: 'Ada', machine: MINI };
const MINI_HAL = { id: 'mach_1a2b3c4d--hal', name: 'Hal', machine: MINI };
const SUPER = { id: 'super', name: 'SuperAgent' };
const MINI_SUPER = { id: 'mach_1a2b3c4d--super', name: 'SuperAgent', machine: MINI };

test('a clash names the paired Mac on its agent only; this Mac\'s stays plain', () => {
  const visible = [ADA, MINI_ADA, MINI_HAL, SUPER, MINI_SUPER];
  assert.equal(agentDisplayName(MINI_ADA, visible), 'Ada · Mac mini', 'its friendly name, not "Mac-mini.local"');
  assert.equal(agentDisplayName(ADA, visible), 'Ada', 'this Mac\'s Ada stays plain');
  assert.equal(nameQualifier(ADA, visible), null);
  assert.equal(agentDisplayName(MINI_SUPER, visible), 'SuperAgent · Mac mini');
  assert.equal(agentDisplayName(SUPER, visible), 'SuperAgent');
});

test('no clash, no Mac: a unique name stays plain, even a paired Mac\'s', () => {
  assert.equal(agentDisplayName(MINI_HAL, [ADA, MINI_ADA, MINI_HAL]), 'Hal');
  assert.equal(agentDisplayName(MINI_ADA, [MINI_ADA, MINI_HAL]), 'Ada', 'with no Ada here');
  assert.equal(nameQualifier(MINI_ADA, [MINI_ADA]), null, 'itself is not a clash');
});

test('names clash case-insensitively, and two paired Macs both say which', () => {
  assert.equal(agentDisplayName(MINI_ADA, [{ id: 'x', name: 'ada' }, MINI_ADA]), 'Ada · Mac mini');
  const studioAda = { id: 'mach_2b3c4d5e--ada', name: 'ADA', machine: STUDIO };
  const both = [MINI_ADA, studioAda];
  assert.equal(agentDisplayName(MINI_ADA, both), 'Ada · Mac mini');
  assert.equal(agentDisplayName(studioAda, both), 'ADA · Studio', 'a name the user gave a Mac shows as written');
});

test('friendlyMachineName (ACH-99\'s, carried as is): ".local" dropped, hyphens to spaces, a rename as written', () => {
  assert.equal(friendlyMachineName('Mac-mini.local'), 'Mac mini');
  assert.equal(friendlyMachineName('Office-Mac-mini.local'), 'Office Mac mini');
  assert.equal(friendlyMachineName('Mac-mini.local (100.101.7.42)'), 'Mac mini (100.101.7.42)');
  assert.equal(friendlyMachineName('Studio'), 'Studio');
  assert.equal(read('shared/machineName.ts').includes('export function friendlyMachineName(name: string): string {'), true);
});

test('mentions resolve by id: two Adas, each @ is the one picked there', () => {
  const agents = [ADA, MINI_ADA];
  const text = '@Ada and @Ada, compare your branches';
  const second = text.indexOf('@', 1);
  const refs = findMentions(text, { agents, projects: [], hints: [
    { kind: 'agent', id: MINI_ADA.id, name: 'Ada', start: 0 },
    { kind: 'agent', id: ADA.id, name: 'Ada', start: second },
  ] });
  assert.deepEqual(refs.map(r => (r.kind === 'agent' ? r.id : r.kind)), [MINI_ADA.id, ADA.id]);
  // The name is only what was typed; the id says who.
  assert.deepEqual(refs.map(r => r.name), ['Ada', 'Ada']);
});

test('wiring: the surfaces D138 names use the rule, and the sidebar\'s machine groups do not', () => {
  for (const [file, uses] of [
    ['web/composer/Pickers.tsx', /nameQualifier\(agent, agents \?\? \[\]\)/],
    ['web/ui/MentionText.tsx', /label=\{where \? `\$\{shown\} · \$\{where\}` : shown\}/],
    ['web/App.tsx', /headline: agentDisplayName\(agent, snapshot\?\.agents \?\? \[\]\)/],
    ['web/panes/AgentPane.tsx', /<AgentName agent=\{agent\} \/>/],
    ['web/panes/Transcript.tsx', /<AgentName agent=\{agent\} \/>/],
    ['web/panes/PeerMessages.tsx', /<AgentName agent=\{agent\} name=\{name\} \/>/],
    ['web/panes/ChannelPosts.tsx', /<AgentName agent=\{agent\} name=\{name\} \/>/],
    ['web/panes/ChannelPane.tsx', /<AgentName agent=\{agent\} \/>/],
    ['web/panes/CommsPane.tsx', /agentDisplayName\(agent, agents\)/],
    ['web/ui/AgentPicker.tsx', /<AgentName agent=\{agent\} \/>/],
    ['web/issues/view/PropertySidebar.tsx', /label: agentDisplayName\(a, agents\)/],
    ['web/issues/IssuesPage.tsx', /agentDisplayName\(agent, agents \?\? \[\]\)/],
    ['web/right/RightPanel.tsx', /<AgentName agent=\{agent\} \/>/],
    ['web/right/AgentOverview.tsx', /<AgentName agent=\{a\} \/>/],
  ] as const) assert.match(read(file), uses, file);
  // Option (b): the machine row names the Mac, so the sidebar never adds it.
  assert.doesNotMatch(read('web/sidebar/Sidebar.tsx'), /AgentName|nameQualifier|agentDisplayName|useNameQualifier/);
  // The Mac's words are quiet (ACH-D99), as the approved demo drew them.
  assert.match(read('web/ui/AgentName.tsx'), /<span data-name-machine className="font-normal text-content\/45"> · \{where\}<\/span>/);
});
