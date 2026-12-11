import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { baselineMissing } from '../web/dreams.ts';

// ACH-95 (ACH-D130): a paired Mac's agent has its memory, dreams and soul here as a local one does.
// The proxy paths and live events are tested end to end in tests/contract/machines.test.ts (ACH-100).

const read = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the sidebar offers Dream now and Agent settings for every agent, a machine\'s too; Dream now hides itself for its SuperAgent', () => {
  const sidebar = read('web/sidebar/Sidebar.tsx');
  const menu = sidebar.slice(sidebar.indexOf('function AgentMenu'), sidebar.indexOf('function ProjectMenu'));
  assert.match(menu, /\n\s+<DreamNowMenuRow agent=\{agent\} run=\{run\} \/>\n\s+<MenuRow icon=\{Settings\} title="Agent settings"/);
  assert.doesNotMatch(menu, /agent\.machine && agent\.role === 'super'|agent\.machine \? null : <>\n\s+<DreamNowMenuRow/, 'no remote-only branch around them');
  assert.match(read('web/ui/DreamNowMenuRow.tsx'), /if \(!memoryHere\(agent\)\) return null;/);
});
test('every memory, dream and soul call uses the agent\'s own id, so a machine\'s agent goes through the proxy', () => {
  const api = read('web/api.ts');
  for (const route of ['/memory`', '/memory/${entryId}`', '/dreams`', '/dream`', '/dreams/${dreamId}/undo`', '/soul-proposal`']) {
    assert.ok(api.includes(`/api/agents/\${id}${route}`), route);
  }
  const remoteRoutes = read('rust/podcode-core/src/remote_routes.rs');
  for (const route of ['GET /api/agents/:id/memory', 'PATCH /api/agents/:id/memory/:entryId', 'DELETE /api/agents/:id/memory/:entryId', 'GET /api/agents/:id/dreams', 'POST /api/agents/:id/dream', 'POST /api/agents/:id/dreams/:dreamId/undo', 'POST /api/agents/:id/soul-proposal']) {
    assert.ok(remoteRoutes.includes(JSON.stringify(route)), `${route} is a remote route`);
  }
});

test('dreaming stats: a machine\'s agent is not compared with this Mac\'s agents that have dreaming off', () => {
  assert.match(baselineMissing({ sessions: 9 }, true)!, /counted on each machine separately/);
  assert.equal(baselineMissing({ sessions: 9 }), undefined, 'a local agent keeps its baseline');
  const dreaming = read('web/dialogs/Dreaming.tsx');
  assert.match(dreaming, /if \(!agent\.machine\) void loadDreamStats\(\);/, 'GET /api/dream-stats is this Mac\'s only: not asked for a machine\'s agent');
  assert.match(dreaming, /off=\{agent\.machine \? undefined : team\?\.dreamingOff\} elsewhere=\{Boolean\(agent\.machine\)\}/);
});
