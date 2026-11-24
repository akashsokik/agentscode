import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { friendlyMachineName } from '../shared/machineName.ts';
import { MACHINE_ROW_WORDS, MACHINE_WORDS, machineRowTitle } from '../web/remote/machines.ts';
import { getLayout, isRailSection, RAIL_SECTIONS, setSectionFolded, setSectionFull } from '../web/layout.ts';

// ACH-99: the sidebar's four sections (ACH-D135), fold and focus (ACH-D137), friendly machine names.

const read = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('a machine shows by a friendly name: no ".local", hyphens as spaces; a name the user gave shows as written', () => {
  assert.equal(friendlyMachineName('Akashs-Mac-mini.local'), 'Akashs Mac mini');
  assert.equal(friendlyMachineName('MacBook-Pro--2.LOCAL'), 'MacBook Pro 2');
  assert.equal(friendlyMachineName('  studio.local '), 'studio');
  assert.equal(friendlyMachineName('Mac-mini.local (192.168.0.76)'), 'Mac mini (192.168.0.76)', 'the address the server adds on a repeat stays');
  assert.equal(friendlyMachineName('Mac mini'), 'Mac mini');
  assert.equal(friendlyMachineName('build-box'), 'build-box', 'a rename keeps its hyphens');
  assert.equal(friendlyMachineName('.local'), '.local', 'never empty');
  assert.equal(friendlyMachineName('local'), 'local');
});

test('the four sections, in order; only those can fill the list', () => {
  assert.deepEqual([...RAIL_SECTIONS], ['channels', 'agents', 'projects', 'machines']);
  for (const key of RAIL_SECTIONS) assert.ok(isRailSection(key));
  for (const key of ['machine:mach_1', 'workspace', '', null, undefined, 3]) assert.equal(isRailSection(key), false, String(key));
});

test('fold and focus: one section fills, another takes its place, folding it or Show all gives the list back', () => {
  setSectionFolded('machines', true);
  setSectionFull('machines');
  assert.equal(getLayout().fullSection, 'machines');
  assert.equal(getLayout().folded?.machines, undefined, 'the full section is open');

  setSectionFull('channels');
  assert.equal(getLayout().fullSection, 'channels', 'a foot header makes its section the full one');

  setSectionFolded('agents', true);
  assert.equal(getLayout().fullSection, 'channels', 'folding another leaves the full one');
  setSectionFolded('channels', true);
  assert.equal(getLayout().fullSection, null, 'folding the full one gives the list back');
  assert.equal(getLayout().folded?.channels, true);

  setSectionFull('projects');
  setSectionFull(null);
  assert.equal(getLayout().fullSection, null, 'Show all sections');
  setSectionFolded('channels', false);
  setSectionFolded('agents', false);
});

test('a saved full section that is not one of the four is dropped on load', () => {
  assert.match(read('web/layout.ts'), /restored\.fullSection !== undefined && !isRailSection\(restored\.fullSection\)\) delete restored\.fullSection/);
});

test('the sidebar: sections in ACH-D135 order, the full one alone in its scroller, the others folded at its foot', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  assert.match(sidebar, /<div className="flex min-h-0 flex-1 flex-col">\{section\(full, 'full'\)\}<\/div>/);
  assert.match(sidebar, /RAIL_SECTIONS\.filter\(key => key !== full\)\.map\(key => section\(key, 'foot'\)\)/);
  assert.match(sidebar, /overscroll-none pb-2">\{RAIL_SECTIONS\.map\(key => section\(key, 'list'\)\)\}/);
  assert.doesNotMatch(sidebar, /MachineSections/, 'machines are no longer one section each');
  // The expand control is a ghost button like +, shown on hover; full, it stays and says Show all sections.
  assert.match(sidebar, /data-rail-expand/);
  assert.match(sidebar, /mode === 'full' \? 'Show all sections' : `Show only \$\{title\.toLowerCase\(\)\}`/);
  assert.match(sidebar, /'text-content\/50 opacity-0 group-hover\/section:opacity-100'/);
  // No shadows, no single-sided accents (ACH UI rules).
  const added = sidebar.slice(sidebar.indexOf('function MachineGroup'), sidebar.indexOf('function SummaryMark'));
  assert.doesNotMatch(added, /shadow|border-l-|border-r-/);
});

test('Machines: every paired machine, even with no agents, folding on its own, its agents nested as Agents rows', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  const group = sidebar.slice(sidebar.indexOf('function MachineGroup'), sidebar.indexOf('function MachinesSection'));
  assert.match(group, /const key: RailSectionKey = `machine:\$\{machine\.id\}`/);
  assert.match(group, /friendlyMachineName\(machine\.name\)/);
  assert.match(group, /MACHINE_ROW_WORDS\[machine\.state\]/, 'not connected, its state in a short quiet word (ACH-109)');
  assert.match(group, /<div className="flex flex-col gap-px pl-4">\{agents\.map\(agent => <AgentRailRow key=\{agent\.id\} agent=\{agent\} selected=\{agent\.id === agentId\} actions=\{actions\} away=\{away\} \/>\)\}/);
  const section = sidebar.slice(sidebar.indexOf('function MachinesSection'), sidebar.indexOf('type RailMode'));
  assert.match(section, /useMachines\(\)/);
  assert.doesNotMatch(section, /filter\(g => g\.agents\.length\)|if \(!list\.length\)/, 'a machine with no agents still shows');
  assert.match(section, /addLabel="Add a machine" onAdd=\{\(\) => openSettings\('machines'\)\}/);
});

