// ACH-279 / ACH-D185. The Rust summary, paired reads and tracker tests live in
// core/engine_usage_tests.rs. tests/contract/comms.test.ts exercises real turn tokens.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ALL_ENGINES } from '../shared/types.ts';

test('the native engine_usage tool is read-only, available to every agent, and accepts only known engines', () => {
  const { tools } = JSON.parse(fs.readFileSync(new URL('../rust/podcode-mcp/tools.json', import.meta.url), 'utf8'));
  const tool = (name: string) => tools.find((row: { name: string }) => row.name === name);
  const usage = tool('engine_usage');
  assert.deepEqual(usage.variants, { ordinary: true, eyes: true, executive: true, executiveEyes: true });
  assert.equal(usage.annotations.readOnlyHint, true);
  assert.deepEqual(usage.inputSchema.properties.engine, { type: 'string', enum: ALL_ENGINES });
  assert.ok(!usage.inputSchema.required?.includes('engine'));
  assert.match(tool('list_agents').description, /usage: their engine's highest usage-window percent, atLimit and when it resets/);
});
