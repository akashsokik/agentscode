// Engine usage over the wire (ACH-304): GET /api/usage/:engine and its refresh, read through the
// contract run's stand-ins only (tests/contract/engine: the `security` stand-in for the Keychain, the
// stub codex app-server and `agy usage --json`, and the hub's loopback Claude endpoint). Against ts,
// and against rust with PODCODE_CONTRACT_FAMILIES=usage: rust.json then gives "usage" to Rust, the
// tracker asks Rust's GET /api/usage/:engine/read, and each test also asks that route itself.
// inproc builds its tracker with no readers, so it has nothing to check here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start, targetKind, type Target } from './target.ts';

const skip = targetKind() === 'inproc' || targetKind() === 'url' ? 'usage reads need a child server with the stand-ins' : false;
const SERVICE = 'Claude Code-credentials';
const token = (expiresAt: number, refresh = true) => JSON.stringify({ claudeAiOauth: { accessToken: 'contract-token', expiresAt, ...(refresh ? { refreshToken: 'r' } : {}) } });

type Usage = { windows: { minutes: number; usedPercent: number; resetsAt?: number; model?: string }[]; error?: string; unavailable?: boolean; updatedAt?: number };
const read = async (t: Target, engine: string): Promise<Usage> => (await t.http('POST', `/api/usage/${engine}/refresh`)).json;
/** Whether this run switched the usage family to Rust (target.ts seedRustFamilies). */
const rustReads = targetKind() === 'rust' && (process.env.PODCODE_CONTRACT_FAMILIES ?? '').split(',').map(name => name.trim()).includes('usage');
/** Rust's own read, when it has the family: the same answer the tracker shows, from one read. */
const rustRead = async (t: Target, engine: string): Promise<{ windows?: Usage['windows']; error?: string; unavailable?: boolean } | null> => {
  if (!rustReads) return null;
  const out = await t.http('GET', `/api/usage/${engine}/read`);
  assert.equal(out.status, 200, `Rust answers ${engine}'s read`);
  return out.json;
};
/** No reader inherits the run's contract settings, the user key among them (TypeScript and Rust both take them out). */
const noContractEnv = (t: Target, engine: string, verb?: string) => {
  const calls = t.engines.invocations().filter(c => c.engine === engine && (verb === undefined || c.argv[0] === verb));
  assert.ok(calls.length > 0, `${engine} was asked`);
  for (const call of calls) assert.deepEqual(call.env.filter(name => name.startsWith('PODCODE_CONTRACT')), [], `${engine} ${call.argv.join(' ')}`);
};
/** With the family on Rust, every read the tracker did went through Rust (server/usage.ts throughRust logs a fallback). */
const allThroughRust = (t: Target) => {
  if (rustReads) assert.doesNotMatch(fs.readFileSync(path.join(t.run, 'server.log'), 'utf8'), /did not read \w+ usage/);
};

test('codex: the account and per-model limits from app-server, the clock request answered on the way', { skip }, async () => {
  const t = await start();
  try {
    t.engines.usage({ codex: { askClock: true, result: { rateLimits: { primary: { usedPercent: 7, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 33, windowDurationMins: 10080 } } } } });
    const usage = await read(t, 'codex');
    assert.deepEqual(usage.windows, [{ usedPercent: 7, minutes: 300, resetsAt: 1800000000000 }, { usedPercent: 33, minutes: 10_080 }]);
    assert.equal(usage.error, undefined);
    // A cached read is served without asking again; a refresh asks.
    const calls = () => t.engines.invocations().filter(c => c.engine === 'codex' && c.argv[0] === 'app-server').length;
    const before = calls();
    await t.http('GET', '/api/usage/codex');
    assert.equal(calls(), before, 'a fresh read is kept');
    t.engines.usage({ codex: { error: 'Not signed in' } });
    const out = await read(t, 'codex');
    assert.deepEqual([out.error, out.unavailable, out.windows], ['Sign in with codex login, then refresh usage.', true, []]);
    const direct = await rustRead(t, 'codex');
    if (direct) assert.deepEqual(direct, { error: 'Sign in with codex login, then refresh usage.', unavailable: true });
    noContractEnv(t, 'codex', 'app-server');
    allThroughRust(t);
  } finally {
    await t.stop();
  }
});

