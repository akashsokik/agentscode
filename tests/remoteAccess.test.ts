import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cleanDeviceName, MAX_DEVICES, PAIR_LIMIT_PER_PEER, PAIR_LIMIT_TOTAL, PAIR_WINDOW_MS, PAIRING_TTL_MS, REMOTE_FILE, RemoteAccess } from '../server/remoteAccess.ts';
import { tempDir } from './helpers.ts';

// ACH-85: pairing codes, per-device tokens and revoke (docs/ACH-85-threat-model.md).

function setup() {
  const dir = tempDir('remote-access');
  let now = 1_800_000_000_000;
  const access = new RemoteAccess(dir, { now: () => now });
  access.load();
  return { dir, access, file: path.join(dir, REMOTE_FILE), tick: (ms: number) => { now += ms; }, now: () => now };
}

function pair(access: RemoteAccess, name = 'M3 laptop', peer = '100.64.0.9') {
  const { code } = access.createPairing();
  const result = access.redeem(code, name, peer);
  assert.ok(result.ok);
  return result;
}

test('a pairing code has 256 random bits and is shown as 43 url-safe characters', () => {
  const { access } = setup();
  const codes = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const { code } = access.createPairing();
    assert.match(code, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(code, 'base64url').length, 32, '256 bits');
    codes.add(code);
  }
  assert.equal(codes.size, 50);
});

test('a pairing code works once', () => {
  const { access } = setup();
  const { code } = access.createPairing();
  const first = access.redeem(code, 'Laptop', '100.64.0.9');
  assert.equal(first.ok, true);
  assert.deepEqual(access.redeem(code, 'Laptop again', '100.64.0.9'), { ok: false, reason: 'invalid' });
  assert.equal(access.devices().length, 1);
  assert.equal(access.pairingInfo(), null);
});

test('a pairing code expires after ten minutes, and the expired code is used up', () => {
  const { access, tick, now } = setup();
  assert.equal(PAIRING_TTL_MS, 10 * 60 * 1000);
  const { code, expiresAt } = access.createPairing();
  assert.equal(expiresAt, now() + PAIRING_TTL_MS);
  assert.deepEqual(access.pairingInfo(), { expiresAt });
  tick(PAIRING_TTL_MS - 1);
  assert.deepEqual(access.pairingInfo(), { expiresAt }, 'still good a moment before');
  tick(1);
  assert.deepEqual(access.redeem(code, 'Late laptop', null), { ok: false, reason: 'expired' });
  assert.deepEqual(access.redeem(code, 'Late laptop', null), { ok: false, reason: 'invalid' });
  assert.equal(access.pairingInfo(), null);
  assert.equal(access.devices().length, 0);
});

test('a new pairing code replaces the unused one, and cancel ends it', () => {
  const { access } = setup();
  const old = access.createPairing().code;
  const fresh = access.createPairing().code;
  assert.deepEqual(access.redeem(old, 'x', null), { ok: false, reason: 'invalid' });
  access.cancelPairing();
  assert.deepEqual(access.redeem(fresh, 'x', null), { ok: false, reason: 'invalid' });
  // A wrong code leaves the right one working; malformed input is simply invalid.
  const right = access.createPairing().code;
  for (const wrong of ['', 'x'.repeat(43), right.slice(1), `${right}A`, null, 42, { code: right }]) {
    assert.equal(access.redeem(wrong, 'x', null).ok, false, String(wrong));
  }
  assert.equal(access.redeem(right, 'x', null).ok, true);
});

test('pairing is rate-limited per peer and in total, and the window slides', () => {
  const { access, tick } = setup();
  for (let i = 0; i < PAIR_LIMIT_PER_PEER; i++) assert.equal(access.pairAttempt('100.64.0.9'), null, `attempt ${i + 1}`);
  const wait = access.pairAttempt('100.64.0.9');
  assert.ok(wait !== null && wait >= 1 && wait <= 60, `told to wait ${wait} s`);
  // Another peer is not held up by the first...
  assert.equal(access.pairAttempt('100.64.0.10'), null);
  // ...until everyone together reaches the total.
  let peer = 11;
  for (let used = PAIR_LIMIT_PER_PEER + 1; used < PAIR_LIMIT_TOTAL; used++) assert.equal(access.pairAttempt(`100.64.0.${peer++}`), null);
  assert.notEqual(access.pairAttempt('100.64.0.200'), null, 'total reached');
  tick(PAIR_WINDOW_MS);
  assert.equal(access.pairAttempt('100.64.0.9'), null, 'the window moved on');
});

