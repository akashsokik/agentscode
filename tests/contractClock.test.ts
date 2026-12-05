import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { Agent } from '../shared/types.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { tempDir } from './helpers.ts';

// The clock contract mode moves (POST /__contract/clock, ACH-256) reaches quiet hours through the
// manager's `clock` option: at the manager's own check (podcodeTurnHeld) and the SuperAgent watcher's
// (wakeHeld). It is apart from claimClock, which tests pin to fixed instants for leases alone.

const HOUR = 3_600_000;
const hhmm = (ms: number) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

async function boot(options: { clock?: () => number; claimClock?: () => number }) {
  const store = new Store(path.join(tempDir('contract-clock'), 'data'));
  store.load();
  const engine = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const manager = new AgentManager(store, new Hub(), { claude: engine, codex: engine, orcacode: engine, antigravity: engine }, { createRunner: () => { throw new Error('no turns here'); }, ...options });
  manager.init();
  // Quiet from 11 to 13 hours from now: never now on the real clock, always now 12 hours on.
  manager.updateSettings({ superWake: true, superQuietFrom: hhmm(Date.now() + 11 * HOUR), superQuietTo: hhmm(Date.now() + 13 * HOUR), superMaxWakesPerHour: 0 });
  const agent = await manager.create({ name: 'Ada', engine: 'claude', projectId: null });
  const inner = manager as unknown as { podcodeTurnHeld(agent: Agent): string | null; watcher: { wakeHeld(): string | null } };
  return { manager, held: () => inner.podcodeTurnHeld(manager.snapshot().agents.find(a => a.id === agent.id)!), wakeHeld: () => inner.watcher.wakeHeld() };
}

test('quiet hours read the manager clock: real time is outside the window, the moved clock inside it', async () => {
  const real = await boot({});
  try {
    assert.notEqual(real.held(), 'quiet hours');
    assert.notEqual(real.wakeHeld(), 'quiet hours');
  } finally { await real.manager.shutdown(); }

  const moved = await boot({ clock: () => Date.now() + 12 * HOUR });
  try {
    assert.equal(moved.held(), 'quiet hours', 'the manager\'s own check');
    assert.equal(moved.wakeHeld(), 'quiet hours', 'the SuperAgent watcher\'s check');
  } finally { await moved.manager.shutdown(); }

  // claimClock alone moves leases, not quiet hours.
  const leases = await boot({ claimClock: () => Date.now() + 12 * HOUR });
  try {
    assert.notEqual(leases.held(), 'quiet hours');
    assert.notEqual(leases.wakeHeld(), 'quiet hours');
  } finally { await leases.manager.shutdown(); }
});
