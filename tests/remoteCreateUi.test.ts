import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { REMOTE_CAPABILITIES } from '../shared/remote.ts';
import { canDo, folderError, MACHINE_WORDS, targetHint, type MachineView } from '../web/remote/machines.ts';

// ACH-92 (ACH-D128, ACH-D136): New agent, Add project and Remove agent on a paired Mac, as approved in
// the demo (docs/demos/ACH-92). The helpers are plain; the wiring is checked in the sources, as
// tests/remoteUi.test.ts does.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const machine = (over: Partial<MachineView> = {}): MachineView => ({
  id: 'mach_1a2b3c4d', name: 'Office Mac mini', host: '100.101.7.42', port: 4330, state: 'connected', message: null, machine: 'Office-Mac-mini.local',
  deviceId: 'dev_1', apiVersion: 1, server: { version: '0.3.3', commit: null, build: null }, addedAt: 0, connectedAt: 0, lastSeenAt: 0, retryAt: null,
  agents: 3, models: null, engines: null, capabilities: [...REMOTE_CAPABILITIES], ...over,
});

test('a paired Mac is offered for a new agent only while it is connected and can make one', () => {
  assert.equal(canDo(machine(), 'agents:create'), true);
  assert.equal(targetHint(machine()), null, 'connected and capable: no word, it can be picked');
  // A PodCode from before ACH-92 lists no capabilities ([]); null before its first hello.
  for (const capabilities of [[], null]) {
    assert.equal(canDo(machine({ capabilities }), 'agents:create'), false);
    assert.equal(targetHint(machine({ capabilities })), 'update needed');
  }
  assert.equal(canDo(machine({ capabilities: ['agents:create'] }), 'agents:delete'), false, 'each action by its own capability');
  for (const state of ['connecting', 'unreachable', 'revoked', 'local-network-blocked', 'update-needed'] as const) {
    assert.equal(canDo(machine({ state }), 'agents:create'), false, state);
    assert.equal(targetHint(machine({ state })), MACHINE_WORDS[state], `${state}: its state word, as beside its sidebar section`);
  }
  assert.equal(MACHINE_WORDS['local-network-blocked'], 'blocked');
  assert.equal(MACHINE_WORDS.connected, undefined, 'no word while connected');
});

test('a paired Mac\'s folder refusal names that Mac where it is about where the folder is', () => {
  assert.equal(folderError('folder-outside-home', 'Only folders inside the home folder can be used.', 'Office Mac mini'), 'Only folders in Office Mac mini’s home folder can be used.');
  assert.equal(folderError('folder-not-found', 'That folder does not exist.', 'Office Mac mini'), 'That folder does not exist on Office Mac mini.');
  assert.equal(folderError('folder-library', 'The Library folder cannot be used.', 'Office Mac mini'), 'The Library folder cannot be used.', 'the rest are its own words');
  assert.equal(folderError(undefined, 'Network error', 'Office Mac mini'), 'Network error');
});

