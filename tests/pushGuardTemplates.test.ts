import assert from 'node:assert/strict';
import test from 'node:test';
import { staleTemplates } from '../scripts/push-guard-templates.ts';

// ACH-268 (R9): podcode-core writes the push guard's files from a copy of server/pushGuard.ts's
// templates (rust/podcode-core/src/pushguard/). A change to the guard here that is not copied there
// would make the two sides write different hooks; this fails first.
test('podcode-core\'s copy of the push guard\'s templates is what server/pushGuard.ts renders', () => {
  assert.deepEqual(staleTemplates(), [], 'regenerate it: node scripts/push-guard-templates.ts --write');
});
