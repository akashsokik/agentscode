// Ported from tests/websocket.test.ts (ACH-256): the app's socket against any PODCODE_CONTRACT_TARGET.
// Not ported: "the built app is served for client routes": a child server serves this checkout's own
// dist/, which the test cannot set up (see README.md).
import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import { start, targetKind } from './target.ts';

test('a local socket gets a snapshot, then live events', async () => {
  const t = await start();
  try {
    const events = await t.ws();
    const first = await events.next(undefined, 'the first message');
    assert.equal(first.type, 'snapshot');
    // The open terminals follow the snapshot; they have their own feed event.
    assert.deepEqual(events.messages[1] ?? await events.next(m => m !== first, 'the second message'), { type: 'terminals', terminals: [] });
    // Then which build the server serves, for stale pages (web/staleBuild.ts): an id, or null without a build.
    const build = await events.next(m => m.type === 'build', 'the build');
    assert.equal(events.messages.indexOf(build), 2);
    assert.ok(build.id === null || typeof build.id === 'string');
    const cursor = events.messages.length;
    const response = await t.http('POST', '/api/projects', { path: t.dir('live') });
    assert.equal(response.status, 201);
    // ACH-302: async model discovery may publish between the initial frames and this project.
    const next = await events.next(m => m.type === 'project' && events.messages.indexOf(m) >= cursor, 'the newly added project', 20_000);
    assert.deepEqual(next.project, response.json);
    await events.close();
  } finally {
    await t.stop();
  }
});

test('sockets from other origins are refused', async () => {
  const t = await start();
  try {
    const ws = new WebSocket(`${t.base.replace(/^http/, 'ws')}/ws`, { headers: { Origin: 'https://evil.example', 'x-podcode-user': t.key } });
    const outcome = await new Promise<string>(resolve => {
      ws.once('open', () => resolve('open'));
      ws.once('error', () => resolve('refused'));
    });
    assert.equal(outcome, 'refused');
  } finally {
    await t.stop();
  }
});

// ACH-452: under core=rust the core issues /ws's tickets and checks the handshake itself. These pin
// what the TypeScript server does (PODCODE_CONTRACT_TARGET=ts is the oracle), frames byte for byte.

test('the socket greets with the snapshot, the terminals and the build, and sends events as their routes\' JSON', async () => {
  const t = await start();
  try {
    const events = await t.ws();
    await events.next(m => m.type === 'build', 'the greeting');
    // The snapshot is GET /api/state's, its fields in the same order (their values may move on since).
    const state = await t.http('GET', '/api/state');
    assert.equal(events.messages[0].type, 'snapshot');
    assert.ok(events.raw[0].startsWith('{"type":"snapshot","data":{'), events.raw[0].slice(0, 40));
    assert.deepEqual(Object.keys(events.messages[0].data), Object.keys(state.json));
    assert.equal(events.raw[1], '{"type":"terminals","terminals":[]}');
    assert.match(events.raw[2], /^\{"type":"build","id":(null|"[^"\\]*")\}$/);
    // A live event is the route's own JSON, byte for byte, in an envelope of its type.
    const cursor = events.raw.length;
    const response = await t.http('POST', '/api/projects', { path: t.dir('frames') });
    assert.equal(response.status, 201);
    await events.next(m => m.type === 'project' && events.messages.indexOf(m) >= cursor, 'the project event', 20_000);
    const frame = events.raw.slice(cursor).find(raw => raw.startsWith('{"type":"project",'));
    assert.equal(frame, `{"type":"project","project":${response.text}}`);
    await events.close();
  } finally {
    await t.stop();
  }
});

test('a socket ticket opens one /ws socket, from the Origin it was issued to', async () => {
  const t = await start();
  try {
    const ws = `${t.base.replace(/^http/, 'ws')}/ws`;
    const issue = async (origin = t.base) => {
      const answer = await t.http('POST', '/api/auth/socket-ticket', { path: '/ws' }, { Origin: origin });
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.headers.get('cache-control'), 'no-store');
      assert.deepEqual(Object.keys(answer.json), ['ticket']);
      assert.match(answer.json.ticket, /^[0-9a-f]{64}$/);
      return answer.json.ticket as string;
    };
    const open = (ticket: string, origin = t.base) => new Promise<string>(resolve => {
      const socket = new WebSocket(ws, [`podcode-ticket.${ticket}`], { headers: { Origin: origin } });
      socket.once('open', () => { resolve(`open ${socket.protocol}`); socket.close(); });
      socket.once('error', () => resolve('refused'));
    });
    const ticket = await issue();
    assert.equal(await open(ticket), `open podcode-ticket.${ticket}`, 'the ticket is the protocol the server picks');
    assert.equal(await open(ticket), 'refused', 'once only');
    const local = t.base.replace('127.0.0.1', 'localhost');
    assert.equal(await open(await issue(), local), 'refused', 'from another Origin');
    // The same name with its own ticket opens, so the refusal above is the ticket's Origin binding. Not
    // in process: that server's port is a random one its Origin check never counts as PodCode's (its
    // ports are read from the environment at load), so http://localhost:<port> is a foreign page there.
    if (targetKind() !== 'inproc') {
      assert.match(await open(await issue(local), local), /^open podcode-ticket\.[0-9a-f]{64}$/, 'from the Origin it was issued to');
    }
    // What the route refuses: another path, no path, and no Origin.
    const invalid = { error: 'Invalid socket ticket request.' };
    for (const body of [{ path: '/ws/other' }, { path: 1 }, {}]) {
      const refused = await t.http('POST', '/api/auth/socket-ticket', body);
      assert.deepEqual([refused.status, refused.json], [400, invalid], JSON.stringify(body));
    }
    const noOrigin = await fetch(`${t.base}/api/auth/socket-ticket`, { method: 'POST', headers: { 'x-podcode-user': t.key, 'content-type': 'application/json' }, body: JSON.stringify({ path: '/ws' }) });
    assert.deepEqual([noOrigin.status, await noOrigin.json()], [400, invalid]);
  } finally {
    await t.stop();
  }
});
