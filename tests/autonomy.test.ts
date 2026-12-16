// Runtime acceptance, rejection, retry and first-turn behavior run in
// core/turns_tests.rs and engine-host/tests/claude_turns.rs. The UI and
// native agent creation must agree on every role's default access.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ROLES } from '../shared/roles.ts';

test('the native backend defaults each role to the access level shown by the picker', () => {
  const rules = readFileSync(new URL('../rust/podcode-core/src/agent_rules.rs', import.meta.url), 'utf8');
  const presets = [...rules.matchAll(/RolePreset \{ id: "([^"]+)".*?autonomy: "([^"]+)" \}/g)];
  assert.deepEqual(presets.map(([, id, access]) => [id, access]), ROLES.map(r => [r.id, r.autonomy]));
});
