// ACH-347: an agent's memory (home/memory.md) over HTTP, against any PODCODE_CONTRACT_TARGET and core.
// A recorded home (2026-12-05) is seeded with two entries written by TypeScript's own AgentHomes. The
// app then reads, edits and deletes them, and each change reaches the socket as a `memory` event. The
// file stays in TypeScript's own form: what TypeScript parses and renders again is byte for byte
// what is on disk.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AgentHomes, parseMemory, renderMemory } from '../../server/agentHome.ts';
import type { Agent } from '../../shared/types.ts';
import { seedHome } from './homes/homes.ts';
import { start } from './target.ts';

const ADA = '9087807c-252d-42af-8f5a-c7d8bc9acb93';

interface Entry { id: string; text: string; why?: string; createdAt: number; dreamId?: string }

function ada(home: string): Agent {
  const state = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')) as { agents: Agent[] };
  return state.agents.find(a => a.id === ADA) as Agent;
}

test('the app reads, edits and deletes an agent\'s memory over HTTP, and memory.md stays in TypeScript\'s form', async () => {
  const t = await start({
    seed: (home, run) => {
      seedHome('2026-12-05')(home, run);
      const homes = new AgentHomes(path.join(home, 'agents'));
      homes.remember(ada(home), 'The web app builds with npm run build.', 'Found it in the README.');
      homes.remember(ada(home), 'Run the e2e suite before a release.');
    },
  });
  const file = path.join(t.home, 'agents', ADA, 'memory.md');
  const canonical = () => {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(renderMemory('Ada', parseMemory(text)), text, 'memory.md is as TypeScript writes it');
  };
  const socket = await t.ws();
  try {
    const base = `/api/agents/${ADA}/memory`;
    const read = await t.http('GET', base);
    assert.equal(read.status, 200);
    const entries = read.json as Entry[];
    assert.deepEqual(entries.map(e => [e.text, e.why ?? null]), [['The web app builds with npm run build.', 'Found it in the README.'], ['Run the e2e suite before a release.', null]]);
    for (const e of entries) assert.ok(/^[0-9a-f]{8}$/.test(e.id) && e.createdAt % 1000 === 0);
    canonical();

    // An edit keeps the reason when none is given, and the socket hears the new list.
    const heard = socket.next(m => m.type === 'memory' && m.agentId === ADA, 'the memory event');
    const edited = await t.http('PATCH', `${base}/${entries[0].id}`, { text: 'The web app builds with npm run build:web.' });
    assert.equal(edited.status, 200);
    assert.deepEqual(edited.json, { ...entries[0], text: 'The web app builds with npm run build:web.' });
    assert.deepEqual((await heard).entries, [edited.json, entries[1]]);
    canonical();

    // An empty reason clears it; the text another entry has, a secret, or an empty text is refused.
    const cleared = await t.http('PATCH', `${base}/${entries[0].id}`, { text: 'The web app builds with npm run build:web.', why: '' });
    assert.equal((cleared.json as Entry).why, undefined);
    assert.equal((await t.http('PATCH', `${base}/${entries[0].id}`, { text: 'Run the e2e suite before a release.' })).status, 409);
    assert.equal((await t.http('PATCH', `${base}/${entries[0].id}`, { text: 'api_key=AbCdEf123456789' })).status, 400);
    assert.equal((await t.http('PATCH', `${base}/${entries[0].id}`, { text: '   ' })).status, 400);
    const gone = await t.http('PATCH', `${base}/nope1234`, { text: 'x' });
    assert.deepEqual([gone.status, gone.json], [404, { error: 'That memory entry is gone.' }]);

    // Deleting answers 204 and leaves the other entry; a second delete finds nothing.
    const deleted = socket.next(m => m.type === 'memory' && m.agentId === ADA && m.entries.length === 1, 'the memory event after a delete');
    const del = await t.http('DELETE', `${base}/${entries[1].id}`);
    assert.equal(del.status, 204);
    assert.deepEqual((await deleted).entries.map((e: Entry) => e.id), [entries[0].id]);
    const again = await t.http('DELETE', `${base}/${entries[1].id}`);
    assert.deepEqual([again.status, again.json], [404, { error: 'No memory entry with that id.' }]);
    assert.deepEqual(((await t.http('GET', base)).json as Entry[]).map(e => e.id), [entries[0].id]);
    canonical();

    // An agent that is not there.
    const none = await t.http('GET', '/api/agents/no-such-agent/memory');
    assert.deepEqual([none.status, none.json], [404, { error: 'No agent with that id.' }]);
  } finally {
    await socket.close();
    await t.stop();
  }
});
