// Ported from tests/transcriptResume.test.ts (ACH-256): GET /api/agents/:id/entries?from=, against
// any PODCODE_CONTRACT_TARGET. The agent is made over HTTP; its history is appended to its
// transcript file in the data folder, as the server writes it (server/store.ts appendEntry).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start } from './target.ts';

test('GET /api/agents/:id/entries?from= sends the anchor and all after it, or everything when the anchor is gone', async () => {
  const t = await start();
  try {
    const agent = await t.api.createAgent({ name: 'Lux', engine: 'claude', projectId: null });
    await t.idle();
    const file = path.join(t.home, 'transcripts', `${agent.id}.jsonl`);
    const line = (id: string, text = id) => `${JSON.stringify({ id, agentId: agent.id, kind: 'agent', text, ts: 1 })}\n`;
    for (let i = 0; i < 30; i++) fs.appendFileSync(file, line(`e${i}`));
    fs.appendFileSync(file, `${JSON.stringify({ id: 'e5', agentId: agent.id, text: 'updated' })}\n`);
    const get = async (q: string) => (await t.http('GET', `/api/agents/${agent.id}/entries${q}`)).json;
    const all = await get('') as { id: string; text: string }[];
    const ids = all.map(e => e.id);
    assert.deepEqual(ids.slice(-30), Array.from({ length: 30 }, (_, i) => `e${i}`), 'without ?from, the list as before');
    const from = await get('?from=e3') as { entries: { id: string; text: string }[]; complete: boolean };
    assert.equal(from.complete, true);
    assert.deepEqual(from.entries.map(e => e.id), ids.slice(ids.indexOf('e3')));
    assert.equal(from.entries[2].text, 'updated');
    assert.deepEqual(await get('?from=nope'), { entries: all, complete: false });
  } finally {
    await t.stop();
  }
});
