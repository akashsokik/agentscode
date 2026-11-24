import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import type { MachineView } from '../shared/machines.ts';
import { REMOTE_PROTOCOL } from '../shared/remote.ts';
import type { HostMessage } from '../shared/remoteBrowser.ts';
import { REMOTE_SOCKETS, LOCAL_ONLY_SOCKETS } from '../server/remoteRoutes.ts';
import { USER_HEADER } from '../server/userAuth.ts';
import { fakeMain, MINI_HOST, startLaptop, startMini, tabState, waitFor } from './remoteBrowserHelpers.ts';

// ACH-96 S9.2 end to end, in one process: the mini's remote listener with a stand-in for its
// desktop app's main process, and the laptop's server relaying a page's view of the mini's tab.

interface Opened {
  ws?: WebSocket;
  status?: number;
  body?: { code?: string };
  json: HostMessage[];
  frames: Buffer[];
  closed: { code: number; reason: string } | null;
}

/** A socket to the mini's listener (as the laptop's server opens it) or to the laptop (as its page does). */
function open(url: string, headers: Record<string, string>, protocols: string[] = []): Promise<Opened> {
  const ws = new WebSocket(url, protocols, { headers });
  const got: Opened = { json: [], frames: [], closed: null };
  ws.on('message', (data, binary) => {
    if (binary) got.frames.push(data as Buffer);
    else got.json.push(JSON.parse(String(data)) as HostMessage);
  });
  ws.on('close', (code, reason) => { got.closed = { code, reason: reason.toString() }; });
  return new Promise(resolve => {
    ws.once('open', () => { got.ws = ws; resolve(got); });
    ws.once('unexpected-response', (_req, res) => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        got.status = res.statusCode;
        try { got.body = JSON.parse(Buffer.concat(chunks).toString()); } catch { got.body = undefined; }
        resolve(got);
      });
    });
    ws.once('error', () => resolve(got));
  });
}

const toMini = (port: number, tabId: string, token: string | null) =>
  open(`ws://127.0.0.1:${port}/ws/browser/${tabId}`, { Host: MINI_HOST, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, [REMOTE_PROTOCOL]);
const lastState = (o: Opened) => o.json.filter((m): m is Extract<HostMessage, { t: 'state' }> => m.t === 'state').at(-1);

test('the socket is a remote route; the browser bridge stays local', () => {
  assert.ok(REMOTE_SOCKETS.includes('/ws/browser/:tabId'));
  assert.ok(LOCAL_ONLY_SOCKETS.includes('/browser-bridge'));
});

test('the mini\'s /ws/browser: a device token, and only an agent\'s tab; the user\'s own and the SuperAgent\'s are refused before it opens', async () => {
  const mini = await startMini();
  try {
    fakeMain(mini.manager.browser).tabs([tabState('b1', mini.agent.id), tabState('mine', null), tabState('sup', mini.sup.id)]);
    const { token } = mini.pair();
    assert.equal((await toMini(mini.port, 'b1', null)).status, 401);
    assert.equal((await toMini(mini.port, 'b1', 'not-a-token')).status, 401);
    const mine = await toMini(mini.port, 'mine', token);
    assert.deepEqual([mine.status, mine.body?.code], [403, 'not-an-agent-tab']);
    const sup = await toMini(mini.port, 'sup', token);
    assert.deepEqual([sup.status, sup.body?.code], [403, 'super-not-allowed']);
    assert.equal((await toMini(mini.port, 'gone', token)).status, 404);
    const ok = await toMini(mini.port, 'b1', token);
    assert.ok(ok.ws, 'an agent\'s tab opens');
    ok.ws!.close();
  } finally {
    await mini.close();
  }
});

test('watching, then driving: frames arrive as binary, input waits for Take over, which pauses the agent for "M3 laptop", and Hand back returns it', async () => {
  const mini = await startMini();
  try {
    const main = fakeMain(mini.manager.browser);
    main.tabs([tabState('b1', mini.agent.id)]);
    const { token } = mini.pair('M3-laptop.local');
    const viewer = await toMini(mini.port, 'b1', token);
    assert.ok(viewer.ws);
    await waitFor('the first state', () => lastState(viewer));
    viewer.ws!.send(JSON.stringify({ t: 'size', w: 700, h: 500, dpr: 2 }));
    await waitFor('the screencast to start', () => main.ops('start').length);
    assert.deepEqual(main.ops('start')[0].args, { maxWidth: 1400, maxHeight: 1000 });
    main.receive({ type: 'browser:frame', tabId: 'b1', data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) });
    await waitFor('a frame', () => viewer.frames.length);
    assert.deepEqual([...viewer.frames[0]], [0xff, 0xd8, 0xff, 0xd9]);
    await waitFor('the ack', () => main.ops('ack').length);

    viewer.ws!.send(JSON.stringify({ t: 'mouse', kind: 'down', x: 5, y: 5, button: 'left', clicks: 1, mods: 0 }));
    viewer.ws!.send(JSON.stringify({ t: 'take-over' }));
    await waitFor('control', () => main.ops('control').length);
    assert.deepEqual(main.ops('control')[0].args, { takenBy: 'M3 laptop' }, 'its friendly name, for the mini\'s driver bar');
    assert.equal(main.ops('input').length, 0, 'the click before Take over was dropped');
    await waitFor('driving', () => lastState(viewer)?.controller === 'you');
    viewer.ws!.send(JSON.stringify({ t: 'text', text: 'hello' }));
    viewer.ws!.send(JSON.stringify({ t: 'key', kind: 'down', key: 'q', code: 'KeyQ', mods: 4 }));
    await waitFor('the text', () => main.ops('input').length);
    assert.deepEqual(main.ops('input').map(m => m.args), [{ input: { t: 'text', text: 'hello' } }], 'Cmd+Q never reaches main');

    viewer.ws!.send(JSON.stringify({ t: 'hand-back' }));
    await waitFor('hand back', () => main.ops('control').length === 2);
    assert.deepEqual(main.ops('control')[1].args, { takenBy: null });
    viewer.ws!.close();
    await waitFor('the screencast to stop', () => main.ops('stop').length);
  } finally {
    await mini.close();
  }
});

