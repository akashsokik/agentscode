// Ported from tests/websocket.test.ts (ACH-256): the app's socket against any PODCODE_CONTRACT_TARGET.
// Not ported: "the built app is served for client routes": a child server serves this checkout's own
// dist/, which the test cannot set up (see README.md).
import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import { start } from './target.ts';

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
    const response = await t.http('POST', '/api/projects', { path: t.dir('live') });
    assert.equal(response.status, 201);
    // Live events after those three: the new project's among them. Not necessarily first: a child
    // server's model discovery can broadcast `models` at any moment after it starts.
    const next = await events.next(m => events.messages.indexOf(m) > 2 && m.type === 'project', 'the project, live');
    assert.equal(next.project.id, response.json.id);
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
