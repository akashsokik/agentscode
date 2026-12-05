// ACH-304: a contract run reads engine usage only from the stand-ins it was given, never the user's
// login or Anthropic's endpoint. A stand-in that was not given makes the reader refuse.
import { tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { CONTRACT_CLAUDE_USAGE_URL_ENV, CONTRACT_SECURITY_ENV, takeContract } from '../server/contract.ts';
import { CONTRACT_NO_READ, fetchClaudeUsage, UsageError } from '../server/usage.ts';

const KEY = 'a'.repeat(64);
const SOURCE = '/repo/server/index.ts';

/** A stand-in `security` that logs each call and prints `secret` (or says the item is missing). */
function fakeSecurity(secret: string | null): { bin: string; calls: () => string[] } {
  const dir = tempDir('security');
  const log = path.join(dir, 'calls');
  const bin = path.join(dir, 'security');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\n${secret === null ? 'exit 44' : `printf '%s' ${JSON.stringify(secret)}`}\n`, { mode: 0o755 });
  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

const token = (expiresAt: number, refresh = true) => JSON.stringify({ claudeAiOauth: { accessToken: 'contract-test-token', expiresAt, ...(refresh ? { refreshToken: 'r' } : {}) } });

test('contract mode: with no security stand-in, Claude usage refuses and runs no tool', async () => {
  await assert.rejects(fetchClaudeUsage({ contract: true }), (error: UsageError) => error.message === CONTRACT_NO_READ && error.unavailable);
});

test('contract mode: the stand-in answers for the Keychain; a valid token still never reaches the network without a stand-in URL', async () => {
  const signedOut = fakeSecurity(null);
  await assert.rejects(fetchClaudeUsage({ contract: true, security: signedOut.bin }), (error: UsageError) => error.unavailable && /claude auth login/.test(error.message));
  assert.match(signedOut.calls()[0], /^find-generic-password -s Claude Code-credentials -w$/);

  const expired = fakeSecurity(token(Date.now() - 1000));
  await assert.rejects(fetchClaudeUsage({ contract: true, security: expired.bin }), (error: UsageError) => !error.unavailable && /next Claude message/.test(error.message));

  const valid = fakeSecurity(token(Date.now() + 3_600_000));
  await assert.rejects(fetchClaudeUsage({ contract: true, security: valid.bin }), (error: UsageError) => error.message === CONTRACT_NO_READ);
  assert.equal(valid.calls().length, 1);
});

test('contract mode: with a loopback stand-in URL, the windows come from it, with the token the stand-in gave', async () => {
  let seen: http.IncomingHttpHeaders = {};
  const server = http.createServer((req, res) => {
    seen = req.headers;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ five_hour: { utilization: 42 }, seven_day: { utilization: 7, resets_at: '2026-12-09T00:00:00Z' } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/oauth/usage`;
    const valid = fakeSecurity(token(Date.now() + 3_600_000));
    const windows = await fetchClaudeUsage({ contract: true, security: valid.bin, claudeUsageUrl: url });
    assert.deepEqual(windows.map(w => [w.minutes, w.usedPercent]), [[300, 42], [10_080, 7]]);
    assert.equal(seen.authorization, 'Bearer contract-test-token');
  } finally {
    server.close();
  }
});

test('takeContract takes the usage stand-ins out of the environment, and only a loopback URL', () => {
  const env: NodeJS.ProcessEnv = { PODCODE_CONTRACT: '1', PODCODE_CONTRACT_KEY: KEY, [CONTRACT_SECURITY_ENV]: '/tmp/fake-security', [CONTRACT_CLAUDE_USAGE_URL_ENV]: 'http://127.0.0.1:9/usage' };
  const taken = takeContract(env, { desktop: false, source: SOURCE });
  assert.deepEqual(taken?.usage, { security: '/tmp/fake-security', claudeUsageUrl: 'http://127.0.0.1:9/usage' });
  assert.equal(env[CONTRACT_SECURITY_ENV], undefined, 'no child inherits the stand-ins');
  assert.equal(env[CONTRACT_CLAUDE_USAGE_URL_ENV], undefined);

  const remote: NodeJS.ProcessEnv = { PODCODE_CONTRACT: '1', PODCODE_CONTRACT_KEY: KEY, [CONTRACT_CLAUDE_USAGE_URL_ENV]: 'https://api.anthropic.com/api/oauth/usage' };
  assert.deepEqual(takeContract(remote, { desktop: false, source: SOURCE })?.usage, {}, 'a real host is never a stand-in');

  const off: NodeJS.ProcessEnv = { [CONTRACT_SECURITY_ENV]: '/tmp/fake-security' };
  assert.equal(takeContract(off, { desktop: false, source: SOURCE }), null);
  assert.equal(off[CONTRACT_SECURITY_ENV], undefined, 'taken out even when contract mode is off');
});