test('revoking the laptop on the mini ends its stream and hands the tab back at once', async () => {
  const mini = await startMini();
  try {
    const main = fakeMain(mini.manager.browser);
    main.tabs([tabState('b1', mini.agent.id)]);
    const device = mini.pair();
    const viewer = await toMini(mini.port, 'b1', device.token);
    viewer.ws!.send(JSON.stringify({ t: 'take-over' }));
    await waitFor('control', () => main.ops('control').length);
    assert.equal(mini.access.revoke(device.id), true);
    await waitFor('the socket closed', () => viewer.closed);
    assert.deepEqual(main.ops('control').map(m => m.args), [{ takenBy: 'M3 laptop' }, { takenBy: null }], 'handed back now, not in 60 s');
    assert.equal((await toMini(mini.port, 'b1', device.token)).status, 401);
  } finally {
    await mini.close();
  }
});

test('through the laptop: the page\'s view is relayed both ways; an older PodCode is never asked; a local tab id is refused; revoked or unreachable closes 4404', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(mini.port);
  try {
    const main = fakeMain(mini.manager.browser);
    main.tabs([tabState('b1', mini.agent.id)]);
    const view = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    const page = (id: string) => open(`ws://127.0.0.1:${laptop.port}/ws/browser/${id}`, { [USER_HEADER]: laptop.key.token }).then(o => { if (o.ws) laptop.sockets.add(o.ws); return o; });

    const viewer = await page(`${view.id}--b1`);
    assert.ok(viewer.ws);
    viewer.ws!.send(JSON.stringify({ t: 'size', w: 640, h: 400, dpr: 1 }));
    await waitFor('the screencast on the mini', () => main.ops('start').length);
    main.receive({ type: 'browser:frame', tabId: 'b1', data: new Uint8Array([1, 2, 3]) });
    await waitFor('the frame on the page', () => viewer.frames.length);
    assert.deepEqual([...viewer.frames[0]], [1, 2, 3], 'relayed unchanged');
    viewer.ws!.send(JSON.stringify({ t: 'take-over' }));
    await waitFor('control on the mini', () => main.ops('control').length);
    await waitFor('driving, as the page sees it', () => lastState(viewer)?.controller === 'you');
    assert.equal(lastState(viewer)?.tab.id, 'b1', 'the mini\'s own id; the page keeps its namespaced one');
    viewer.ws!.close(1000);
    await waitFor('the mini\'s screencast stops', () => main.ops('stop').length);

    // Not this Mac's own tabs: those are native views.
    const local = await page('b1');
    assert.ok(!local.ws || local.closed, 'refused');

    // An older PodCode, whose hello lacks `browser`: never asked.
    const conns = (laptop.machines as unknown as { conns: Map<string, { capabilities: string[] | null }> }).conns;
    const conn = conns.get(view.id)!;
    const saved = conn.capabilities;
    conn.capabilities = (saved ?? []).filter(c => c !== 'browser');
    let upgrades = 0;
    mini.remote.http.on('upgrade', req => { if (String(req.url).startsWith('/ws/browser/')) upgrades++; });
    const older = await page(`${view.id}--b1`);
    await waitFor('closed', () => older.closed);
    assert.equal(older.closed?.code, 4409);
    assert.match(older.closed?.reason ?? '', /older PodCode/);
    assert.equal(upgrades, 0);
    conn.capabilities = saved;

    // Revoked on the mini: closes 4404 here.
    assert.equal(mini.access.revoke(view.deviceId), true);
    await waitFor('revoked', async () => (await laptop.machine()).state === 'revoked');
    const revoked = await page(`${view.id}--b1`);
    await waitFor('closed', () => revoked.closed);
    assert.equal(revoked.closed?.code, 4404);

    // Paired again, then the mini goes away: unreachable, and closes 4404 too.
    assert.equal((await laptop.call('POST', '/api/machines', { link: mini.link() })).status, 201);
    await waitFor('connected again', async () => (await laptop.machine()).state === 'connected');
    await mini.close();
    await waitFor('unreachable', async () => (await laptop.machine()).state === 'unreachable');
    const away = await page(`${view.id}--b1`);
    await waitFor('closed', () => away.closed);
    assert.equal(away.closed?.code, 4404);
  } finally {
    await laptop.close();
    await mini.close();
  }
});
