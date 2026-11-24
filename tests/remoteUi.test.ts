import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { pairingLink, parsePairingLink, type RemoteStatus } from '../shared/remote.ts';
import { encodeQr, qrPath } from '../web/remote/qr.ts';
import {
  accessLine, addressHint, addressLine, addressTitle, countdown, deviceLine, HOST_PERMISSION_INFO, LAN_NOTE, LOCAL_NETWORK_BLOCKED,
  permissionLine, portLine, retriesItself, VPN_HINT,
} from '../web/remote/remoteText.ts';
import { addError, agentsByMachine, machineLine, machineOf, readLink, type MachineView } from '../web/remote/machines.ts';
import { machineRailAgents } from '../web/sidebar/agentRail.ts';

// ACH-88: the remote-access screens in the app, built from the ACH-86 demo (Kai PASS). The words and
// states are plain modules; the wiring is checked in the sources, as tests/settingsPage.test.ts does.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const LINK = pairingLink('100.101.7.42', 4330, 'k7Q4m9XP2wRTz6hD-c3nLs8VbY0aJfE1uG5iO_pKqNe');

const status = (over: Partial<RemoteStatus> = {}): RemoteStatus => ({
  enabled: true, address: '100.101.7.42', port: 4330, state: 'listening', error: null, url: 'http://100.101.7.42:4330',
  addresses: [
    { address: '100.101.7.42', family: 4, kind: 'tailscale', encrypted: true, interface: 'utun4' },
    { address: '192.168.1.23', family: 4, kind: 'lan', encrypted: false, interface: 'en0' },
  ],
  devices: [], pairing: null, ...over,
});

test('the QR code: the smallest version that holds the link, finder patterns in three corners, the same every time', () => {
  const code = encodeQr(LINK);
  assert.equal(code.version, 5, 'a 76-character link fits version 5 at level M');
  assert.equal(code.size, 37);
  const finder = (x0: number, y0: number) => {
    for (let dy = 0; dy < 7; dy++) for (let dx = 0; dx < 7; dx++) {
      const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      assert.equal(code.modules[y0 + dy][x0 + dx], ring !== 2, `finder at ${x0},${y0}`);
    }
  };
  finder(0, 0); finder(code.size - 7, 0); finder(0, code.size - 7);
  assert.equal(code.modules[code.size - 8][8], true, 'the dark module');
  assert.deepEqual(encodeQr(LINK).modules, code.modules, 'deterministic');
  assert.match(qrPath(code), /^M4 4h1v1h-1z/, 'the path starts at the quiet zone');
  assert.equal(encodeQr('x'.repeat(150)).version, 8, 'version info from 7 up');
  assert.throws(() => encodeQr('x'.repeat(3000)));
});

test('the demo link is a real ACH-85 link', () => {
  const parsed = parsePairingLink(LINK);
  assert.ok(parsed);
  assert.equal(parsed.code.length, 43);
  assert.deepEqual(readLink(LINK), { ok: true, host: '100.101.7.42', port: 4330, kind: 'tailscale' });
  assert.equal(readLink('podcode://192.168.1.23:4330/pair#k7Q4m9XP2wRTz6hD-c3nLs8VbY0aJfE1uG5iO_pKqNe').ok && 'lan', 'lan');
  assert.equal(readLink('https://example.com').ok, false);
  for (const host of ['203.0.113.8', '127.0.0.1', '[::1]', '[2001:db8::7]']) {
    const r = readLink(`podcode://${host}:4330/pair#k7Q4m9XP2wRTz6hD-c3nLs8VbY0aJfE1uG5iO_pKqNe`);
    assert.equal(r.ok, false, `${host}: like the server's bad-link, only Tailscale or private hosts`);
  }
  assert.equal(readLink('podcode://[fd7a:115c:a1e0::4f2b]:4330/pair#k7Q4m9XP2wRTz6hD-c3nLs8VbY0aJfE1uG5iO_pKqNe').ok && 'ok', 'ok', 'Tailscale IPv6');
  assert.equal(readLink('podcode://10.0.0.5:4330/pair#k7Q4m9XP2wRTz6hD-c3nLs8VbY0aJfE1uG5iO_pKqNe').ok && 'ok', 'ok', 'a private 10.x LAN');
  assert.equal(readLink('podcode://100.101.7.42:4330/pair#short').ok, false, 'a code must be 43 characters');
});

test('Access: one line for each state and error.code; all but listen-failed say they retry', () => {
  assert.deepEqual(accessLine(status({ state: 'off', enabled: false, url: null })), { text: 'Off. PodCode answers only on this Mac.', tone: 'quiet' });
  assert.equal(accessLine(status()).text, 'On. Paired devices reach this Mac at http://100.101.7.42:4330.');
  const err = (code: 'no-private-address' | 'address-not-on-machine' | 'port-in-use' | 'listen-failed') => accessLine(status({ state: 'error', url: null, error: { code, message: 'EACCES: permission denied' } }));
  assert.equal(err('no-private-address').tone, 'warn');
  assert.equal(err('address-not-on-machine').tone, 'warn');
  assert.equal(err('port-in-use').tone, 'danger');
  assert.equal(err('listen-failed').tone, 'danger');
  for (const code of ['no-private-address', 'address-not-on-machine', 'port-in-use'] as const) assert.match(err(code).text, /Trying again every 30 seconds\./, code);
  assert.doesNotMatch(err('listen-failed').text, /Trying again/);
  assert.equal(retriesItself('listen-failed'), false);
  assert.equal(retriesItself('port-in-use'), true);
});

