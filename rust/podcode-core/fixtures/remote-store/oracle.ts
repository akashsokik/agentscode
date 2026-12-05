// ACH-328 (R12a): the TS oracle for rust/podcode-core/src/remote_store.rs. It runs scripted steps
// against server/machineStore.ts and server/remoteAccess.ts, with randomBytes, Date.now and the
// clock made deterministic, and records each step's result and the file it leaves (text and mode).
// tests/remoteStoreOracle.test.ts writes oracle.json from it (PODCODE_WRITE_GOLDEN=1) and checks it
// is current; the Rust tests replay oracle.json.
//
// Random bytes: call k (from 0) of randomBytes(n) gives the bytes (k * 31 + i) & 0xff, i < n.
// Sealers: "plain" (none), "sealing" (safeStorage; "sealed:" + base64 of the text, opened back),
// "failing" (safeStorage, but seal and open give null).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { cleanMachineName, MachineStore, newMachineId, plainSealer, validToken, type MachineRecord, type Sealer } from '../../../../server/machineStore.ts';
import { checkBindAddress } from '../../../../server/remoteAddress.ts';
import { cleanDeviceName, deviceProof, RemoteAccess, tokenSecretHash, validPort } from '../../../../server/remoteAccess.ts';

export interface Step { op: string; args?: unknown[]; at?: number }
export interface Scenario { name: string; store: 'machines' | 'remote'; sealer?: 'plain' | 'sealing' | 'failing'; file?: string; steps: Step[] }

const SEALERS: Record<string, Sealer> = {
  plain: plainSealer,
  sealing: {
    kind: 'safeStorage',
    seal: async text => `sealed:${Buffer.from(text).toString('base64')}`,
    open: async sealed => (sealed.startsWith('sealed:') ? Buffer.from(sealed.slice(7), 'base64').toString() : null),
  },
  failing: { kind: 'safeStorage', seal: async () => null, open: async () => null },
};

const machine = (id: string, extra: object = {}) => ({ id, name: `Mac ${id}`, host: '100.64.0.2', port: 4330, deviceId: 'dev_00112233445566aa', addedAt: 1000, seal: 'none', token: `dev_0011223344556677.${'A'.repeat(43)}`, ...extra });
const TOKEN = `dev_0123456789abcdef.${'b'.repeat(43)}`;
const record = (id: string, extra: object = {}): MachineRecord => ({ id, name: 'New Mac', host: '192.168.1.5', port: 4330, deviceId: 'dev_aaaaaaaaaaaaaaaa', addedAt: 3000, ...extra });
const device = (id: string, extra: object = {}) => ({ id, name: 'Phone', secretHash: 'ab'.repeat(32), createdAt: 500, lastSeenAt: null, lastAddress: null, ...extra });

