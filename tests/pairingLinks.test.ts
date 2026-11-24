import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { PairingLinks, pairingLinkFrom, pairingLinkFromArgv } from '../electron/pairingLinks.ts';
import { pairingLink } from '../shared/remote.ts';

// ACH-90: podcode:// pairing links open PodCode. Main checks and holds them until the window's page
// is ready; the page opens Settings > Machines > Add a machine at step 2 with the link filled in.

// A stand-in localStorage before web/layout.ts loads (as tests/settingsPage.test.ts does).
const saved = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) },
});
const layout = await import('../web/layout.ts');
const pairing = await import('../web/remote/pairingLinks.ts');

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const CODE = 'k7Q4m9XP2wRTz6hD-c3nLs8VbY0aJfE1uG5iO_pKqNe';
const LAN = pairingLink('192.168.0.76', 4330, CODE);
const TAILSCALE = pairingLink('100.101.7.42', 4330, CODE);

test('only a pairing link PodCode would pair with passes main\'s filter', () => {
  assert.equal(pairingLinkFrom(LAN), LAN);
  assert.equal(pairingLinkFrom(TAILSCALE), TAILSCALE);
  assert.equal(pairingLinkFrom(pairingLink('fd7a:115c:a1e0::1', 4330, CODE)), `podcode://[fd7a:115c:a1e0::1]:4330/pair#${CODE}`);
  for (const bad of [
    `podcode://192.168.0.76:4330/other#${CODE}`, // another path
    `podcode://192.168.0.76:4330/pair?x=1#${CODE}`, // a query
    `podcode://192.168.0.76:4330/pair#short`, // a bad code
    `podcode://192.168.0.76:4330/pair`, // no code
    `podcode://192.168.0.76/pair#${CODE}`, // no port
    `podcode://8.8.8.8:4330/pair#${CODE}`, // a public host
    `podcode://127.0.0.1:4320/pair#${CODE}`, // this Mac's own server
    `podcode://example.com:4330/pair#${CODE}`, // a name, not an address
    `http://192.168.0.76:4330/pair#${CODE}`, // another scheme
    `https://example.com/?link=podcode://192.168.0.76:4330/pair#${CODE}`,
    `podcode:${'x'.repeat(600)}`,
    'podcode://', '', 42, null, undefined, { link: LAN },
  ]) assert.equal(pairingLinkFrom(bad), null, String(bad));
  // A launch's arguments (Windows, Linux): the first pairing link among them.
  assert.equal(pairingLinkFromArgv(['/Applications/PodCode.app/Contents/MacOS/PodCode', '--flag', LAN]), LAN);
  assert.equal(pairingLinkFromArgv(['PodCode', `podcode://8.8.8.8:4330/pair#${CODE}`]), null);
});

test('main holds a link that comes before the window\'s page, and hands it over once the page is ready', () => {
  const links = new PairingLinks();
  const sent: string[] = [];
  // Before any window: held.
  assert.equal(links.receive(LAN), true);
  assert.equal(links.receive('podcode://nope'), false, 'not a pairing link: dropped');
  assert.equal(sent.length, 0);
  // The page loads: the held link goes, once.
  links.attach(link => sent.push(link));
  assert.deepEqual(sent, [LAN]);
  // While the page is up: straight through.
  links.receive(TAILSCALE);
  assert.deepEqual(sent, [LAN, TAILSCALE]);
  // A reload or a closed window: held again; only the newest is kept.
  links.detach();
  links.receive(LAN);
  links.receive(TAILSCALE);
  const after: string[] = [];
  links.attach(link => after.push(link));
  assert.deepEqual(after, [TAILSCALE]);
  assert.deepEqual(sent, [LAN, TAILSCALE], 'the old page got nothing more');
});

test('the page routes a link from the bridge to Settings > Machines with the link; anything else changes nothing', () => {
  const bridge: { deliver?: (link: string) => void } = {};
  pairing.listenForPairingLinks({ onPairingLink: callback => { bridge.deliver = callback; return () => undefined; } });
  assert.ok(bridge.deliver, 'subscribed to the desktop bridge');
  layout.closeSettings();
  const before = pairing.pairingLinkOpened().nonce;
  bridge.deliver(LAN);
  assert.equal(layout.getLayout().settingsOpen, true);
  assert.equal(layout.getLayout().settingsSection, 'machines');
  assert.deepEqual(pairing.pairingLinkOpened(), { link: LAN, nonce: before + 1 });
  // The form has it: forgotten, but the nonce stays (the form stays mounted).
  pairing.clearPairingLink();
  assert.deepEqual(pairing.pairingLinkOpened(), { link: null, nonce: before + 1 });
  // Not a pairing link, or a public host: nothing opens.
  layout.closeSettings();
  for (const bad of ['https://example.com', `podcode://8.8.8.8:4330/pair#${CODE}`, 42]) assert.equal(pairing.openPairingLink(bad), false);
  assert.equal(layout.getLayout().settingsOpen, false);
  assert.equal(pairing.pairingLinkOpened().nonce, before + 1);
  // A browser tab has no bridge: nothing to listen to.
  pairing.listenForPairingLinks(null);
  pairing.listenForPairingLinks({});
});

test('the wiring: the scheme in the bundle, main\'s handlers, the preload event, and the form at step 2', () => {
  const pkg = JSON.parse(read('package.json')) as { build: { protocols?: { name: string; schemes: string[] }[] } };
  assert.deepEqual(pkg.build.protocols, [{ name: 'PodCode', schemes: ['podcode'] }], 'CFBundleURLTypes in the packaged Info.plist');

  const main = read('electron/main.ts');
  assert.match(main, /app\.on\('open-url', \(event, url\) => \{\s*event\.preventDefault\(\);\s*if \(pairingLinks\.receive\(url\)\) showWindow\(\);/);
  assert.ok(main.indexOf("app.on('open-url'") < main.indexOf('app.whenReady()'), 'open-url is registered before ready, so a launch by the link is caught');
  assert.match(main, /app\.on\('second-instance', \(_event, argv\) => \{\s*const link = pairingLinkFromArgv\(argv\);/);
  assert.match(main, /if \(app\.isPackaged\) app\.setAsDefaultProtocolClient\('podcode'\);/);
  assert.match(main, /contents\.on\('did-finish-load', \(\) => pairingLinks\.attach\(/);
  assert.match(main, /contents\.on\('did-start-loading', \(\) => pairingLinks\.detach\(\)\);/);
  // Never logged: no console line names a link.
  for (const file of ['electron/pairingLinks.ts', 'web/remote/pairingLinks.ts']) assert.doesNotMatch(read(file), /console\./, file);
  const handlers = main.slice(main.indexOf("app.on('open-url'"), main.indexOf("app.on('activate'"));
  assert.doesNotMatch(handlers, /console\./);

  const preload = read('electron/preload.cts');
  assert.match(preload, /ipcRenderer\.on\('pairing:link'/);
  assert.match(preload, /exposeInMainWorld\('podcodeDesktop', \{[^}]*onPairingLink \}\)/);

  const machines = read('web/remote/MachinesSettings.tsx');
  assert.match(machines, /step: readLink\(openedLink\)\.ok \? 2 : 1, link: openedLink/, 'a good link starts at step 2, filled in');
  const page = read('web/panes/SettingsPage.tsx');
  assert.match(page, /<MachinesSettings key=\{pairing\.nonce\} link=\{pairing\.link \?\? undefined\} \/>/);
  assert.match(read('web/main.tsx'), /import '\.\/remote\/pairingLinks\.ts';/);
});
