// Ported from tests/prRepoPattern.test.ts (ACH-256), its first half: a pull request's detail for a
// dotted repo is 400 before gh is asked, against any PODCODE_CONTRACT_TARGET. The well-formed half
// needs a gh that answers; here gh is a stand-in that refuses (target.ts), so no test reaches GitHub.
import assert from 'node:assert/strict';
import test from 'node:test';
import { start } from './target.ts';

const DOTTED = ['../x', 'x/..', './x', 'x/.', '../..', '..', '.'];

test('GET /api/github/prs/detail: a dotted repo is 400 before gh is asked', async () => {
  const t = await start();
  try {
    await t.api.addProject({ path: t.dir('web') });
    for (const repo of DOTTED) {
      const res = await t.http('GET', `/api/github/prs/detail?repo=${encodeURIComponent(repo)}&number=7`);
      assert.equal(res.status, 400, repo);
      assert.match(res.json.error, /Give a repo \(owner\/name\)/);
    }
  } finally {
    await t.stop();
  }
});