export const SCENARIOS: Scenario[] = [
  { name: 'machines: no file', store: 'machines', steps: [{ op: 'list' }, { op: 'token', args: ['mach_00000001'] }] },
  {
    name: 'machines: reading, cleaning and dropping records',
    store: 'machines',
    file: JSON.stringify({ version: 1, machines: [
      machine('mach_00000002', { addedAt: 2000, instanceId: 'inst_0123456789abcdef' }),
      machine('mach_00000001', { name: ' Ada\u0007s \n Mac\u0085  ', port: '4331', addedAt: '1500', deviceId: 7, seal: 'odd' }),
      machine('mach_00000003', { name: '', instanceId: 'inst_bad', addedAt: 'soon' }),
      machine('mach_0000000x'), machine('mach_00000004', { port: 70000 }), machine('mach_00000005', { port: 4.5 }), machine('mach_00000006', { token: '' }),
      machine('mach_00000007', { host: 7 }), null, 'text', machine('mach_00000002', { name: 'Again', addedAt: 2500 }),
      machine('mach_00000008', { name: 'x'.repeat(80), port: ' 0x50 ', seal: 'safeStorage', token: 'sealed:ZGV2XzAxMjM0NTY3ODlhYmNkZWYuYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYg==' }),
    ] }),
    steps: [
      { op: 'list' }, { op: 'get', args: ['mach_00000001'] }, { op: 'get', args: ['mach_00000009'] },
      { op: 'findByInstance', args: ['inst_0123456789abcdef'] }, { op: 'findByAddress', args: ['100.64.0.2', 4331] },
      { op: 'sealOf', args: ['mach_00000008'] }, { op: 'sealOf', args: ['mach_00000001'] }, { op: 'sealOf', args: ['nope'] },
      { op: 'token', args: ['mach_00000001'] }, { op: 'token', args: ['mach_00000008'] },
      { op: 'setInstance', args: ['mach_00000001', 'inst_00000000000000aa'] }, { op: 'setInstance', args: ['mach_00000001', 'inst_00000000000000bb'] },
      { op: 'setInstance', args: ['mach_00000003', 'bad'] },
      { op: 'rename', args: ['mach_00000003', 'Renamed'] }, { op: 'rename', args: ['nope', 'x'] },
      { op: 'remove', args: ['mach_00000002'] }, { op: 'remove', args: ['mach_00000002'] },
    ],
  },
  {
    name: 'machines: putting with a sealer that seals',
    store: 'machines', sealer: 'sealing',
    steps: [
      { op: 'put', args: [record('mach_000000a1'), TOKEN] }, { op: 'put', args: [record('mach_000000a2', { instanceId: 'inst_1111111111111111', addedAt: 100 }), TOKEN] },
      { op: 'put', args: [record('mach_000000a3'), 'not a token'] }, { op: 'list' }, { op: 'token', args: ['mach_000000a1'] },
      { op: 'reload' }, { op: 'token', args: ['mach_000000a1'] }, { op: 'sealOf', args: ['mach_000000a1'] },
      { op: 'put', args: [record('mach_000000a1', { name: 'Replaced' }), TOKEN] },
    ],
  },
  {
    name: 'machines: a sealer that cannot seal keeps the token as it is',
    store: 'machines', sealer: 'failing',
    steps: [{ op: 'put', args: [record('mach_000000b1'), TOKEN] }, { op: 'sealOf', args: ['mach_000000b1'] }, { op: 'reload' }, { op: 'token', args: ['mach_000000b1'] }],
  },
  { name: 'machines: an unreadable file is set aside', store: 'machines', file: '{"machines": [', steps: [{ op: 'clock', at: 1_796_000_000_123 }, { op: 'reload' }, { op: 'list' }] },
  { name: 'machines: null is unreadable too', store: 'machines', file: 'null', steps: [{ op: 'clock', at: 77 }, { op: 'reload' }, { op: 'list' }] },
  {
    name: 'remote: reading settings and devices',
    store: 'remote',
    file: JSON.stringify({ version: 1, instanceId: 'inst_abcdefabcdefabcd', enabled: true, address: '100.64.1.2', port: 4400, devices: [
      device('dev_0000000000000002', { createdAt: 900, lastSeenAt: 950, lastAddress: '100.64.9.9' }),
      device('dev_0000000000000001', { name: ' Old phone ', createdAt: '800', lastSeenAt: '5', lastAddress: 'x'.repeat(70) }),
      device('dev_000000000000000z'), device('dev_0000000000000003', { secretHash: 'AB'.repeat(32) }), null,
      device('dev_0000000000000004', { name: '\u0000', createdAt: null }),
    ] }),
    steps: [{ op: 'settings' }, { op: 'devices' }, { op: 'instanceId' }, { op: 'flush' }],
  },
  {
    name: 'remote: odd settings fall back',
    store: 'remote',
    file: JSON.stringify({ enabled: 'yes', address: '8.8.8.8', port: 80, devices: 'none' }),
    steps: [{ op: 'settings' }, { op: 'devices' }, { op: 'flush' }, { op: 'instanceId' }, { op: 'instanceId' }],
  },
  {
    name: 'remote: IPv6 Tailscale address is kept canonical',
    store: 'remote',
    file: JSON.stringify({ enabled: true, address: 'FD7A:115C:A1E0:0:0:0:0:0001', port: 4330 }),
    steps: [{ op: 'settings' }, { op: 'configure', args: [{ enabled: false, address: null, port: 5000 }] }, { op: 'settings' }],
  },
  {
    name: 'remote: pairing, tokens, proofs and revoking',
    store: 'remote',
    steps: [
      { op: 'clock', at: 10_000 },
      { op: 'pairingInfo' }, { op: 'redeem', args: ['x'.repeat(43), 'Phone', '100.64.0.9'] },
      { op: 'createPairing' }, { op: 'pairingInfo' },
      { op: 'redeem', args: ['$code', ' My\tPhone ', '100.64.0.9'] }, { op: 'redeem', args: ['$code', 'Again', null] },
      { op: 'createPairing' }, { op: 'clock', at: 10_000 + 600_000 }, { op: 'redeem', args: ['$code', 'Late', null] },
      { op: 'createPairing' }, { op: 'cancelPairing' }, { op: 'redeem', args: ['$code', 'Cancelled', null] },
      { op: 'createPairing' }, { op: 'redeem', args: ['$code', '', null] },
      { op: 'devices' },
      { op: 'verify', args: ['$token', '100.64.0.9'] }, { op: 'clock', at: 700_000 }, { op: 'verify', args: ['$token', '100.64.0.9'] },
      { op: 'verify', args: ['$token', '100.64.0.10'] }, { op: 'clock', at: 700_010 }, { op: 'verify', args: ['$token', null] },
      { op: 'clock', at: 800_000 }, { op: 'verify', args: ['$token', null] },
      { op: 'verify', args: ['dev_0000000000000000.' + 'c'.repeat(43), null] }, { op: 'verify', args: ['nodot', null] }, { op: 'verify', args: [42, null] },
      { op: 'verify', args: ['$tokenbad', null] },
      { op: 'prove', args: ['$device', 'MyMac.Local', 'n'.repeat(22)] }, { op: 'prove', args: ['$device', 'host', 'short'] }, { op: 'prove', args: ['dev_ffffffffffffffff', 'host', 'n'.repeat(22)] },
      { op: 'revoke', args: ['$device'] }, { op: 'revoke', args: ['$device'] }, { op: 'verify', args: ['$token', null] }, { op: 'devices' },
    ],
  },
  {
    name: 'remote: the pairing rate limit',
    store: 'remote',
    steps: [
      { op: 'clock', at: 1_000 },
      ...Array.from({ length: 6 }, () => ({ op: 'pairAttempt', args: ['peer-a'] })),
      { op: 'clock', at: 30_500 },
      ...Array.from({ length: 16 }, (_, i) => ({ op: 'pairAttempt', args: [`peer-${i}`] })),
      { op: 'clock', at: 61_001 }, { op: 'pairAttempt', args: ['peer-a'] },
    ],
  },
  {
    name: 'remote: no more than MAX_DEVICES',
    store: 'remote',
    file: JSON.stringify({ version: 1, enabled: false, address: null, port: 4330, devices: Array.from({ length: 50 }, (_, i) => device(`dev_${i.toString(16).padStart(16, '0')}`, { createdAt: i })) }),
    steps: [{ op: 'createPairing' }, { op: 'redeem', args: ['$code', 'One too many', null] }],
  },
];

