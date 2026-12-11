// ACH-515: frozen reference; original generator and provenance are pinned in testdata/frozen.json.
import { readFrozen } from '../../testdata/frozen.mjs';

export async function oracle() {
  if (process.env.PODCODE_WRITE_GOLDEN === '1') throw new Error('Frozen reference is read-only; see testdata/README.md');
  return readFrozen('fixtures/remote-store', 'fixtures/remote-store/oracle.json');
}