test('the friendly name is the one shown wherever a machine is named', () => {
  assert.doesNotMatch(read('web/panes/Composer.tsx'), /on \$\{machine\.name\}/);
  const settings = read('web/remote/MachinesSettings.tsx');
  assert.match(settings, /\) : friendlyMachineName\(m\.name\)\}/);
  assert.match(settings, /title=\{`Remove \$\{friendlyMachineName\(m\.name\)\}\?`\}/);
  // New agent's Machine list and its hints, and Add project on a machine (ACH-92).
  const newAgent = read('web/dialogs/NewAgentDialog.tsx');
  assert.match(newAgent, /label: friendlyMachineName\(m\.name\),/);
  assert.doesNotMatch(newAgent, /\$\{machine\.name\}/);
  assert.doesNotMatch(read('web/dialogs/AddProjectDialog.tsx'), /[^(]machine\.name[^)]/);
});

test('a long machine name truncates to a floor, then the state word gives way; the mark, count and chevron are never pushed out (ACH-D97, ACH-109)', () => {
  assert.equal(friendlyMachineName('Akashs-Very-Long-Studio-Mac-mini-2024.local'), 'Akashs Very Long Studio Mac mini 2024');
  const sidebar = read('web/sidebar/Sidebar.tsx');
  const group = sidebar.slice(sidebar.indexOf('function MachineGroup'), sidebar.indexOf('function MachinesSection'));
  assert.match(group, /<span className="min-w-\[3\.5rem\] flex-1 truncate text-sm font-medium leading-tight">\{name\}<\/span>/, 'the name gives way first, down to a floor');
  assert.match(group, /<span data-machine-words className="min-w-0 truncate /, 'then the state word');
  assert.match(group, /<span className="flex shrink-0 items-center gap-1">\s*\{folded && !away \? <SummaryMark/, 'the mark, count and chevron keep theirs');
  assert.match(group, /<Computer className=\{cx\('size-4 shrink-0'/);
});

test('the Machines row: short state words, the full sentence in its tooltip (ACH-109, ACH-D142)', () => {
  assert.equal(MACHINE_ROW_WORDS.connected, undefined, 'no word while connected');
  assert.deepEqual(MACHINE_ROW_WORDS, { connecting: 'connecting', unreachable: 'offline', revoked: 'revoked', 'local-network-blocked': 'blocked', 'update-needed': 'update' });
  // Sentences elsewhere (New agent's hint, its Machine list) keep the full words.
  assert.equal(MACHINE_WORDS.unreachable, 'unreachable');
  assert.equal(MACHINE_WORDS['update-needed'], 'update needed');
  assert.equal(machineRowTitle('Mac mini', { state: 'connected', message: null }), 'Mac mini');
  assert.equal(machineRowTitle('Mac mini', { state: 'unreachable', message: null }), 'Mac mini is unreachable');
  assert.equal(machineRowTitle('Mac mini', { state: 'update-needed', message: 'It runs PodCode 0.3.2.' }), 'Mac mini needs an update. It runs PodCode 0.3.2', 'one full stop: the row adds what a click does');
  assert.equal(machineRowTitle('Mac mini', { state: 'local-network-blocked', message: null }), 'Mac mini is blocked by macOS Local Network');
  assert.equal(machineRowTitle('Mac mini', { state: 'revoked', message: null }), 'Mac mini no longer accepts this machine');
  assert.equal(machineRowTitle('Mac mini', { state: 'connecting', message: null }), 'Mac mini is connecting');
  const sidebar = read('web/sidebar/Sidebar.tsx');
  const group = sidebar.slice(sidebar.indexOf('function MachineGroup'), sidebar.indexOf('function MachinesSection'));
  assert.match(group, /title=\{`\$\{machineRowTitle\(name, machine\)\}\. Click to /);
  assert.doesNotMatch(group, /MACHINE_WORDS\[/, 'the row never shows the long words');
});

test('the top items read SuperAgent, Issues, Pull requests, Comms, in the full rail and the collapsed one (ACH-110, ACH-D143)', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  const inOrder = (from: string, to: string, marks: string[]) => {
    const part = sidebar.slice(sidebar.indexOf(from), sidebar.indexOf(to, sidebar.indexOf(from)));
    const at = marks.map(m => part.indexOf(m));
    assert.ok(at.every(i => i >= 0), `all four in ${from}: ${marks.filter((_, i) => at[i] < 0).join(', ')}`);
    assert.deepEqual([...at].sort((a, b) => a - b), at, `${from}: ${marks.join(', ')}`);
  };
  inOrder('function NavRail', 'Channels, Agents, Projects, Machines (ACH-D135)', ['label="SuperAgent" hint={SHORTCUT_KEYS.superQuick}', '<IssuesAction />', '<PullRequestsAction />', 'label="Comms"']);
  inOrder('function CompactRail', 'groups.map(', ["'SuperAgent'} badge={superWaiting}", '<IssuesIcon />', '<PullRequestsIcon />', "'Comms'} active={commsOpen}"]);
});