/** Pure functions, with edge inputs. */
export function table() {
  const names = ['  a\u0000b  c ', '\u007f\u009fx', 'x'.repeat(70), '', 5, null, ' line ', '😀'.repeat(40)];
  return {
    validToken: [TOKEN, `dev_0123456789abcde.${'b'.repeat(43)}`, `dev_0123456789abcdef.${'b'.repeat(42)}`, `dev_0123456789ABCDEF.${'b'.repeat(43)}`, 7].map(t => ({ token: t, valid: validToken(t) })),
    cleanMachineName: names.map(n => ({ name: n, clean: cleanMachineName(n) })),
    cleanDeviceName: names.map(n => ({ name: n, clean: cleanDeviceName(n) })),
    validPort: [1024, 1023, 65535, 65536, 4330.5, '4330', null].map(p => ({ port: p, valid: validPort(p) })),
    tokenSecretHash: [TOKEN, 'nodot'].map(t => ({ token: t, hash: tokenSecretHash(t) })),
    deviceProof: [['ab'.repeat(32), 'MyMac.LOCAL', 'n'.repeat(22)], ['00'.repeat(32), 'Ä-host', 'nonce-nonce-nonce-nonce']].map(([h, host, nonce]) => ({ hash: h, host, nonce, proof: deviceProof(h, host, nonce) })),
    checkBindAddress: ['100.64.0.1', '100.127.255.255', '100.128.0.1', '10.0.0.1', '172.16.5.4', '172.32.0.1', '192.168.0.1', '8.8.8.8', '0.0.0.0', '127.0.0.1',
      '010.0.0.1', '10.0.0.256', ' 10.0.0.1', '', 'fe80::1%en0', '10.0.0.1:80', '[fd7a:115c:a1e0::1]:80', 'fd7a:115c:a1e0::1', '[FD7A:115C:A1E0:0:0:0:0:1]',
      'fd7a:115c:a1e1::1', '::', '::1', '::ffff:10.0.0.1', '::ffff:a00:1', '::a00:1', 'fd7a:115c:a1e0:0:0:0:0:0:1', 'host.local', 'fd7a:115c:a1e0:1:0:0:2:0'].map(a => ({ address: a, check: checkBindAddress(a) })),
  };
}

