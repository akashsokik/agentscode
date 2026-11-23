// The real screens to capture and check (ACH-88), each a state of the mock and what the user did.
import { agentLayout, clickButton, load, mock, openSettings, settingsLayout, typeInto } from './app.mjs';
import { ALL_DEVICES, CLOCK, DEE, LINK, MACHINES, REFUSABLE, remote } from './fixture.mjs';

const LAN_LINK = 'podcode://192.168.1.23:4330/pair#k7Q4m9XP2wRTz6hD-c3nLs8VbY0aJfE1uG5iO_pKqNe';

function reset() {
  Object.assign(mock, { remote: remote('listening'), machines: [], localNetwork: 'granted', pairing: null, refuse: new Set(), addError: null, calls: [] });
}
const focusWindow = page => page.eval(`window.dispatchEvent(new Event('focus'))`).then(() => page.sleep(400));
const openAdd = async (page, link = LINK) => {
  await clickButton(page, 'Add a machine', '[aria-label="Settings"][role="region"]');
  await typeInto(page, 'input[aria-label="Pairing link"]', link);
};

export const SCENARIOS = [
  // Host: Settings > Remote access.
  { id: 'host-off', side: 'host', section: 'remote', brief: 'Remote access off (state: off)', setup: () => { mock.remote = remote('off'); } },
  { id: 'host-on', side: 'host', section: 'remote', brief: 'On, Tailscale address and port (state: listening, url)' },
  { id: 'host-address', side: 'host', section: 'remote', brief: 'The address list: Tailscale IPv4 and IPv6, LAN not encrypted',
    act: async page => { await page.click('[aria-label^="Address:"]'); await page.sleep(400); } },
  { id: 'host-on-lan', side: 'host', section: 'remote', brief: 'A LAN address: one quiet "not encrypted" line',
    setup: () => { mock.remote = remote('listening', { address: '192.168.1.23', url: 'http://192.168.1.23:4330' }); } },
  { id: 'host-pair', side: 'host', section: 'remote', brief: 'Create pairing link: QR code, countdown, the whole link, one Copy',
    setup: () => { mock.pairing = { link: LINK, expiresAt: CLOCK + 9 * 60_000 + 42_000 }; },
    act: async page => { await clickButton(page, 'Create pairing link'); await page.sleep(400); } },
  { id: 'host-pair-waiting', side: 'host', section: 'remote', brief: 'An unused link, dialog closed, with Cancel link (pairing: { expiresAt })',
    setup: () => { mock.remote = remote('listening', { pairing: { expiresAt: CLOCK + 8 * 60_000 + 15_000 } }); } },
  { id: 'host-devices', side: 'host', section: 'remote', brief: 'Paired devices with Revoke, and its confirm under the row',
    setup: () => { mock.remote = remote('listening', { devices: ALL_DEVICES }); },
    act: async page => { await clickButton(page, 'Revoke', '[aria-label="Settings"][role="region"]', 2); } },
  { id: 'host-error-address', side: 'host', section: 'remote', brief: 'Error: no-private-address (retries every 30 s)', setup: () => { mock.remote = remote('no-private-address'); } },
  { id: 'host-error-gone', side: 'host', section: 'remote', brief: 'Error: address-not-on-machine (retries every 30 s)', setup: () => { mock.remote = remote('address-not-on-machine'); } },
  { id: 'host-error-port', side: 'host', section: 'remote', brief: 'Error: port-in-use, with Use 4331 (retries every 30 s)', setup: () => { mock.remote = remote('port-in-use'); } },
  { id: 'host-error-refused', side: 'host', section: 'remote', brief: 'A refused address: PATCH 400 address-refused, nothing changed',
    setup: () => { mock.remote = remote('listening', { addresses: [...remote('listening').addresses, REFUSABLE] }); mock.refuse = new Set([REFUSABLE.address]); },
    act: async page => { await page.click('[aria-label^="Address:"]'); await page.sleep(300); await clickButton(page, REFUSABLE.address, '[role="listbox"]'); await page.sleep(300); } },
  { id: 'host-error-listen', side: 'host', section: 'remote', brief: 'Error: listen-failed, the server\'s message, Try again', setup: () => { mock.remote = remote('listen-failed'); } },

  // Laptop: Settings > Machines and Add a machine.
  { id: 'machines', side: 'laptop', section: 'machines', brief: 'Machines: connected, connecting, unreachable, revoked, local network blocked, update needed',
    setup: () => { mock.machines = MACHINES.all; } },
  { id: 'machines-blocked', side: 'laptop', section: 'machines', brief: 'Local Network permission Not allowed yet (blocked): Add a machine waits, VPN line',
    setup: () => { mock.machines = MACHINES.connected; mock.localNetwork = 'blocked'; } },
  { id: 'machines-unknown', side: 'laptop', section: 'machines', brief: 'Local Network permission Can’t check right now (unknown): a quiet line, Add a machine stays enabled',
    setup: () => { mock.localNetwork = 'unknown'; } },
  { id: 'add-link', side: 'laptop', section: 'machines', brief: 'Add a machine, step 1: the link pasted, what it points at',
    act: async page => { await openAdd(page); } },
  { id: 'add-link-blocked', side: 'laptop', section: 'machines', brief: 'Add a machine while the permission is Not allowed yet: Continue waits',
    act: async page => { await openAdd(page); mock.localNetwork = 'blocked'; await focusWindow(page); } },
  { id: 'add-name', side: 'laptop', section: 'machines', brief: 'Add a machine, step 2: name it, then Connect',
    act: async page => { await openAdd(page); await clickButton(page, 'Continue'); await typeInto(page, 'input[aria-label="Name"]', 'Mac mini'); } },
  { id: 'add-local-network', side: 'laptop', section: 'machines', brief: 'Connect fails, "No route to host": Local network blocked, Connect then waits',
    act: async page => {
      await openAdd(page, LAN_LINK); await clickButton(page, 'Continue'); await typeInto(page, 'input[aria-label="Name"]', 'Den Mac mini');
      mock.addError = { error: 'connect EHOSTUNREACH 192.168.1.23:4330', code: 'local-network-blocked' };
      await clickButton(page, 'Connect', '[aria-label="Settings"][role="region"]');
      mock.localNetwork = 'blocked'; await focusWindow(page);
    } },

  // Laptop: the sidebar and panes.
  { id: 'sidebar', side: 'laptop', layout: agentLayout([DEE]), brief: 'Sidebar, option A: the Mac mini\'s section, one-line rows',
    setup: () => { mock.machines = MACHINES.connected; } },
  { id: 'pane-split', side: 'laptop', layout: agentLayout(['ada', DEE], 1), brief: 'A local pane and a remote pane: the same components; the folder word names the Mac',
    setup: () => { mock.machines = MACHINES.connected; } },
  { id: 'unreachable', side: 'laptop', layout: agentLayout([DEE]), brief: 'The Mac mini unreachable: its section dims and says so',
    setup: () => { mock.machines = MACHINES.unreachable; } },
];

/** Puts the app in a scenario's state. */
export async function show(page, scenario, theme) {
  reset();
  scenario.setup?.();
  await load(page, { theme, layout: scenario.layout ?? settingsLayout });
  if (scenario.section) await openSettings(page, scenario.section);
  await scenario.act?.(page);
  await page.sleep(300);
}
