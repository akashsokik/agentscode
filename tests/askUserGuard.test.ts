import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { nativeCases } from './fixtures/r14-reference/native560.ts';

nativeCases('askUserGuard');

test('no tool message or hint sends an agent to ask the user outside ALL-D15', () => {
  const root = path.resolve(import.meta.dirname, '../rust/podcode-core/src');
  for (const file of ['core/turns_engine.rs', 'turns/claude_policy.rs', 'core/issue_tools.rs', 'core/comms_tools.rs', 'core/super_commands.rs']) {
    const hits = fs.readFileSync(path.join(root, file), 'utf8').split('\n')
      .filter(line => /\bask (the user|them)\b/i.test(line))
      .filter(line => !/^\s*(\/\/|\*|\/\*\*)/.test(line)) // comments
      .filter(line => !/for_action/.test(line)) // an ask-first step, asked the one allowed way
      .filter(line => !/^\s*description: 'Ask the user, with 1 to 4 short options/.test(line)); // ask_user's own description
    assert.deepEqual(hits, [], file);
  }
});
