import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { oracle } from '../rust/podcode-core/fixtures/remote-store/oracle.ts';

// ACH-328 (R12a): the TS oracle the Rust remote stores (rust/podcode-core/src/remote_store.rs)
// replay: machineStore.ts and remoteAccess.ts run through scripted steps, with each result and the
// file (text and mode) after it. If either changes on purpose, regenerate it
// (PODCODE_WRITE_GOLDEN=1) and the Rust test shows what to port.

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'remote-store', 'oracle.json');

test('the remote-store oracle matches what the TypeScript stores do', async () => {
  const now = `${JSON.stringify(await oracle(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') fs.writeFileSync(GOLDEN, now);
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'machineStore.ts or remoteAccess.ts changed: regenerate the oracle (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/remote_store.rs');
});
