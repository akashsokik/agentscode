import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import { REMOTE_CAPABILITIES, REMOTE_PROTOCOL, type RemoteHello } from '../shared/remote.ts';
import { remoteBrowserTabs, remoteTabAllowed } from '../shared/remoteBrowser.ts';
import type { MachineView } from '../shared/machines.ts';
import type { ServerEvent } from '../shared/types.ts';
import { BrowserBridge } from '../server/browserBridge.ts';
import { Hub } from '../server/hub.ts';
import { isRemoteRoute, REMOTE_EVENTS } from '../server/remoteRoutes.ts';
import { fakeMain, MINI_HOST, pageFeed, remoteCall, startLaptop, startMini, tabState, waitFor } from './remoteBrowserHelpers.ts';

// ACH-96 S9.1 (ACH-D131, ACH-D140; docs/ACH-96-remote-browser.md section 4, rules 1 and 2): a Mac
// lists its agents' browser tabs to paired devices, never the SuperAgent's or its user's own, and a
// paired Mac's tabs reach this Mac's windows namespaced.

const AGENTS = [{ id: 'ada', role: 'dev' }, { id: 'super', role: 'super' }];

test('which tabs a paired device may see: an agent\'s, never the user\'s own or the SuperAgent\'s', () => {
  assert.equal(remoteTabAllowed({ agentId: 'ada' }, AGENTS), 'ok');
  assert.equal(remoteTabAllowed({ agentId: null }, AGENTS), 'not-an-agent-tab', 'the person at the mini\'s own tab');
  assert.equal(remoteTabAllowed({ agentId: 'super' }, AGENTS), 'super-not-allowed', 'ACH-D140');
  assert.equal(remoteTabAllowed({ agentId: 'gone' }, AGENTS), 'not-an-agent-tab', 'an agent this Mac no longer has');
  const seen = remoteBrowserTabs([tabState('b1', 'ada', { paused: true, takenBy: 'M3 laptop' }), tabState('b2', null), tabState('b3', 'super')], AGENTS);
  assert.deepEqual(seen.map(t => t.id), ['b1']);
  assert.equal('takenBy' in seen[0], false, 'this Mac\'s list of devices stays here');
  assert.equal(seen[0].paused, true);
});

test('bridge v2: main\'s tab list and tab events keep the server\'s list; main going away empties it', () => {
  const bridge = new BrowserBridge();
  const changes: (string | undefined)[] = [];
  bridge.onTabs(change => changes.push(change.opened));
  const main = fakeMain(bridge);
  main.tabs([tabState('b1', 'ada'), tabState('b2', null), { id: 7 } as never]);
  assert.deepEqual(bridge.tabList().map(t => t.id), ['b1', 'b2'], 'a malformed tab is left out');
  main.event({ type: 'opened', tab: tabState('b3', 'ada'), side: true });
  main.event({ type: 'state', tab: tabState('b1', 'ada', { title: 'Docs' }) });
  main.event({ type: 'closed', id: 'b2' });
  main.event({ type: 'closed', id: 'nope' });
  assert.deepEqual(bridge.tabList().map(t => t.id), ['b1', 'b3']);
  assert.equal(bridge.tab('b1')?.title, 'Docs');
  assert.deepEqual(changes, [undefined, 'b3', undefined, undefined], 'one change per event that changed the list; none for an unknown close');
  // Main's socket closes (the desktop app quit): no tabs until it says hello again.
  const other = { send: () => {} };
  bridge.connect(other);
  bridge.receive({ type: 'browser:tabs', tabs: [] }, main.transport);
  assert.equal(bridge.tabList().length, 2, 'a replaced transport is not heard');
  const detach = bridge.connect(main.transport);
  detach();
  assert.equal(bridge.tabList().length, 0);
});

test('Hub.broadcastRemote reaches paired devices through their view, never this Mac\'s windows', () => {
  const hub = new Hub();
  const socket = () => ({ readyState: 1, OPEN: 1, sent: [] as string[], send(p: string) { this.sent.push(p); }, on() {} });
  const window = socket();
  const device = socket();
  const filtered = socket();
  hub.add(window as never);
  hub.add(device as never, event => event);
  hub.add(filtered as never, () => null);
  hub.broadcastRemote({ type: 'browserTabs', tabs: [] });
  assert.equal(window.sent.length, 0);
  assert.equal(device.sent.length, 1);
  assert.equal(filtered.sent.length, 0);
});

test('routes and events: the tab list is a remote route and event; the browser bridge stays local', () => {
  assert.equal(isRemoteRoute('GET', '/api/browser/tabs'), true);
  assert.equal(REMOTE_EVENTS.has('browserTabs'), true);
  assert.ok((REMOTE_CAPABILITIES as readonly string[]).includes('browser'));
});

