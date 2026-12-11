import assert from 'node:assert/strict';
import test from 'node:test';
import { staleTemplates } from '../scripts/push-guard-templates.ts';

// ACH-522 / ACH-513: maintained native templates must retain independently recorded bytes.
test('the maintained push-guard templates match their frozen reference', () => {
  assert.deepEqual(staleTemplates(), [], 'template drift: inspect scripts/push-guard-templates.ts and its reference manifest');
});
