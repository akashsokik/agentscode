import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import type { ServerEvent } from '../shared/types.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

/** Collect events from a socket; `next` resolves with the next one, buffered or future. */
function listen(ws: WebSocket) {
  const queue: ServerEvent[] = [];
  const waiters: ((event: ServerEvent) => void)[] = [];
  ws.on('message', data => {
    const event = JSON.parse(String(data)) as ServerEvent;
    const waiter = waiters.shift();
    if (waiter) waiter(event);
    else queue.push(event);
  });
  return {
    next: () => new Promise<ServerEvent>((resolve, reject) => {
      const queued = queue.shift();
      if (queued) return resolve(queued);
      const timer = setTimeout(() => reject(new Error('No event arrived.')), 3000);
      waiters.push(event => { clearTimeout(timer); resolve(event); });
    }),
  };
}

test('a local socket gets a snapshot, then live events', async t => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-ws-unbuilt-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const core = await startRust({ assets: { dist: empty, public: empty, demos: empty } });
  const ws = new WebSocket(`${core.base.replace(/^http/, 'ws')}/ws`, { headers: { 'x-podcode-user': core.key, Origin: 'http://localhost:5174' } });
  try {
    const events = listen(ws);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const first = await events.next();
    assert.equal(first.type, 'snapshot');
    // The open terminals follow the snapshot; they have their own feed event.
    assert.deepEqual(await events.next(), { type: 'terminals', terminals: [] });
    // Then which build the server serves (none here: no build.json), for stale pages (web/staleBuild.ts).
    assert.deepEqual(await events.next(), { type: 'build', id: null });
    const response = await core.http('POST', '/api/projects', { path: core.dir('live') }, { Origin: 'http://localhost:5174' });
    assert.equal(response.status, 201);
    // Startup model discovery can publish between the greeting and the new project.
    let next = await events.next();
    while (next.type === 'models') next = await events.next();
    assert.equal(next.type, 'project');
  } finally {
    ws.close();
    await core.stop();
  }
});

test('sockets from other origins are refused', async () => {
  const core = await startRust();
  try {
    const ws = new WebSocket(`${core.base.replace(/^http/, 'ws')}/ws`, { headers: { 'x-podcode-user': core.key, Origin: 'https://evil.example' } });
    const outcome = await new Promise<string>(resolve => {
      ws.once('open', () => resolve('open'));
      ws.once('error', () => resolve('refused'));
    });
    assert.equal(outcome, 'refused');
  } finally {
    await core.stop();
  }
});

test('the built app is served for client routes, the API keeps JSON 404s', async () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-ws-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>PodCode</title>');
  const core = await startRust({ assets: { dist, public: dist, demos: dist } });
  try {
    const page = await fetch(`${core.base}/some/client/route`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /PodCode/);
    const missing = await fetch(`${core.base}/api/nope`, { headers: { 'x-podcode-user': core.key } });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'Not found.' });
  } finally {
    await core.stop();
    fs.rmSync(dist, { recursive: true, force: true });
  }
});
