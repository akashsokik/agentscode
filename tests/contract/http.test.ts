// Ported from tests/http.test.ts (ACH-256): the local-only guard, the comms token, the file API and
// image uploads, against any PODCODE_CONTRACT_TARGET. The originals stay where they are.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { start, type Target } from './target.ts';

/** fetch() ignores a custom Host header, so DNS-rebinding checks need a raw request. */
function statusWithHost(t: Target, host: string): Promise<number> {
  const { port } = new URL(t.base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/state', headers: { Host: host, 'x-podcode-user': t.key } }, res => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

/** A project with one file in it, and a secret beside it. */
async function withProject(t: Target) {
  const root = t.dir('site');
  fs.writeFileSync(path.join(root, 'index.ts'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(root, '..', 'secret.txt'), 'top secret');
  const project = await t.api.addProject({ path: root });
  return { project, root };
}

test('the API refuses foreign hosts and cross-origin writes', async () => {
  const t = await start();
  try {
    const { port } = new URL(t.base);
    assert.equal(await statusWithHost(t, 'evil.example'), 403);
    assert.equal(await statusWithHost(t, `localhost:${port}`), 200);
    const crossOrigin = await t.http('PATCH', '/api/settings', { messageLimit: 0 }, { Origin: 'https://evil.example' });
    assert.equal(crossOrigin.status, 403);
    assert.equal((await t.http('GET', '/api/state')).status, 200);
  } finally {
    await t.stop();
  }
});

test('the comms endpoint rejects calls without a valid token', async () => {
  const t = await start();
  try {
    const response = await t.api.comms('nope', 'list_agents');
    assert.equal(response.status, 401);
  } finally {
    await t.stop();
  }
});

test('the file API reads inside the project and nowhere else', async () => {
  const t = await start();
  try {
    const { project } = await withProject(t);
    const ok = await t.http('GET', `/api/files/read?project=${project.id}&path=index.ts`);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.text, 'export const x = 1;\n');
    const escape = await t.http('GET', `/api/files/read?project=${project.id}&path=${encodeURIComponent('../secret.txt')}`);
    assert.equal(escape.status, 403);
    const tree = await t.http('GET', `/api/files/tree?project=${project.id}`);
    assert.deepEqual(tree.json.entries.map((e: { name: string }) => e.name), ['index.ts']);
  } finally {
    await t.stop();
  }
});

test('images upload as raw bytes and come back typed by their content, to their own agent only', async () => {
  const t = await start();
  try {
    const { project } = await withProject(t);
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: project.id });
    const bo = await t.api.createAgent({ name: 'Bo', engine: 'claude', projectId: project.id });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const upload = (agentId: string, body: Buffer) => t.http('POST', `/api/agents/${agentId}/attachments`, body, { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'shot.png' });
    const created = await upload(ada.id, png);
    assert.equal(created.status, 201);
    const image = created.json as { id: string; name: string };
    assert.equal(image.name, 'shot.png');

    const served = await fetch(`${t.base}/api/agents/${ada.id}/attachments/${image.id}`, { headers: { 'x-podcode-user': t.key } });
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.match(served.headers.get('cache-control') ?? '', /immutable/);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), png);
    const missing = await t.http('GET', `/api/agents/${bo.id}/attachments/${image.id}`);
    assert.equal(missing.status, 404);
    // A miss must not be cached for a year or labelled as an image: that is what left screenshots broken for good.
    assert.doesNotMatch(missing.headers.get('cache-control') ?? '', /immutable/);
    assert.doesNotMatch(missing.headers.get('content-type') ?? '', /^image\//);

    assert.equal((await upload(ada.id, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).status, 415);
    const huge = await upload(ada.id, Buffer.concat([png, Buffer.alloc(5_000_000)]));
    assert.equal(huge.status, 413);
    assert.match(huge.json.error, /too large/);

    const sent = await t.http('POST', `/api/agents/${ada.id}/messages`, { text: '', images: [{ id: image.id, name: image.name }] });
    assert.equal(sent.status, 202);
  } finally {
    await t.stop();
  }
});

test('channel images upload as raw bytes, post with the message, and are served from that channel only', async () => {
  const t = await start();
  try {
    const { project } = await withProject(t);
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: project.id });
    const channel = await t.api.createChannel({ name: 'design', memberIds: [ada.id] });
    const other = await t.api.createChannel({ name: 'other', memberIds: [] });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 5, 6]);
    const created = await t.http('POST', `/api/channels/${channel.id}/attachments`, png, { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'mock.png' });
    assert.equal(created.status, 201);
    const image = created.json as { id: string; name: string };

    const served = await fetch(`${t.base}/api/channels/${channel.id}/attachments/${image.id}`, { headers: { 'x-podcode-user': t.key } });
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), png);
    assert.equal((await t.http('GET', `/api/channels/${other.id}/attachments/${image.id}`)).status, 404);
    assert.equal((await t.http('GET', `/api/channels/nope/attachments/${image.id}`)).status, 404);

    const posted = await t.http('POST', `/api/channels/${channel.id}/posts`, { text: '', mentions: [ada.id], images: [{ id: image.id, name: image.name }] });
    assert.equal(posted.status, 201);
    assert.deepEqual(posted.json.images?.map((i: { id: string }) => i.id), [image.id]);
  } finally {
    await t.stop();
  }
});
