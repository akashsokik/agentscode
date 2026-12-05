// Recorded homes (ACH-260; tests.md c.2): a server started on a user's existing data folder must read
// it as the TS server does. Each era's home (homes/, synthetic) is booted and its state, every
// agent's entries and every channel's posts are compared with golden/homes/<era>.json. The checks
// beside the golden say what each era's migration must do, so a home read as if it were current fails.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { traced } from './golden.ts';
import { ERAS, HOMES_DIR, seedHome, type Era } from './homes/homes.ts';

interface Agent { id: string; name: string; status: string; projectIds: string[] | null; avatar: { shape: string }; engine: string }
interface Entry { kind: string; text: string }
interface Post { id: string; kind: string; threadId?: string; text: string }

/** The turns each agent's transcript already holds in the home: a boot must start none. */
function seededTurns(era: Era, agentId: string): number {
  const file = path.join(HOMES_DIR, era, 'transcripts', `${agentId}.jsonl`);
  return fs.readFileSync(file, 'utf8').split('\n').filter(line => line && (JSON.parse(line) as Entry).kind === 'turn').length;
}

for (const era of ERAS) {
  test(`home ${era}: state, entries and posts read as the TS server reads them`, () => traced(`homes/${era}`, async (trace, t) => {
    await t.idle();
    const state = (await trace.http('GET', '/api/state')).json as { agents: Agent[]; projects: { id: string; exists: boolean }[]; channels: { id: string }[]; settings: { superWake: boolean }; super: { issues: { key: string; status: string }[] } };
    assert.equal(state.agents.length, 4);
    assert.equal(state.projects.length, 2);
    assert.ok(state.projects.every(p => p.exists), 'every project folder is there');
    assert.equal(state.channels.length, 1);
    const agents = [...state.agents].sort((a, b) => a.name.localeCompare(b.name));
    const [ada, bo, cy, dee] = agents;
    assert.deepEqual(agents.map(a => `${a.name}:${a.engine}`), ['Ada:claude', 'Bo:codex', 'Cy:orcacode', 'Dee:antigravity']);
    // One projectId (2026-11-09) or projectIds: the same choice either way; Bo is on every project.
    assert.deepEqual(ada.projectIds?.length, 1);
    assert.equal(bo.projectIds, null);
    // Looks stored under the first set's names (2026-11-09) are read under the new ones.
    assert.deepEqual(agents.map(a => a.avatar.shape), ['disc', 'tile', 'dome', 'bean']);
    // The backlog, from "goals", super.json's "issues" or issues.json, with keys either way. A home from
    // before project codes (2026-11-09) has its issues keyed before the start gives its projects codes,
    // so all three are ALL- keys, in the order they were made: today's behaviour, pinned as it is.
    const keys = era === '2026-11-09' ? ['ALL-1:todo', 'ALL-2:todo', 'ALL-3:done'] : ['ALL-1:done', 'API-1:todo', 'WEB-1:todo'];
    assert.deepEqual(state.super.issues.map(i => `${i.key}:${i.status}`).sort(), keys);
    // Before ACH-153 (2026-12-01 and older with a 0), an hourly cap of 0 meant no wake-ups.
    assert.equal(state.settings.superWake, era !== '2026-12-01');

    for (const agent of agents) {
      const entries = (await trace.http('GET', `/api/agents/${agent.id}/entries`)).json as Entry[];
      assert.ok(entries.length > 0, `${agent.name} has history`);
      assert.equal(entries.filter(e => e.kind === 'turn').length, seededTurns(era, agent.id), `no turn started for ${agent.name}`);
      assert.notEqual(agent.status, 'working', `${agent.name} is not left working`);
    }
    // Cy was mid-turn when the home was saved: the start cuts that turn and says so.
    const cyEntries = (await t.http('GET', `/api/agents/${cy.id}/entries`)).json as Entry[];
    assert.match(cyEntries.at(-1)!.text, /this turn was cut/);
    assert.ok(dee);

    for (const channel of state.channels) {
      const posts = (await trace.http('GET', `/api/channels/${channel.id}/posts`)).json as Post[];
      assert.deepEqual(posts.map(p => p.kind), ['event', 'post', 'post', 'post']);
      // A reply that named only its parent (2026-11-09) is in its thread.
      const reply = posts.find(p => p.text.startsWith('Noted.'));
      assert.equal(reply?.threadId, posts.find(p => p.text.startsWith('Release v2'))?.id);
    }
  }, { seed: seedHome(era), keep: ['avatar'] }));
}