test('Address: Tailscale help, the quiet LAN note, and a refused address that changed nothing', () => {
  assert.equal(addressLine(status(), null).tone, 'quiet');
  assert.deepEqual(addressLine(status({ address: '192.168.1.23' }), null), { text: LAN_NOTE, tone: 'quiet' }, 'the LAN note is quiet, never a warning');
  const refused = addressLine(status(), '203.0.113.8');
  assert.equal(refused.tone, 'danger');
  assert.match(refused.text, /^203\.0\.113\.8 was refused: .*Nothing changed\.$/);
  assert.match(addressLine(status(), '::').text, /every address on this Mac/);
  assert.equal(addressTitle({ kind: 'tailscale', family: 6, address: 'fd7a:115c:a1e0::4f2b' }), 'Tailscale IPv6 · fd7a:115c:a1e0::4f2b');
  assert.equal(addressTitle({ kind: 'lan', family: 4, address: '192.168.1.23' }), 'LAN · 192.168.1.23');
  assert.equal(addressHint({ interface: 'en0', encrypted: false }), 'en0, not encrypted', 'the list says which are not encrypted');
  assert.match(portLine(status({ state: 'error', error: { code: 'port-in-use', message: '' } })).text, /such as 4331\./);
});

test('devices, the countdown and the laptop permission row', () => {
  const now = Date.UTC(2026, 10, 23, 12);
  assert.equal(deviceLine({ createdAt: Date.UTC(2026, 10, 3), lastSeenAt: now - 10_000, lastAddress: '100.88.12.5' }, now), 'Connected now from 100.88.12.5 · paired 3 Nov');
  assert.equal(deviceLine({ createdAt: Date.UTC(2026, 9, 20), lastSeenAt: now - 2 * 3_600_000, lastAddress: '192.168.1.40' }, now), 'Last seen 2 hours ago from 192.168.1.40 · paired 20 Oct');
  assert.equal(countdown(9 * 60_000 + 42_000), 'Expires in 9:42');
  assert.equal(countdown(0), 'Link expired');
  assert.equal(permissionLine('granted').words, 'Allowed');
  assert.equal(permissionLine('blocked').words, 'Not allowed yet', 'the probe cannot tell an unanswered prompt from a denial');
  assert.equal(permissionLine('unknown').words, 'Can’t check right now');
  assert.match(permissionLine('blocked').text, /Answer the macOS prompt if it’s showing, or turn PodCode on in System Settings > Privacy & Security > Local Network\./);
  assert.equal(permissionLine('unknown').tone, 'quiet', 'unknown explains, quietly; it does not gate');
  assert.match(permissionLine('unknown').text, /PodCode couldn’t find your local network\. Over Tailscale you can go ahead; on a local network, check that this Mac is on the same network as the other Mac\./);
  assert.ok(permissionLine('blocked').text.includes(VPN_HINT), 'the VPN line when blocked');
  for (const state of ['granted', 'unknown'] as const) assert.ok(!permissionLine(state).text.includes(VPN_HINT), state);
});

test('machines: every state reads differently, and a Local Network block is never "unreachable"', () => {
  const m = (state: MachineView['state']): MachineView => ({
    id: 'mach_1a2b3c4d', name: 'Mac mini', host: '100.101.7.42', port: 4330, state, message: null, machine: 'mac-mini', deviceId: 'dev_1',
    apiVersion: 1, server: { version: '0.3.2', commit: null, build: null }, addedAt: 0, connectedAt: null, lastSeenAt: Date.UTC(2026, 10, 23, 14, 2), retryAt: null, agents: 6, models: null, engines: null, capabilities: null,
  });
  const lines = (['connected', 'connecting', 'unreachable', 'revoked', 'local-network-blocked', 'update-needed'] as const).map(s => [s, machineLine(m(s), '0.3.3')] as const);
  assert.equal(new Set(lines.map(([, l]) => l.text)).size, lines.length, 'six different lines');
  const get = (s: MachineView['state']) => lines.find(([k]) => k === s)![1];
  assert.equal(get('connected').text, 'Connected · 6 agents · 100.101.7.42:4330');
  assert.deepEqual([get('unreachable').tone, get('unreachable').action], ['warn', 'reconnect']);
  const blocked = get('local-network-blocked');
  assert.deepEqual([blocked.tone, blocked.action], ['danger', 'open-settings']);
  assert.equal(blocked.text, `Local network blocked · ${LOCAL_NETWORK_BLOCKED}`);
  assert.doesNotMatch(blocked.text, /unreachable/i);
  assert.match(machineLine({ ...m('unreachable'), retryAt: 1_000_000 + 12_000 }, '0.3.3', 1_000_000).text, / Trying again in 12 s\.$/, 'retryAt as seconds');
  assert.doesNotMatch(machineLine({ ...m('unreachable'), retryAt: null }, '0.3.3', 1_000_000).text, /Trying again/);
  assert.match(get('update-needed').text, /^Update needed · it runs PodCode 0\.3\.2, this laptop 0\.3\.3\./);
  assert.deepEqual(addError('local-network-blocked', 'connect EHOSTUNREACH'), { text: LOCAL_NETWORK_BLOCKED, blocked: true });
  assert.match(addError('pairing-refused', '').text, /used, expired or replaced/);
  assert.equal(addError('machine-full', 'Too many devices.').text, 'Too many devices.', 'otherwise the server says why');
});

