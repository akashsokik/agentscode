import assert from 'node:assert/strict';
import test from 'node:test';
import { isRemoteId, remoteId, splitRemoteId } from '../shared/machines.ts';

// ACH-88: where paired machines' tokens are kept, and how a machine's ids look here.

// ACH-554: token persistence and remote-view vectors now run in rust/podcode-core/tests/r14_g_o.rs.

test('shared machine-id helpers accept only namespaced machine IDs', () => {
  assert.equal(remoteId('mach_0a1b2c3d', 'abc'), 'mach_0a1b2c3d--abc');
  assert.deepEqual(splitRemoteId('mach_0a1b2c3d--abc-def'), { machineId: 'mach_0a1b2c3d', id: 'abc-def' });
  assert.equal(splitRemoteId('abc'), null);
  assert.equal(splitRemoteId('mach_XYZ--abc'), null);
  assert.equal(isRemoteId(42), false);
});
