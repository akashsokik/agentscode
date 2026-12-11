// ACH-347: an agent's dreams over HTTP, against any PODCODE_CONTRACT_TARGET and core: the list with its
// stats and the waiting soul proposal, the stats for every agent, deciding the proposal and undoing a
// dream. Frozen TS-produced dream, memory and soul bytes preserve the recorded compatibility case. Running a dream through the server is tests/contract/dreamRuns.test.ts (ACH-361).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { seeds, seedAgent } from './reference/seeds.ts';
import { seedHome } from './homes/homes.ts';
import { start } from './target.ts';

const ADA = '9087807c-252d-42af-8f5a-c7d8bc9acb93';
const LESSON = 'This repo uses pnpm, not npm.';

interface Memory { id: string; text: string }

test('the app reads an agent\'s dreams and stats, decides the soul proposal and undoes a dream over HTTP', async () => {
  const t = await start({ seed: seedHome('2026-12-05') });
  const socket = await t.ws();
  try {
    for (const prefix of ['.dream', 'dream', 'history/', 'memory.md', 'soul']) seedAgent(t.home, ADA, prefix);
    const { id, soulBefore, proposal } = seeds.dream;
    const memoryFile = path.join(t.home, 'agents', ADA, 'memory.md');
    const soulFile = path.join(t.home, 'agents', ADA, 'soul.md');
    assert.ok((await t.api.memory(ADA)).some((e: Memory) => e.text === LESSON), 'the dream added its lesson');

    // The list, newest first, with its stats and the waiting proposal.
    const view = (await t.http('GET', `/api/agents/${ADA}/dreams`)).json as { dreams: { id: string; status: string }[]; stats: Record<string, unknown>; proposal: { text: string; dreamId?: string; current?: string } | null };
    assert.deepEqual(view.dreams.map(d => d.id), [id]);
    assert.equal(view.proposal?.text.trim(), proposal.trim());
    assert.equal(view.proposal?.dreamId, id);
    assert.equal(typeof view.stats, 'object');
    const all = (await t.http('GET', '/api/dream-stats')).json as { agents: Record<string, unknown>; dreamingOn: unknown; dreamingOff: unknown };
    assert.deepEqual(Object.keys(all).sort(), ['agents', 'dreamingOff', 'dreamingOn']);
    assert.deepEqual(all.agents[ADA], view.stats);
    assert.equal((await t.http('GET', '/api/agents/no-such-agent/dreams')).status, 404);

    // The soul proposal: anything but accept or reject is refused; accepting writes soul.md.
    const bad = await t.http('POST', `/api/agents/${ADA}/soul-proposal`, { action: 'maybe' });
    assert.deepEqual([bad.status, bad.json], [400, { error: 'Accept or reject the proposal.' }]);
    const soulBytes = fs.readFileSync(soulFile, 'utf8');
    assert.equal(soulBytes, `${soulBefore.trim()}\n`, 'soul.md as TypeScript wrote it');
    assert.equal(fs.readFileSync(soulFile, 'utf8'), soulBytes, 'a refused decision leaves soul.md');
    const accepted = await t.http('POST', `/api/agents/${ADA}/soul-proposal`, { action: 'accept' });
    assert.deepEqual([accepted.status, accepted.json], [200, { ok: true }]);
    // soul.md as TypeScript's writeSoul leaves it: the text trimmed, then one newline.
    assert.equal(fs.readFileSync(soulFile, 'utf8'), `${proposal.trim()}\n`);
    assert.equal(((await t.http('GET', `/api/agents/${ADA}/dreams`)).json as { proposal: unknown }).proposal, null);

    // Undo takes the dream's memory change back and says so on the socket.
    const heard = socket.next(m => m.type === 'memory' && m.agentId === ADA && !m.entries.some((e: Memory) => e.text === LESSON), 'the memory event after undo');
    const undone = await t.http('POST', `/api/agents/${ADA}/dreams/${id}/undo`);
    assert.equal(undone.status, 200);
    assert.equal((undone.json as { id: string }).id, id);
    await heard;
    // The lesson was Ada's only entry, so memory.md goes, as TypeScript leaves it.
    assert.equal(fs.existsSync(memoryFile), false, 'an empty memory has no memory.md');
    const missing = await t.http('POST', `/api/agents/${ADA}/dreams/nope/undo`);
    assert.deepEqual([missing.status, missing.json], [404, { error: 'No dream with that id.' }]);
  } finally {
    await socket.close();
    await t.stop();
  }
});
