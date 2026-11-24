import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { baselineMissing } from '../web/dreams.ts';

// ACH-95 (ACH-D130): a paired Mac's agent has its memory, dreams and soul here as a local one does.
// The proxy paths and live events are tested end to end in tests/machines.test.ts (ACH-100).

const read = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the sidebar offers Dream now and Agent settings for a machine\'s agent, but not for its SuperAgent', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  const menu = sidebar.slice(sidebar.indexOf('function AgentMenu'), sidebar.indexOf('function ProjectMenu'));
  assert.match(menu, /\{agent\.machine && agent\.role === 'super' \? null : <>\n\s+<DreamNowMenuRow agent=\{agent\} run=\{run\} \/>\n\s+<MenuRow icon=\{Settings\} title="Agent settings"/);
});

test('every memory, dream and soul call uses the agent\'s own id, so a machine\'s agent goes through the proxy', () => {
  const api = read('web/api.ts');
  for (const route of ['/memory`', '/memory/${entryId}`', '/dreams`', '/dream`', '/dreams/${dreamId}/undo`', '/soul-proposal`']) {
    assert.ok(api.includes(`/api/agents/\${id}${route}`), route);
  }
  const remoteRoutes = read('server/remoteRoutes.ts');
  for (const route of ['GET /api/agents/:id/memory', 'PATCH /api/agents/:id/memory/:entryId', 'DELETE /api/agents/:id/memory/:entryId', 'GET /api/agents/:id/dreams', 'POST /api/agents/:id/dream', 'POST /api/agents/:id/dreams/:dreamId/undo', 'POST /api/agents/:id/soul-proposal']) {
    assert.ok(remoteRoutes.includes(`'${route}'`), `${route} is a remote route`);
  }
});

test('dreaming stats: a machine\'s agent is not compared with this Mac\'s agents that have dreaming off', () => {
  assert.match(baselineMissing({ sessions: 9 }, true)!, /counted on each Mac separately/);
  assert.equal(baselineMissing({ sessions: 9 }), undefined, 'a local agent keeps its baseline');
  const dreaming = read('web/dialogs/Dreaming.tsx');
  assert.match(dreaming, /if \(!agent\.machine\) void loadDreamStats\(\);/, 'GET /api/dream-stats is this Mac\'s only: not asked for a machine\'s agent');
  assert.match(dreaming, /off=\{agent\.machine \? undefined : team\?\.dreamingOff\} elsewhere=\{Boolean\(agent\.machine\)\}/);
});
