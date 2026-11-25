import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { friendlyMachineName } from '../shared/machineName.ts';
import { MACHINE_ROW_WORDS, MACHINE_WORDS, machineRowTitle } from '../web/remote/machines.ts';
import { DEFAULT_RAIL_SECTION, getLayout, isRailSection, migrateRailSections, openRailSection, RAIL_SECTIONS, setOpenSection, setSectionFolded } from '../web/layout.ts';

// ACH-99: the sidebar's four sections (ACH-D135), friendly machine names. ACH-115: they work as an
// accordion, one open at a time (ACH-D149), in the order Agents, Projects, Channels, Machines (ACH-D150).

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

test('the four sections, in the order Agents, Projects, Channels, Machines (ACH-D150)', () => {
  assert.deepEqual([...RAIL_SECTIONS], ['agents', 'projects', 'channels', 'machines']);
  assert.equal(DEFAULT_RAIL_SECTION, 'agents');
  for (const key of RAIL_SECTIONS) assert.ok(isRailSection(key));
  for (const key of ['machine:mach_1', 'workspace', '', null, undefined, 3]) assert.equal(isRailSection(key), false, String(key));
});

test('exactly one section is open: Agents the first time, then the one last opened; opening the open one changes nothing', () => {
  assert.equal(openRailSection({}), 'agents', 'nothing saved: Agents');
  assert.equal(openRailSection({ openSection: 'nope' as never }), 'agents', 'a value this build does not know: Agents');
  setOpenSection('machines');
  assert.equal(openRailSection(getLayout()), 'machines');
  const before = getLayout();
  setOpenSection('machines');
  assert.equal(getLayout(), before, 'clicking the open header leaves the layout as it is (and keeps it open)');
  setOpenSection('channels');
  assert.equal(openRailSection(getLayout()), 'channels', 'one open: the last one opened');
  setOpenSection('agents');
});

test('the open section is saved with the layout, and machines still fold one by one', () => {
  // The layout is saved whole (settingsOpen and panelReveal aside), so openSection comes back after a restart.
  assert.match(read('web/layout.ts'), /localStorage\.setItem\(STORAGE_KEY, JSON\.stringify\(\{ \.\.\.layout, settingsOpen: undefined, panelReveal: undefined \}\)\)/);
  assert.deepEqual(migrateRailSections({ openSection: 'projects', folded: {} }), { openSection: 'projects', folded: {} }, 'a saved open section comes back');
  setSectionFolded('machine:mach_1', true);
  assert.equal(getLayout().folded?.['machine:mach_1'], true);
  setOpenSection('projects');
  assert.equal(getLayout().folded?.['machine:mach_1'], true, 'opening a section leaves machine folds alone');
  setSectionFolded('machine:mach_1', false);
  assert.equal(getLayout().folded?.['machine:mach_1'], undefined);
  setOpenSection('agents');
});

test('a layout saved before the accordion migrates safely', () => {
  // ACH-D137's full section becomes the open one; section folds go, machine folds stay.
  assert.deepEqual(migrateRailSections({ fullSection: 'machines', folded: { channels: true, 'machine:mach_1': true } }), { openSection: 'machines', folded: { 'machine:mach_1': true } });
  // No full section: the first section in today's order that was not folded.
  assert.deepEqual(migrateRailSections({ folded: { agents: true, channels: true } }), { openSection: 'projects', folded: {} });
  assert.equal(migrateRailSections({ folded: {} }).openSection, 'agents', 'everything was open: Agents');
  assert.equal(migrateRailSections({ folded: { agents: true, projects: true, channels: true, machines: true } }).openSection, 'agents', 'everything was folded: Agents');
  assert.equal(migrateRailSections({}).openSection, 'agents');
  // Values this build does not know are dropped, never trusted.
  assert.deepEqual(migrateRailSections({ openSection: 'workspace', fullSection: 'x', folded: { 'machine:a': false, junk: true } as Record<string, boolean> }), { openSection: 'agents', folded: {} });
  // Loading runs it, and the old field is not kept.
  const layout = read('web/layout.ts');
  assert.match(layout, /Object\.assign\(restored, migrateRailSections\(restored as Parameters<typeof migrateRailSections>\[0\]\)\);\n\s+delete \(restored as \{ fullSection\?: unknown \}\)\.fullSection;/);
  assert.doesNotMatch(layout, /setSectionFull|fullSection\?: RailSectionId/);
});

