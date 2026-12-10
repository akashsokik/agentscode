// ACH-347: an agent's walkthroughs, the composer's images (an agent's and a channel's) and what an agent
// produced, over HTTP against any PODCODE_CONTRACT_TARGET and core. The walkthrough is TypeScript's own:
// createWalkthrough writes it into Ada's home on the recorded home (2026-12-05), with a note and an image
// step, as the create_walkthrough tool does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createWalkthrough } from '../../server/walkthroughs.ts';
import { seedHome } from './homes/homes.ts';
import { start } from './target.ts';

const ADA = '9087807c-252d-42af-8f5a-c7d8bc9acb93';
const CHANNEL = 'c08f6442-c040-4807-9e25-27793817d5ac';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

interface Summary { id: string; title: string; stepCount: number }

test('the app reads and deletes walkthroughs, stores and serves composer images, and reads what an agent produced', async () => {
  const t = await start({ seed: seedHome('2026-12-05') });
  try {
    // A walkthrough Ada made, written by TypeScript itself.
    const shot = path.join(t.dir('shots'), 'screen.png');
    fs.writeFileSync(shot, PNG);
    const dir = path.join(t.home, 'agents', ADA, 'walkthroughs');
    const made = await createWalkthrough({
      agentId: ADA, agentName: 'Ada', dir, cwd: t.dir('shots'),
      rootOf: () => null, fallback: { projectId: null, root: null, branch: null },
    }, { title: 'The new header', summary: 'What changed in the header.', steps: [
      { kind: 'note', title: 'Why', body: 'The old header wrapped on phones.' },
      { kind: 'image', title: 'After', body: 'One line now.', path: shot },
    ] } as Parameters<typeof createWalkthrough>[1]);

    const list = await t.http('GET', `/api/agents/${ADA}/walkthroughs`);
    assert.equal(list.status, 200);
    assert.deepEqual((list.json as Summary[]).map(w => [w.id, w.title, w.stepCount]), [[made.id, 'The new header', 2]]);
    const one = await t.http('GET', `/api/agents/${ADA}/walkthroughs/${made.id}`);
    assert.deepEqual(one.json, JSON.parse(fs.readFileSync(path.join(dir, made.id, 'walkthrough.json'), 'utf8')));
    const markdown = await t.http('GET', `/api/agents/${ADA}/walkthroughs/${made.id}/markdown`);
    assert.equal(markdown.status, 200);
    assert.match(markdown.headers.get('content-type') ?? '', /^text\/markdown/);
    assert.match(markdown.text, /The new header/);
    const image = made.steps.find(s => s.kind === 'image') as { image: { file: string } };
    const served = await t.http('GET', `/api/agents/${ADA}/walkthroughs/${made.id}/images/${image.image.file}`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/png');
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await t.http('GET', `/api/agents/${ADA}/walkthroughs/${made.id}/images/99.png`)).status, 404);
    assert.equal((await t.http('GET', `/api/agents/${ADA}/walkthroughs/nope`)).status, 404);
    assert.equal((await t.http('DELETE', `/api/agents/${ADA}/walkthroughs/${made.id}`)).status, 204);
    assert.equal(fs.existsSync(path.join(dir, made.id)), false);
    assert.deepEqual((await t.http('GET', `/api/agents/${ADA}/walkthroughs`)).json, []);
    assert.equal((await t.http('DELETE', `/api/agents/${ADA}/walkthroughs/${made.id}`)).status, 404);

    // An image pasted in Ada's composer, and one in a channel's: stored, then served as they came.
    for (const [owner, base] of [[ADA, `/api/agents/${ADA}`], [CHANNEL, `/api/channels/${CHANNEL}`]] as const) {
      const saved = await t.http('POST', `${base}/attachments`, PNG, { 'content-type': 'application/octet-stream', 'x-file-name': 'paste.png' });
      assert.equal(saved.status, 201, `${owner}: ${saved.text}`);
      const attachment = saved.json as { id: string; name: string; mediaType: string; size: number };
      assert.deepEqual([attachment.name, attachment.mediaType, attachment.size], ['paste.png', 'image/png', PNG.length]);
      const back = await t.http('GET', `${base}/attachments/${attachment.id}`);
      assert.equal(back.status, 200);
      assert.equal(back.headers.get('content-type'), 'image/png');
      assert.equal(back.headers.get('cache-control'), 'private, max-age=31536000, immutable');
      assert.equal((await t.http('POST', `${base}/attachments`, Buffer.from('not an image'), { 'content-type': 'application/octet-stream' })).status, 415);
      assert.equal((await t.http('GET', `${base}/attachments/nope.png`)).status, 404);
    }
    assert.equal((await t.http('GET', '/api/channels/no-such-channel/attachments/x.png')).status, 404);

    // What Ada produced: a reading kept until ?fresh=1 asks again.
    const produced = await t.http('GET', `/api/agents/${ADA}/produced`);
    assert.equal(produced.status, 200);
    assert.equal(typeof (produced.json as { at: unknown }).at, 'number');
    const fresh = await t.http('GET', `/api/agents/${ADA}/produced?fresh=1`);
    assert.equal(fresh.status, 200);
    assert.deepEqual(Object.keys(fresh.json as object).sort(), Object.keys(produced.json as object).sort());
    assert.equal((await t.http('GET', '/api/agents/no-such-agent/produced')).status, 404);
  } finally {
    await t.stop();
  }
});
