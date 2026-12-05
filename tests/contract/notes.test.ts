// Ported from tests/notesTab.test.ts (ACH-256): the notes routes read the project notes in the data
// folder and never change them, against any PODCODE_CONTRACT_TARGET. The notes are seeded as files
// before the server starts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start } from './target.ts';

const DECISIONS = `# Decisions (ACH)

## ACH-D11  Every merge to main ships a release
- decided by: SuperAgent
- date: 2026-11-09
- why: Fast feedback.
- status: replaced by ACH-D12
- links:

Every merge to main ships.

## ACH-D12  Release from a tag; publish only with a separate yes
- decided by: You
- date: 2026-11-10
- why: Mac builds stalled in notarization for 3 hours.
- status: active
- links: b94cdda, ACH-N1, https://example.com/release

Tag first, publish with a separate yes.

## ACH-D7  No shadows anywhere
- decided by: You
- date: 2026-11-09
- why: The composer's soft shadow.
- status: active
- links:

Surfaces stay flat.
`;

const NOTES = `# Notes (ACH)

## ACH-N1  Mac notarization can hang past 3 hours
- author: Ada
- date: 2026-11-10
- added by: Ada
- links:

notarytool submit --wait has no timeout.
Poll with info instead.
`;

function writeRefs(root: string): void {
  fs.mkdirSync(path.join(root, 'ACH'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ACH', 'decisions.md'), DECISIONS);
  fs.writeFileSync(path.join(root, 'ACH', 'notes.md'), NOTES);
  fs.mkdirSync(path.join(root, 'XYZ'), { recursive: true });
  fs.writeFileSync(path.join(root, 'XYZ', 'decisions.md'), '# Decisions (XYZ)\n\n## XYZ-D2  Use the notarize script too\n- decided by: Fen\n- date: 2026-11-08\n- why:\n- status: active\n- links:\n\nSame as ACH.\n');
}

test('the HTTP routes read the notes and never change them', async () => {
  const t = await start({ seed: home => writeRefs(path.join(home, 'projects')) });
  try {
    const decisions = path.join(t.home, 'projects', 'ACH', 'decisions.md');
    const before = fs.readFileSync(decisions, 'utf8');
    const index = (await t.http('GET', '/api/refs')).json;
    assert.ok(index.entries.some((e: { id: string }) => e.id === 'ACH-D7'));
    assert.equal((await t.http('GET', '/api/refs/ACH-N1')).json.title, 'Mac notarization can hang past 3 hours');
    assert.equal((await t.http('GET', '/api/refs/ACH-N9')).status, 404);
    const search = (await t.http('GET', '/api/refs/search?q=shadows&code=ACH')).json;
    assert.deepEqual(search.hits.map((hit: { entry: { id: string } }) => hit.entry.id), ['ACH-D7']);
    for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
      const res = await t.http(method, '/api/refs/ACH-D7', method === 'DELETE' ? undefined : {});
      assert.equal(res.status, 404, `${method} has no route`);
    }
    assert.equal(fs.readFileSync(decisions, 'utf8'), before);
  } finally {
    await t.stop();
  }
});