test('the sidebar: four sections as an accordion, opened by a header click, no expand button, + opens its section', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  assert.match(sidebar, /<div data-rail-sections className="flex min-h-0 flex-1 flex-col pb-1 pt-1">\{RAIL_SECTIONS\.map\(section\)\}<\/div>/);
  assert.match(sidebar, /const openSection = openRailSection\(layout\);\n\s+const section = \(key: RailSectionId\): ReactNode => \{\n\s+const isOpen = key === openSection;/);
  const rail = sidebar.slice(sidebar.indexOf('function RailSection('), sidebar.indexOf('function SummaryMark'));
  assert.match(rail, /onClick=\{\(\) => setOpenSection\(id\)\}/, 'a header click opens its section');
  assert.match(rail, /onClick=\{\(\) => \{ onAdd\(\); setOpenSection\(id\); \}\}/, '+ acts, then opens its section');
  assert.match(rail, /className=\{open \? 'flex min-h-0 flex-1 flex-col' : 'shrink-0'\}/, 'the open one fills the room left');
  assert.match(rail, /\{open \? <div className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto overscroll-none px-2 pb-2">\{children\}<\/div> : null\}/, 'and scrolls on its own; folded ones show only their header');
  assert.match(rail, /\{!open && mark \? /, 'a folded header keeps its one mark');
  assert.doesNotMatch(sidebar, /data-rail-expand|setSectionFull|Show all sections|Show only|Maximize2|Minimize2|RailMode/, 'no expand button left');
  // No shadows, no single-sided accents (ACH UI rules).
  assert.doesNotMatch(rail, /shadow|border-l-|border-r-/);
  const added = sidebar.slice(sidebar.indexOf('function MachineGroup'), sidebar.indexOf('function SummaryMark'));
  assert.doesNotMatch(added, /shadow|border-l-|border-r-/);
  assert.doesNotMatch(sidebar, /MachineSections/, 'machines are not one section each');
});

test('the collapsed rail lists agents, projects, then channels, as the full column does (ACH-D150)', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  const rail = sidebar.slice(sidebar.indexOf('function CompactRail'));
  const at = ['<AgentRailIcon', '<ProjectRailIcon', '<ChannelRailIcon'].map(m => rail.indexOf(m));
  assert.ok(at.every(i => i >= 0));
  assert.deepEqual([...at].sort((x, y) => x - y), at);
});

test('Machines: every paired machine, even with no agents, folding on its own, its agents nested as Agents rows', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  const group = sidebar.slice(sidebar.indexOf('function MachineGroup'), sidebar.indexOf('function MachinesSection'));
  assert.match(group, /const key: RailSectionKey = `machine:\$\{machine\.id\}`/);
  assert.match(group, /friendlyMachineName\(machine\.name\)/);
  assert.match(group, /MACHINE_ROW_WORDS\[machine\.state\]/, 'not connected, its state in a short quiet word (ACH-109)');
  assert.match(group, /<div className="flex flex-col gap-px pl-4">\{agents\.map\(agent => <AgentRailRow key=\{agent\.id\} agent=\{agent\} selected=\{agent\.id === agentId\} actions=\{actions\} away=\{away\} \/>\)\}/);
  const section = sidebar.slice(sidebar.indexOf('function MachinesSection'), sidebar.indexOf('function RailSection('));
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
  inOrder('function NavRail', 'Agents, Projects, Channels, Machines (ACH-D150)', ['label="SuperAgent" hint={SHORTCUT_KEYS.superQuick}', '<IssuesAction />', '<PullRequestsAction />', 'label="Comms"']);
  inOrder('function CompactRail', 'groups.map(', ["'SuperAgent'} badge={superWaiting}", '<IssuesIcon />', '<PullRequestsIcon />', "'Comms'} active={commsOpen}"]);
});
