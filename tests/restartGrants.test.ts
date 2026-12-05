import assert from 'node:assert/strict';
import test from 'node:test';
import { GRANTS_BASELINE_MS, grantsVerdict, nativeRestartDependencies, tccFailures, type RestartCommand, type RestartSlotOptions } from '../server/restartSlot.ts';
import { tempDir } from './helpers.ts';

// ACH-250: the grants check fails only on a tccd requirement-match failure that is new since the
// restart. One already there before the quit (a record pinned to an old build's cdhash fails at
// every launch) passes with a notice to re-grant.

const failure = (service: string, at = '2026-12-05 11:26:36.209') =>
  `${at} Df tccd[396:70a7a1c] [com.apple.TCC:access] Failed to match existing code requirement for subject com.agentscode.app and service ${service}\n\tcdhash H"1be09a155b446953ee1dadcbd2b051c2eca541fb"\n`;
const header = 'Timestamp               Ty Process[PID:TID]\n';

test('tccFailures reads each subject and service once', () => {
  const log = header + failure('kTCCServiceScreenCapture') + failure('kTCCServiceScreenCapture', '2026-12-05 11:30:00.000') + failure('kTCCServiceSystemPolicyAllFiles');
  assert.deepEqual([...tccFailures(log)].sort(), ['com.agentscode.app kTCCServiceScreenCapture', 'com.agentscode.app kTCCServiceSystemPolicyAllFiles']);
  assert.equal(tccFailures(header).size, 0);
});

test('a failure that was already there before the restart passes, with a notice to re-grant', () => {
  const verdict = grantsVerdict(header + failure('kTCCServiceScreenCapture', '2026-12-04 18:02:13.430'), header + failure('kTCCServiceScreenCapture'));
  assert.equal(verdict.ok, true);
  assert.match(verdict.detail, /new since restart: 0\./);
  assert.match(verdict.detail, /Notice: already refused before the restart, not a regression: Screen Recording \(com\.agentscode\.app kTCCServiceScreenCapture\)/);
  assert.match(verdict.detail, /Re-add PodCode in System Settings > Privacy & Security to restore it\./);
});

test('a new failure fails the check, even beside one that was already there', () => {
  const verdict = grantsVerdict(header + failure('kTCCServiceScreenCapture'), header + failure('kTCCServiceScreenCapture') + failure('kTCCServiceSystemPolicyAllFiles'));
  assert.equal(verdict.ok, false);
  assert.match(verdict.detail, /new since restart: 1: Full Disk Access \(com\.agentscode\.app kTCCServiceSystemPolicyAllFiles\)\./);
  assert.match(verdict.detail, /Notice: .*Screen Recording/);
  const alone = grantsVerdict(header, header + failure('kTCCServiceScreenCapture'));
  assert.equal(alone.ok, false, 'no failure before the restart: this one is new');
  assert.doesNotMatch(alone.detail, /Notice/);
});

test('no failures at all passes without a notice', () => {
  const verdict = grantsVerdict(header, header);
  assert.equal(verdict.ok, true);
  assert.doesNotMatch(verdict.detail, /Notice/);
});

test('the native check reads the week before the restart as its baseline, and fails closed when the restart window is unreadable', async () => {
  const dir = tempDir('slot-grants');
  const options = { repo: dir, dataDir: dir, runtime: process.execPath } as unknown as RestartSlotOptions;
  const since = new Date(2026, 11, 5, 11, 28, 0).getTime();
  const calls: string[][] = [];
  let unreadable = false;
  const execute: RestartCommand = async (bin, args) => {
    calls.push([bin, ...args]);
    if (args.includes('--end')) return { code: 0, stdout: header + failure('kTCCServiceScreenCapture', '2026-12-04 18:02:13.430'), stderr: '' };
    if (unreadable) return { code: 1, stdout: '', stderr: 'log: Operation not permitted' };
    return { code: 0, stdout: header + failure('kTCCServiceScreenCapture'), stderr: '' };
  };
  const deps = nativeRestartDependencies(options, execute);
  const verdict = await deps.grants(since);
  assert.equal(verdict.ok, true, verdict.detail);
  const after = calls.find(c => !c.includes('--end'))!, before = calls.find(c => c.includes('--end'))!;
  assert.equal(after[0], '/usr/bin/log');
  assert.equal(after[after.indexOf('--start') + 1], '2026-12-05 11:28:00');
  assert.equal(before[before.indexOf('--end') + 1], '2026-12-05 11:28:00');
  assert.equal(before[before.indexOf('--start') + 1], '2026-11-28 11:28:00', 'seven days before the restart');
  assert.equal(GRANTS_BASELINE_MS, 7 * 24 * 60 * 60_000);
  unreadable = true;
  const closed = await deps.grants(since);
  assert.equal(closed.ok, false);
  assert.match(closed.detail, /Could not read tccd grants evidence/);
});