test('wiring: New agent takes a Machine, with that Mac\'s projects, engines and models, and every row kept', () => {
  const dialog = read('web/dialogs/NewAgentDialog.tsx');
  assert.match(dialog, /\{machines\.length \? \(\n\s+<Row label="Machine"/, 'the Machine row shows only once a Mac is paired');
  assert.match(dialog, /const projectsOn = \(all: readonly Project\[\], machineId: string \| null\) => all\.filter\(p => machineOf\(p\) === machineId\);/, 'this Mac lists only its own projects, a paired Mac only its');
  assert.match(dialog, /const models = machine \? machine\.models\?\.\[engine\] : snapshot\?\.models\[engine\];/);
  assert.match(dialog, /const enginesThere = machine \? machine\.engines : null;/);
  assert.match(dialog, /\.\.\.\(machine \? \{ machineId: machine\.id \} : \{\}\),/, 'the create goes to that Mac (docs/ACH-88-client-api.md)');
  assert.match(dialog, /disabled: Boolean\(hint\) && m\.id !== target/, 'a Mac that cannot take it is listed, not offered');
  assert.match(dialog, /!canDo\(machine, 'agents:create'\)/, 'Create waits while the chosen Mac cannot take it');
  assert.match(dialog, /addLabel=\{machine \? `Add project on \$\{friendlyMachineName\(machine\.name\)\}…` : undefined\}/, 'by its friendly name (ACH-99)');
  // Full parity (ACH-D128): no row is hidden for a paired Mac.
  for (const row of ['Role', 'Access', 'Own git worktree', 'Load my MCP servers']) assert.match(dialog, new RegExp(`<Row label="${row}"`), row);
  for (const group of ['Workspace', 'Soul', 'First task']) assert.match(dialog, new RegExp(`<Group title="${group}"`), group);
  assert.doesNotMatch(dialog, /machine \? null : <Row|machine \? null : <Group/);
});

test('wiring: Add project on a paired Mac lists its folders, adds there, and never creates one', () => {
  const add = read('web/dialogs/AddProjectDialog.tsx');
  assert.match(add, /api\.machineFolders\(machine\.id, dir \|\| undefined\)/);
  assert.match(add, /api\.addProject\(\{ machineId: machine\.id, path, name: name\.trim\(\) \|\| undefined \}\)/);
  assert.match(add, /\{machine \? null : <div className="mt-2"><SecondaryButton onClick=\{\(\) => void add\(true\)\}>/, 'no Create this folder on a paired Mac (ACH-93)');
  assert.match(read('web/api.ts'), /machineFolders: \(id: string, path\?: string\) => request<RemoteFolderListing>\('GET', `\/api\/machines\/\$\{encodeURIComponent\(id\)\}\/folders/);
  const app = read('web/App.tsx');
  assert.match(app, /onAddProject=\{machineId => setDialog\(\{ kind: 'addProject', thenNewAgent: true, machineId \}\)\}/);
  assert.match(app, /setDialog\(\{ kind: 'newAgent', projectId, machineId: dialog\.machineId \}\)/, 'New agent comes back on the same Mac');
  assert.match(read('web/dialogs/ProjectsPicker.tsx'), /addLabel = 'Add project…'/, 'this Mac keeps "Add project…"');
});

test('wiring: a paired Mac\'s row offers New agent, and its agents Remove agent with the same confirm', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  // One rule with Agent settings (removableHere, ACH-93): this Mac's agents; a paired Mac's where it can; never its SuperAgent.
  assert.match(sidebar, /const removable = removableHere\(agent, useMachines\(\)\);/, 'never that Mac\'s SuperAgent');
  assert.match(read('web/remote/machines.ts'), /return machine !== undefined && canDo\(machine, 'agents:delete'\) && agent\.role !== 'super';/);
  assert.match(sidebar, /\{removable \? <><MenuDivider \/>\{removeRow\}<\/> : null\}/);
  // Its own + on its row in Machines (ACH-99, ACH-D137), while that Mac can take one; every paired Mac has its row.
  assert.match(sidebar, /const canCreate = canDo\(machine, 'agents:create'\);/);
  assert.match(sidebar, /\{canCreate \? \(\n\s+<button\n\s+type="button"\n\s+data-machine-add\n\s+title=\{`New agent on \$\{name\}`\}\n\s+aria-label=\{`New agent on \$\{name\}`\}\n\s+onClick=\{\(\) => actions\.newAgent\(undefined, machine\.id\)\}/);
  // The same confirm as here: Keep (the default), Remove, Discard.
  const remove = read('web/dialogs/RemoveAgentDialog.tsx');
  assert.match(remove, /useState<WorktreeCleanup>\('keep'\)/);
  assert.match(remove, /\{ value: 'keep', label: 'Keep' \}, \{ value: 'remove', label: 'Remove' \}, \{ value: 'discard', label: 'Discard' \}/);
  assert.doesNotMatch(remove, /machine/, 'no remote-only branch in the confirm');
});
