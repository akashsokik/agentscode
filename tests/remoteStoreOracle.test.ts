// ACH-515: verify frozen recording integrity; cargo replay checks Rust behavior against it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { oracle } from '../rust/podcode-core/fixtures/remote-store/oracle.ts';

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'remote-store', 'oracle.json');

test('frozen remote-store reference retains reviewed bytes', async () => {
  const now = `${JSON.stringify(await oracle(), null, 2)}\n`;
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'verified frozen recording must retain its serialized bytes');
});
