// ACH-377: the issue links routes (server/issueLinks.ts; Rust core/issue_links.rs) answer the same
// against any PODCODE_CONTRACT_TARGET, core=rust included: an issue's decisions, the issues citing a
// decision, and their refusals in TypeScript's words. The citation evidence itself is pinned by the
// oracle replay (rust/podcode-core/testdata/issue-links).
import assert from 'node:assert/strict';
import test from 'node:test';
import { start } from './target.ts';

test('issue links: an issue\'s decisions, a decision\'s issues, and the refusals', async () => {
  const t = await start();
  try {
    await t.api.settings({ superPaused: true });
    const project = await t.api.addProject({ path: t.dir('links'), name: 'Links' });
    const view = await t.api.addIssue({ projectId: project.id, text: 'Link the decisions' });
    const issue = view.issues.find((i: { title: string }) => i.title === 'Link the decisions');

    for (const id of [issue.id, issue.key]) {
      const res = await t.http('GET', `/api/issues/${encodeURIComponent(id)}/decisions`);
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(res.json, { issueId: issue.id, key: issue.key, decisions: [] });
    }
    const missing = await t.http('GET', '/api/issues/nope/decisions');
    assert.deepEqual([missing.status, missing.json], [404, { error: 'No issue with that id or key.' }]);

    for (const bad of ['not-an-id', 'ACH-N1']) {
      const res = await t.http('GET', `/api/refs/${bad}/issues`);
      assert.deepEqual([res.status, res.json], [400, { error: 'Give a decision id such as ACH-D7.' }], `/api/refs/${bad}`);
    }
    const unknown = await t.http('GET', '/api/refs/ach-d999/issues');
    assert.deepEqual([unknown.status, unknown.json], [404, { error: 'There is no decision ACH-D999.' }]);
    // Its old /api/notes alias went at R14 (ACH-579): an unknown route now.
    const alias = await t.http('GET', '/api/notes/ACH-D7/issues');
    assert.deepEqual([alias.status, alias.json], [404, { error: 'Not found.' }]);
  } finally {
    await t.stop();
  }
});