test('the mini lists its agents\' tabs to a paired device: hello says browser; route and feed leave out the user\'s and the SuperAgent\'s', async () => {
  const mini = await startMini();
  try {
    const main = fakeMain(mini.manager.browser);
    main.tabs([tabState('b1', mini.agent.id), tabState('b2', null), tabState('b3', mini.sup.id)]);
    const { token } = mini.pair();
    const hello = await remoteCall(mini.port, 'GET', '/api/remote/hello', token);
    assert.ok((hello.body as RemoteHello).capabilities?.includes('browser'));
    const listed = await remoteCall(mini.port, 'GET', '/api/browser/tabs', token);
    assert.equal(listed.status, 200);
    assert.deepEqual((listed.body as { id: string }[]).map(t => t.id), ['b1']);
    assert.equal((await remoteCall(mini.port, 'GET', '/api/browser/tabs', null)).status, 401);

    const ws = new WebSocket(`ws://127.0.0.1:${mini.port}/ws`, [REMOTE_PROTOCOL], { headers: { Host: MINI_HOST, Authorization: `Bearer ${token}` } });
    const events: ServerEvent[] = [];
    ws.on('message', data => events.push(JSON.parse(String(data)) as ServerEvent));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const first = await waitFor('the tab list on connect', () => events.find(e => e.type === 'browserTabs'));
    assert.deepEqual(first.type === 'browserTabs' && first.tabs.map(t => t.id), ['b1']);

    events.length = 0;
    main.event({ type: 'opened', tab: tabState('b4', mini.agent.id), side: true });
    const opened = await waitFor('an agent\'s new tab', () => events.find(e => e.type === 'browserTabs'));
    assert.equal(opened.type === 'browserTabs' && opened.opened, 'b4');
    events.length = 0;
    main.event({ type: 'opened', tab: tabState('b5', mini.sup.id), side: true });
    const superOpened = await waitFor('the list after the SuperAgent\'s tab', () => events.find(e => e.type === 'browserTabs'));
    assert.equal(superOpened.type === 'browserTabs' && superOpened.opened, undefined, 'the SuperAgent\'s tab is never named');
    assert.deepEqual(superOpened.type === 'browserTabs' && superOpened.tabs.map(t => t.id), ['b1', 'b4']);
    ws.close();
  } finally {
    await mini.close();
  }
});

test('a paired Mac\'s tabs reach this Mac\'s windows namespaced, a new window gets them, and removing the Mac drops them', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(mini.port);
  try {
    const main = fakeMain(mini.manager.browser);
    main.tabs([]);
    const page = await pageFeed(laptop.port, laptop.key, laptop.sockets);
    const view = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    await waitFor('the mini\'s empty list', () => page.events.find(e => e.type === 'browserTabs'));
    // A window that connects while the mini has no tab still hears it, so the mini's first tab opens beside there.
    const reloaded = await pageFeed(laptop.port, laptop.key, laptop.sockets);
    const empty = await waitFor('an empty list for a window that connects', () => reloaded.events.find(e => e.type === 'browserTabs'));
    assert.deepEqual(empty.type === 'browserTabs' && [empty.machineId, empty.tabs], [view.id, []]);
    reloaded.ws.close();
    page.events.length = 0;
    main.tabs([tabState('b1', mini.agent.id), tabState('b3', mini.sup.id)]);
    assert.ok(((await laptop.machine()).capabilities ?? []).includes('browser'));
    const listed = await waitFor('the mini\'s tabs here', () => page.events.find(e => e.type === 'browserTabs'));
    assert.ok(listed.type === 'browserTabs');
    assert.equal(listed.machineId, view.id);
    assert.deepEqual(listed.tabs.map(t => [t.id, t.agentId]), [[`${view.id}--b1`, `${view.id}--${mini.agent.id}`]]);

    page.events.length = 0;
    main.event({ type: 'opened', tab: tabState('b2', mini.agent.id), side: true });
    const opened = await waitFor('the new tab', () => page.events.find(e => e.type === 'browserTabs'));
    assert.equal(opened.type === 'browserTabs' && opened.opened, `${view.id}--b2`);

    const later = await pageFeed(laptop.port, laptop.key, laptop.sockets);
    const onConnect = await waitFor('the list for a window that connects', () => later.events.find(e => e.type === 'browserTabs'));
    assert.deepEqual(onConnect.type === 'browserTabs' && onConnect.tabs.map(t => t.id), [`${view.id}--b1`, `${view.id}--b2`]);
    assert.equal(onConnect.type === 'browserTabs' && onConnect.opened, undefined, 'nothing pops open on connect');

    page.events.length = 0;
    assert.equal((await laptop.call('DELETE', `/api/machines/${view.id}`)).status, 204);
    const dropped = await waitFor('its tabs gone', () => page.events.find(e => e.type === 'browserTabs'));
    assert.deepEqual(dropped.type === 'browserTabs' && [dropped.machineId, dropped.tabs.length], [view.id, 0]);
    page.ws.close();
    later.ws.close();
  } finally {
    await laptop.close();
    await mini.close();
  }
});
