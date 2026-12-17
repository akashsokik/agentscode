// ACH-553. The executor and dispatch tests run in ach553_checks.rs and core/eyes_tools_tests.rs.
// The instructions sent to agents must reflect those same privileges.
import assert from 'node:assert/strict';
import test from 'node:test';
import { roleInstructions } from '../shared/roles.ts';

test('only testers and reviewers are offered project scripts, gated by Full access', () => {
  for (const role of ['tester', 'reviewer'] as const) {
    assert.match(roleInstructions(role), /run_check .*read-only git commands.*test, typecheck and lint scripts if you have Full access/);
  }
  assert.match(roleInstructions('super'), /run_check runs read-only git commands/);
  assert.doesNotMatch(roleInstructions('super'), /run_check[^.]*scripts/);
  for (const role of ['dev', 'lead'] as const) assert.doesNotMatch(roleInstructions(role), /\brun_check\b/);
});
