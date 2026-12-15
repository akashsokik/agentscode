// ACH-279 / ACH-284. The fake-table and real-process scenarios run in
// rust/engine-host/src/tracker_tests.rs. Keep the cross-crate wiring checks here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file: string) => readFileSync(new URL(`../rust/${file}`, import.meta.url), 'utf8');

test('only Claude reuses the CLI and only live provider events reach the native tracker', () => {
  assert.match(read('engine-host/src/claude.rs'), /self\.hook\("processStarted", json!\(\{ "pid": pid, "longLived": true \}\)\)/);
  for (const file of ['codex.rs', 'orcacode.rs', 'agy.rs']) {
    assert.match(read(`engine-host/src/${file}`), /out\.hook\("processStarted", &runner, json!\(\{ "pid": child\.id\(\)\.unwrap_or\(0\), "longLived": false \}\)\)/, file);
  }
  const turns = read('podcode-core/src/core/turns.rs');
  assert.match(turns, /if passes\(&self\.rt, Pass::ProcessStarted\) \{ self\.glue_call\(store, \|g, h, _\| g\.process_started\(h, agent, &pid, &long_lived\)\); \}/);
  assert.match(read('podcode-core/src/turns/glue.rs'), /host\.tracker_process_started\(id, pid, long_lived\)/);
  assert.match(turns, /processes\.started\(host, pid, long_lived == true\)/);
  assert.match(read('podcode-core/src/core/turn_processes.rs'), /tracker\.process_started_by\(pid, keep, Some\(host\)\)/);
});