test('the sidebar: a machine section lists all its agents by name, without its SuperAgent', () => {
  const agents = [
    { id: 'mach_1a2b3c4d--kai', name: 'Kai', createdAt: 1, machine: { id: 'mach_1a2b3c4d', name: 'Mac mini' } },
    { id: 'mach_1a2b3c4d--dee', name: 'Dee', createdAt: 2, machine: { id: 'mach_1a2b3c4d', name: 'Mac mini' }, projectIds: ['mach_1a2b3c4d--p'] },
    { id: 'c', name: 'Ada', createdAt: 3 },
    { id: 'mach_1a2b3c4d--super', name: 'SuperAgent', createdAt: 4, machine: { id: 'mach_1a2b3c4d', name: 'Mac mini' }, role: 'super' as const },
  ];
  const groups = agentsByMachine(agents, [{ id: 'mach_1a2b3c4d' }, { id: 'mach_00000000' }]);
  assert.deepEqual(groups.map(g => g.machineId), ['mach_1a2b3c4d'], 'a machine with no agents has no section');
  assert.equal(machineOf(agents[2]), null);
  assert.deepEqual(machineRailAgents(groups[0].agents).map(a => a.name), ['Dee', 'Kai']);
});

test('wiring: the host never gates pairing on the permission; the laptop gates Add, Continue and Connect', () => {
  const host = read('web/remote/RemoteAccessSettings.tsx');
  const laptop = read('web/remote/MachinesSettings.tsx');
  assert.ok(host.includes('HOST_PERMISSION_INFO') && HOST_PERMISSION_INFO.startsWith('This Mac only receives connections'));
  assert.doesNotMatch(host, /localNetwork\(|waits for Local Network/, 'no probe and no permission gate on the host');
  assert.match(host, /<SecondaryButton disabled=\{!listening\} onClick=\{\(\) => void createLink\(\)\}>/, 'Create pairing link waits only for listening (409)');
  assert.match(laptop, /const allowed = permission !== 'blocked';/, 'only Not allowed yet gates; Can’t check right now does not');
  assert.match(laptop, /data-add-machine disabled=\{!allowed\}/);
  assert.match(laptop, /data-add-continue disabled=\{!allowed \|\| !read\?\.ok\}/);
  assert.match(laptop, /data-add-connect disabled=\{!allowed \|\| adding\.busy\}/);
  for (const file of ['RemoteAccessSettings.tsx', 'MachinesSettings.tsx', 'parts.tsx']) {
    const src = read(`web/remote/${file}`);
    assert.doesNotMatch(src, /\bshadow-|<Kbd\b|⌘/, `${file}: no shadows or shortcut hints`);
  }
});

test('a machine\'s agent: its own models, dreams and settings still on that Mac, and a machine can be renamed here', () => {
  const store = read('web/remote/machinesStore.ts');
  assert.match(store, /s\.snapshot\?\.machines\?\.find\(m => m\.id === agent\.machine\?\.id\)\?\.models\?\.\[agent\.engine\]/, 'its machine\'s model lists (docs/ACH-88-client-api.md)');
  for (const file of ['web/panes/Composer.tsx', 'web/ui/UsageFooter.tsx']) assert.match(read(file), /useAgentModels\(agent\)/, file);
  assert.match(read('web/store.ts'), /case 'machines':\n\s+return \{ \.\.\.snapshot, machines: event\.machines \};/, 'the machines event keeps the list live');
  const sidebar = read('web/sidebar/Sidebar.tsx');
  assert.match(sidebar, /\{agent\.machine && agent\.role === 'super' \? null : <>\n\s+<DreamNowMenuRow agent=\{agent\} run=\{run\} \/>\n\s+<MenuRow icon=\{Settings\} title="Agent settings"/, 'Dream now and settings for a machine\'s agent as for one here (ACH-95, ACH-D130); never its SuperAgent (ACH-93); Remove since ACH-92');
  assert.match(read('web/remote/MachinesSettings.tsx'), /api\.renameMachine\(m\.id, name\)/);
});
