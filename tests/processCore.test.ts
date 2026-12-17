// ACH-555: obsolete TS process handoff cases retired at R14-J; native environment hygiene remains.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { CORE_BINARY } from '../electron/coreSidecar.ts';
import { withoutScriptOverrides } from '../shared/envHygiene.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();
const BINARY = path.join(import.meta.dirname, '..', 'rust', 'target', 'release', CORE_BINARY);

test('podcode-core drops the scripts\' path overrides before it starts anything, as boot.ts does (ACH-N8)', () => {
  // Electron hands the core its own environment (coreSidecar.ts coreEnv): a restart run's overrides would
  // reach every check the core runs. It drops them first thing, and says which.
  const run = spawnSync(BINARY, ['--version'], { env: { ...withoutScriptOverrides(process.env), PODCODE_PREV: '/the/real/previous.app', AGENTSCODE_NEW_BUILD: '/the/real/build' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /^\[env\] not passing PODCODE_PREV, AGENTSCODE_NEW_BUILD on to agents and terminals\.$/m);
})