/** Runs one scenario in a temp folder; returns each step's result and the file after it. */
export async function run(s: Scenario) {
  const realBytes = crypto.randomBytes;
  const realNow = Date.now;
  let calls = 0;
  let clock = 1_000;
  crypto.randomBytes = ((n: number) => { const k = calls++; return Buffer.from(Array.from({ length: n }, (_, i) => (k * 31 + i) & 0xff)); }) as typeof crypto.randomBytes;
  syncBuiltinESMExports();
  Date.now = () => clock;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-store-oracle-'));
  try {
    const name = s.store === 'machines' ? 'machines.json' : 'remote.json';
    const file = path.join(dir, name);
    if (s.file !== undefined) fs.writeFileSync(file, s.file);
    const open = () => {
      const store = s.store === 'machines' ? new MachineStore(dir, SEALERS[s.sealer ?? 'plain']) : new RemoteAccess(dir, { now: () => clock });
      const quiet = console.error;
      console.error = () => {};
      try { store.load(); } finally { console.error = quiet; }
      return store;
    };
    let store = open();
    let code = '';
    let token = '';
    let deviceId = '';
    const ref = (a: unknown) => (a === '$code' ? code : a === '$token' ? token : a === '$tokenbad' ? `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}` : a === '$device' ? deviceId : a);
    const results = [];
    for (const step of s.steps) {
      const args = (step.args ?? []).map(ref) as any[];
      const m = store as MachineStore;
      const r = store as RemoteAccess;
      let result: unknown = null;
      try {
        switch (step.op) {
          case 'clock': clock = step.at!; break;
          case 'reload': store = open(); break;
          case 'list': result = m.list(); break;
          case 'get': result = m.get(args[0]); break;
          case 'findByInstance': result = m.findByInstance(args[0]); break;
          case 'findByAddress': result = m.findByAddress(args[0], args[1]); break;
          case 'sealOf': result = m.sealOf(args[0]); break;
          case 'setInstance': m.setInstance(args[0], args[1]); break;
          case 'put': await m.put(args[0], args[1]); break;
          case 'rename': m.rename(args[0], args[1]); break;
          case 'remove': result = m.remove(args[0]); break;
          case 'token': result = await m.token(args[0]); break;
          case 'settings': result = r.settings(); break;
          case 'configure': r.configure(args[0]); break;
          case 'devices': result = r.devices(); break;
          case 'instanceId': result = r.instanceId(); break;
          case 'createPairing': { const p = r.createPairing(); code = p.code; result = p; break; }
          case 'cancelPairing': r.cancelPairing(); break;
          case 'pairingInfo': result = r.pairingInfo(); break;
          case 'pairAttempt': result = r.pairAttempt(args[0]); break;
          case 'redeem': { const p = r.redeem(args[0], args[1], args[2]); if (p.ok) { token = p.token; deviceId = p.device.id; } result = p; break; }
          case 'verify': result = r.verify(args[0], args[1]); break;
          case 'prove': result = r.prove(args[0], args[1], args[2]); break;
          case 'revoke': result = r.revoke(args[0]); break;
          case 'flush': r.flush(); break;
          default: throw new Error(`unknown op ${step.op}`);
        }
      } catch (err) {
        result = { error: (err as Error).message };
      }
      const files = fs.readdirSync(dir).sort();
      const exists = fs.existsSync(file);
      results.push({
        result: result ?? null,
        file: exists ? fs.readFileSync(file, 'utf8') : null,
        mode: exists ? (fs.statSync(file).mode & 0o777).toString(8) : null,
        dir: files.map(f => f.replace(/\.corrupt-\d+$/, '.corrupt-<ms>')),
        corrupt: files.filter(f => f.includes('.corrupt-')).map(f => f.slice(f.indexOf('.corrupt-') + 9)),
      });
    }
    return { ...s, results };
  } finally {
    crypto.randomBytes = realBytes;
    syncBuiltinESMExports();
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function oracle() {
  const scenarios = [];
  for (const s of SCENARIOS) scenarios.push(await run(s));
  // newMachineId takes randomBytes too: one sample with the same generator, its first call.
  const realBytes = crypto.randomBytes;
  crypto.randomBytes = ((n: number) => Buffer.from(Array.from({ length: n }, (_, i) => i & 0xff))) as typeof crypto.randomBytes;
  syncBuiltinESMExports();
  const machineId = newMachineId();
  crypto.randomBytes = realBytes;
  syncBuiltinESMExports();
  return { table: table(), newMachineId: machineId, scenarios };
}