test('agy: windows from `agy usage --json`; a signed-out agy reads as unavailable', { skip }, async () => {
  const t = await start();
  try {
    t.engines.usage({ agy: { stdout: { status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini models', buckets: [{ window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-09T00:00:00Z' }] }] } } } } });
    const usage = await read(t, 'antigravity');
    assert.deepEqual(usage.windows, [{ usedPercent: 25, minutes: 10_080, resetsAt: Date.parse('2026-12-09T00:00:00Z') }]);
    t.engines.usage({ agy: { stderr: 'Error: authentication required', exit: 1 } });
    const out = await read(t, 'antigravity');
    assert.equal(out.unavailable, true);
    assert.match(out.error ?? '', /not signed in/);
    t.engines.usage({ agy: { stdout: 'Quota reached. Resets in 2h' } });
    const reached = await read(t, 'antigravity');
    assert.deepEqual(reached.windows.map(w => [w.usedPercent, w.minutes]), [[100, 10_080]], 'the quota line stands for the weekly window');
    const direct = await rustRead(t, 'antigravity');
    if (direct) assert.deepEqual(direct.windows?.map(w => [w.usedPercent, w.minutes]), [[100, 10_080]]);
    noContractEnv(t, 'agy', 'usage');
    allThroughRust(t);
  } finally {
    await t.stop();
  }
});

test('claude: signed out, an expired token, then usage from the stand-in endpoint; only the stand-ins are ever asked', { skip }, async () => {
  const t = await start();
  try {
    const signedOut = await read(t, 'claude');
    assert.deepEqual([signedOut.unavailable, signedOut.error], [true, 'Sign in with claude auth login, then refresh usage.']);

    t.engines.usage({ keychain: { [SERVICE]: token(Date.now() - 60_000) } });
    const expired = await read(t, 'claude');
    assert.deepEqual([expired.unavailable, expired.error], [undefined, 'Claude usage updates after your next Claude message.']);
    assert.equal(t.engines.claudeUsageRequests.length, 0, 'an expired token is never sent');

    t.engines.usage({ keychain: { [SERVICE]: token(Date.now() + 3_600_000) }, claude: { body: { five_hour: { utilization: 42 }, seven_day: { utilization: 7, resets_at: '2026-12-09T00:00:00Z' } } } });
    const usage = await read(t, 'claude');
    assert.deepEqual(usage.windows, [{ usedPercent: 42, minutes: 300 }, { usedPercent: 7, minutes: 10_080, resetsAt: Date.parse('2026-12-09T00:00:00Z') }]);
    assert.deepEqual(t.engines.claudeUsageRequests.at(-1), { bearer: true });
    const direct = await rustRead(t, 'claude');
    if (direct) assert.deepEqual(direct, { windows: usage.windows });

    t.engines.usage({ claude: { status: 401 } });
    const rejected = await read(t, 'claude');
    assert.equal(rejected.error, 'Claude usage updates after your next Claude message.');
    assert.deepEqual(rejected.windows, usage.windows, 'a failed read keeps the last windows');

    // Every Keychain lookup went to the stand-in (the real `security` is never on this run's path).
    const lookups = t.engines.invocations().filter(c => c.engine === 'security');
    assert.ok(lookups.length >= 3, `the stand-in answered each read (${lookups.length})`);
    assert.ok(lookups.every(c => c.argv.join(' ') === `find-generic-password -s ${SERVICE} -w`));
    noContractEnv(t, 'security');
    allThroughRust(t);
  } finally {
    await t.stop();
  }
});