test('a device token is <id>.<secret>; only a SHA-256 of the secret is stored, in a 0600 file', () => {
  const { access, file } = setup();
  const { token, device } = pair(access);
  const [id, secret] = token.split('.');
  assert.equal(id, device.id);
  assert.match(id, /^dev_[0-9a-f]{16}$/);
  assert.equal(Buffer.from(secret, 'base64url').length, 32, '256-bit secret');
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes(secret) && !raw.includes(token), 'the token is not on disk');
  const saved = JSON.parse(raw);
  assert.equal(saved.devices[0].secretHash, createHash('sha256').update(secret).digest('hex'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // The device list never carries the hash.
  assert.deepEqual(Object.keys(access.devices()[0]).sort(), ['createdAt', 'id', 'lastAddress', 'lastSeenAt', 'name']);
});

test('only the exact token verifies; the device list records last seen', () => {
  const { access, tick, now } = setup();
  const { token, device } = pair(access, 'M3 laptop', '100.64.0.9');
  const other = pair(access, 'Phone', '100.64.0.10');
  tick(5000);
  assert.equal(access.verify(token, '100.64.0.11')?.id, device.id);
  assert.equal(access.devices().find(d => d.id === device.id)?.lastSeenAt, now());
  assert.equal(access.devices().find(d => d.id === device.id)?.lastAddress, '100.64.0.11');
  const [id, secret] = token.split('.');
  const flipped = secret.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A');
  for (const bad of [
    undefined, null, '', token.toUpperCase(), `${id}.${flipped}`, `${other.device.id}.${secret}`, `dev_0000000000000000.${secret}`,
    `${id}.${secret}x`, `${id}${secret}`, `${id}.`, `.${secret}`, `Bearer ${token}`, ` ${token}`, `${token} `,
  ]) {
    assert.equal(access.verify(bad), null, String(bad));
  }
  assert.equal(access.verify(other.token)?.id, other.device.id, 'each device its own token');
});

test('revoking forgets the token at once and tells the listeners; other devices keep theirs', () => {
  const { access } = setup();
  const laptop = pair(access);
  const phone = pair(access, 'Phone');
  const told: string[] = [];
  const stop = access.onRevoke(id => told.push(id));
  assert.equal(access.revoke(laptop.device.id), true);
  assert.deepEqual(told, [laptop.device.id]);
  assert.equal(access.verify(laptop.token), null);
  assert.equal(access.verify(phone.token)?.id, phone.device.id);
  assert.equal(access.revoke(laptop.device.id), false, 'already gone');
  stop();
});

test('devices and settings survive a restart; a damaged file is set aside and remote access stays off', () => {
  const { dir, access, file } = setup();
  const { token } = pair(access);
  access.configure({ enabled: true, address: '100.64.0.7', port: 4331 });
  const again = new RemoteAccess(dir);
  again.load();
  assert.deepEqual(again.settings(), { enabled: true, address: '100.64.0.7', port: 4331 });
  assert.ok(again.verify(token));
  assert.equal(again.pairingInfo(), null, 'pairing codes live in memory only');

  // A hand-edited address that is not allowed is dropped, not bound.
  fs.writeFileSync(file, JSON.stringify({ version: 1, enabled: true, address: '0.0.0.0', port: 80, devices: [] }));
  const edited = new RemoteAccess(dir);
  edited.load();
  assert.deepEqual(edited.settings(), { enabled: true, address: null, port: 4330 });

  fs.writeFileSync(file, '{ not json');
  const damaged = new RemoteAccess(dir);
  damaged.load();
  assert.deepEqual(damaged.settings(), { enabled: false, address: null, port: 4330 });
  assert.equal(damaged.verify(token), null);
  assert.ok(fs.readdirSync(dir).some(name => name.startsWith(`${REMOTE_FILE}.corrupt-`)));
});

test('device names are one printable line; the device count has a ceiling', () => {
  assert.equal(cleanDeviceName('  M3\nlaptop\u0000  '), 'M3 laptop');
  assert.equal(cleanDeviceName(''), 'Unnamed device');
  assert.equal(cleanDeviceName(42), 'Unnamed device');
  assert.equal(cleanDeviceName('x'.repeat(100)).length, 64);
  const { access } = setup();
  for (let i = 0; i < MAX_DEVICES; i++) pair(access, `Device ${i}`);
  const { code } = access.createPairing();
  assert.deepEqual(access.redeem(code, 'One more', null), { ok: false, reason: 'full' });
});

test('pairing and verifying never print a code or token', () => {
  const { access } = setup();
  const printed: string[] = [];
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of ['log', 'error', 'warn', 'info'] as const) console[name] = (...args: unknown[]) => { printed.push(args.map(String).join(' ')); };
  try {
    const { code } = access.createPairing();
    const result = access.redeem(code, 'Laptop', '100.64.0.9');
    assert.ok(result.ok);
    access.verify(result.token, '100.64.0.9');
    access.verify('dev_0000000000000000.nope', '100.64.0.9');
    access.revoke(result.device.id);
    assert.ok(!printed.some(line => line.includes(code) || line.includes(result.token)), printed.join('\n'));
  } finally {
    Object.assign(console, saved);
  }
});

test('the instance id is random, made once, kept in remote.json, and never a host name', () => {
  const { dir, access, file } = setup();
  const id = access.instanceId();
  assert.match(id, /^inst_[0-9a-f]{16}$/);
  assert.equal(access.instanceId(), id, 'stable');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).instanceId, id, 'saved');
  const again = new RemoteAccess(dir);
  again.load();
  assert.equal(again.instanceId(), id, 'the same after a restart');
  assert.ok(!id.includes(os.hostname()));
  assert.notEqual(setup().access.instanceId(), id, 'another PodCode, another id');
});

test('a device proof is keyed by the device secret and bound to the answering address and the nonce', async () => {
  const { deviceProof, tokenSecretHash } = await import('../server/remoteAccess.ts');
  const { access } = setup();
  const { token, device } = pair(access);
  const nonce = 'n'.repeat(32);
  const proof = access.prove(device.id, '100.64.0.7:4330', nonce);
  assert.equal(proof, deviceProof(tokenSecretHash(token), '100.64.0.7:4330', nonce), 'the token holder can check it');
  assert.notEqual(access.prove(device.id, '192.168.0.66:4330', nonce), proof, 'another address, another proof');
  assert.notEqual(access.prove(device.id, '100.64.0.7:4330', 'm'.repeat(32)), proof, 'another nonce, another proof');
  assert.equal(access.prove('dev_0000000000000000', '100.64.0.7:4330', nonce), null, 'unknown device');
  for (const bad of ['', 'short', 'x'.repeat(200), 'has spaces in it and is long enough', 42]) assert.equal(access.prove(device.id, '100.64.0.7:4330', bad), null, String(bad));
  assert.ok(!proof!.includes(token.split('.')[1]) && !proof!.includes(tokenSecretHash(token)), 'reveals neither the secret nor its hash');
});
