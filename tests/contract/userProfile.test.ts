// Ported from tests/userProfile.test.ts (ACH-256): the profile over HTTP, against any
// PODCODE_CONTRACT_TARGET. Not kept: the check that an edit reaches an agent's next prompt, which
// reads a fake runner's prompt (an engine-level check for a later slice).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { renderProfile } from './reference/formats.ts';
import { start } from './target.ts';

test('the app reads, adds, edits and deletes the profile and decides proposals over HTTP', async () => {
  const t = await start();
  try {
    const base = '/api/profile';
    // ACH-347: user.md stays in TypeScript's own form, whoever wrote it: parsed and rendered again by
    // TypeScript, it is byte for byte what is on disk.
    const canonical = async () => {
      const text = fs.readFileSync(path.join(t.home, 'user.md'), 'utf8');
      assert.equal(renderProfile((await t.api.profile()).entries), text, 'user.md is as TypeScript writes it');
    };
    assert.deepEqual((await t.http('GET', base)).json, { entries: [], proposals: [], file: path.join(t.home, 'user.md') });
    const added = (await t.http('POST', base, { text: 'Keep replies short.', why: 'Reads on a phone.' })).json;
    const [entry] = added.entries;
    assert.equal(entry.text, 'Keep replies short.');
    assert.equal(entry.from, undefined, 'the user wrote it');
    await canonical();
    assert.equal((await t.http('POST', base, { text: 'Keep replies short.' })).status, 409);
    assert.equal((await t.http('POST', base, { text: 'api_key=AbCdEf123456789' })).status, 400);
    const edited = (await t.http('PATCH', `${base}/${entry.id}`, { text: 'Keep replies very short.' })).json;
    assert.equal(edited.entries[0].text, 'Keep replies very short.');
    assert.equal(edited.entries[0].why, 'Reads on a phone.', 'leaving why out keeps it');
    await canonical();
    assert.equal((await t.http('PATCH', `${base}/nope1234`, { text: 'x' })).status, 404);
    assert.equal((await t.http('POST', `${base}/proposals/nope1234`, { action: 'accept' })).status, 404);
    assert.deepEqual((await t.http('DELETE', `${base}/${entry.id}`)).json.entries, []);
    if (fs.existsSync(path.join(t.home, 'user.md'))) await canonical();
    assert.equal((await t.http('DELETE', `${base}/${entry.id}`)).status, 404);
  } finally {
    await t.stop();
  }
});
