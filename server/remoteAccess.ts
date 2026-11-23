import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checkBindAddress } from './remoteAddress.ts';
import type { RemoteDeviceInfo } from '../shared/remote.ts';

/**
 * Remote access's secrets and settings (ACH-85, docs/ACH-85-threat-model.md): the on/off switch,
 * address and port, the paired devices, the one pairing code, and the pairing rate limit.
 *
 * - A pairing code is 256 random bits, lives in memory only (never on disk, never logged), works
 *   once, expires after PAIRING_TTL_MS, and a new one replaces the last. It is kept hashed.
 * - Redeeming it makes a device with its own token, `<deviceId>.<secret>`. Only a SHA-256 of the
 *   secret is stored (remote.json, mode 0600), and it is compared in constant time. The token is
 *   handed out once, in the pairing response.
 * - Revoking a device forgets its hash and tells the remote server, which closes its sockets and
 *   ends its terminals at once.
 *
 * The file is read once, at start: a change made to it while PodCode runs is overwritten.
 */

export const REMOTE_FILE = 'remote.json';
export const DEFAULT_REMOTE_PORT = 4330;
export const PAIRING_TTL_MS = 10 * 60 * 1000;
/** Pairing attempts allowed per peer address, and from everyone together, per window. */
export const PAIR_LIMIT_PER_PEER = 5;
export const PAIR_LIMIT_TOTAL = 20;
export const PAIR_WINDOW_MS = 60 * 1000;
export const MAX_DEVICES = 50;
/** Last-seen times are written to disk at most this often per device. */
const SEEN_WRITE_MS = 60 * 1000;

export interface RemoteConfig {
  enabled: boolean;
  /** The address to bind, canonical; null until one is chosen. */
  address: string | null;
  port: number;
}

/** A paired device as the Settings page sees it: never its token or hash. */
export type RemoteDevice = RemoteDeviceInfo;

interface StoredDevice extends RemoteDevice {
  /** SHA-256 of the token's secret, hex. */
  secretHash: string;
}

interface RemoteFile extends RemoteConfig {
  /** This PodCode's instance id: random, made once, never a host name (see instanceId()). */
  instanceId?: string;
  version: 1;
  devices: StoredDevice[];
}

export type PairResult =
  | { ok: true; token: string; device: RemoteDevice }
  | { ok: false; reason: 'invalid' | 'expired' | 'full' };

const DEVICE_ID = /^dev_[0-9a-f]{16}$/;
const INSTANCE_ID = /^inst_[0-9a-f]{16}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const PAIR_CODE = /^[A-Za-z0-9_-]{43}$/;

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

/** Constant-time comparison of two SHA-256 digests. */
function sameDigest(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

const PROOF_NONCE = /^[A-Za-z0-9_-]{22,128}$/;

/**
 * Proof that a PodCode holds a device's secret, without the secret or its token leaving anyone's
 * hands (ACH-88): HMAC-SHA256 keyed with the SHA-256 of the device's secret (hex, as remote.json
 * keeps it) over the answering listener's own address and the asker's nonce. Bound to the address,
 * so a host cannot pass the question on to the real one and hand back its answer.
 */
export function deviceProof(secretHashHex: string, host: string, nonce: string): string {
  return createHmac('sha256', Buffer.from(secretHashHex, 'hex')).update(`podcode-prove|${host.toLowerCase()}|${nonce}`).digest('base64url');
}

/** The SHA-256 of a device token's secret, hex: what deviceProof is keyed with. */
export function tokenSecretHash(token: string): string {
  return sha256(token.slice(token.indexOf('.') + 1)).toString('hex');
}

export function validPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535;
}

/** A device name for the list: printable, one line, at most 64 characters. */
export function cleanDeviceName(name: unknown): string {
  const text = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  return text.slice(0, 64) || 'Unnamed device';
}

/** Sliding-window counter of attempts, per key and in total. */
class RateLimit {
  private byKey = new Map<string, number[]>();
  private all: number[] = [];

  private readonly perKey: number;
  private readonly total: number;
  private readonly windowMs: number;

  constructor(perKey: number, total: number, windowMs: number) {
    this.perKey = perKey;
    this.total = total;
    this.windowMs = windowMs;
  }

  /** Count an attempt; null when allowed, else the seconds until the next one would be. */
  take(key: string, now: number): number | null {
    const since = now - this.windowMs;
    this.all = this.all.filter(t => t > since);
    const mine = (this.byKey.get(key) ?? []).filter(t => t > since);
    if (this.byKey.size > 1000) for (const [k, times] of this.byKey) if (!times.some(t => t > since)) this.byKey.delete(k);
    const full = mine.length >= this.perKey ? mine : this.all.length >= this.total ? this.all : null;
    if (full) {
      this.byKey.set(key, mine);
      return Math.max(1, Math.ceil((full[0] + this.windowMs - now) / 1000));
    }
    mine.push(now);
    this.all.push(now);
    this.byKey.set(key, mine);
    return null;
  }
}

export class RemoteAccess {
  readonly file: string;
  private config: RemoteConfig = { enabled: false, address: null, port: DEFAULT_REMOTE_PORT };
  private instance: string | null = null;
  private stored = new Map<string, StoredDevice>();
  private pairing: { hash: Buffer; expiresAt: number } | null = null;
  private limit = new RateLimit(PAIR_LIMIT_PER_PEER, PAIR_LIMIT_TOTAL, PAIR_WINDOW_MS);
  private revokeListeners = new Set<(deviceId: string) => void>();
  private seenWritten = new Map<string, number>();
  private readonly now: () => number;

  constructor(dataDir: string, options: { now?: () => number } = {}) {
    this.file = path.join(dataDir, REMOTE_FILE);
    this.now = options.now ?? Date.now;
  }

  /** Read remote.json. A damaged file is set aside and remote access starts off, with no devices. */
  load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return; // never turned on
    }
    try {
      const data = JSON.parse(raw) as Partial<RemoteFile>;
      if (typeof data.instanceId === 'string' && INSTANCE_ID.test(data.instanceId)) this.instance = data.instanceId;
      const address = data.address == null ? null : checkBindAddress(data.address);
      this.config = {
        enabled: data.enabled === true,
        address: address && address.ok ? address.address : null,
        port: validPort(data.port) ? data.port : DEFAULT_REMOTE_PORT,
      };
      for (const d of Array.isArray(data.devices) ? data.devices : []) {
        if (!d || !DEVICE_ID.test(String(d.id)) || !/^[0-9a-f]{64}$/.test(String(d.secretHash))) continue;
        this.stored.set(d.id, {
          id: d.id,
          name: cleanDeviceName(d.name),
          secretHash: d.secretHash,
          createdAt: Number(d.createdAt) || 0,
          lastSeenAt: typeof d.lastSeenAt === 'number' ? d.lastSeenAt : null,
          lastAddress: typeof d.lastAddress === 'string' ? d.lastAddress.slice(0, 64) : null,
        });
      }
    } catch (err) {
      const aside = `${this.file}.corrupt-${this.now()}`;
      try { fs.renameSync(this.file, aside); } catch { /* gone already */ }
      console.error(`[remote] ${REMOTE_FILE} could not be read; kept as ${path.basename(aside)}. Remote access is off.`, (err as Error).message);
      this.config = { enabled: false, address: null, port: DEFAULT_REMOTE_PORT };
      this.stored.clear();
    }
  }

  private save(): void {
    const data: RemoteFile = { version: 1, ...(this.instance ? { instanceId: this.instance } : {}), ...this.config, devices: [...this.stored.values()] };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600); // the mode above applies only when the file is created
    fs.renameSync(tmp, this.file);
  }

  /**
   * Which PodCode this is, for a client that reaches it by more than one address (LAN and
   * Tailscale) to know it is one machine (ACH-88). Random, made on first use and kept in
   * remote.json; never a host name.
   */
  instanceId(): string {
    if (!this.instance) {
      this.instance = `inst_${randomBytes(8).toString('hex')}`;
      this.save();
    }
    return this.instance;
  }

  settings(): RemoteConfig {
    return { ...this.config };
  }

  /** Change the switch, address or port; the caller has checked them. */
  configure(next: RemoteConfig): void {
    this.config = { ...next };
    this.save();
  }

  devices(): RemoteDevice[] {
    return [...this.stored.values()]
      .map(({ id, name, createdAt, lastSeenAt, lastAddress }) => ({ id, name, createdAt, lastSeenAt, lastAddress }))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  // ---- pairing ---------------------------------------------------------------

  /** A new one-time pairing code; the previous one, used or not, stops working. */
  createPairing(): { code: string; expiresAt: number } {
    const code = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + PAIRING_TTL_MS;
    this.pairing = { hash: sha256(code), expiresAt };
    return { code, expiresAt };
  }

  cancelPairing(): void {
    this.pairing = null;
  }

  /** The active code's expiry, never the code. */
  pairingInfo(): { expiresAt: number } | null {
    if (this.pairing && this.pairing.expiresAt <= this.now()) this.pairing = null;
    return this.pairing ? { expiresAt: this.pairing.expiresAt } : null;
  }

  /** Count a pairing attempt from a peer: null when allowed, else seconds to wait. */
  pairAttempt(peer: string): number | null {
    return this.limit.take(peer, this.now());
  }

  /** Trade the pairing code for a new device and its token. Works once. */
  redeem(code: unknown, name: unknown, peer: string | null): PairResult {
    const active = this.pairing;
    if (!active || typeof code !== 'string' || !PAIR_CODE.test(code)) return { ok: false, reason: 'invalid' };
    if (!sameDigest(sha256(code), active.hash)) return { ok: false, reason: 'invalid' };
    this.pairing = null; // single use, whatever happens next
    if (active.expiresAt <= this.now()) return { ok: false, reason: 'expired' };
    if (this.stored.size >= MAX_DEVICES) return { ok: false, reason: 'full' };
    const id = `dev_${randomBytes(8).toString('hex')}`;
    const secret = randomBytes(32).toString('base64url');
    const now = this.now();
    const device: StoredDevice = { id, name: cleanDeviceName(name), secretHash: sha256(secret).toString('hex'), createdAt: now, lastSeenAt: now, lastAddress: peer };
    this.stored.set(id, device);
    this.seenWritten.set(id, now);
    this.save();
    const { secretHash: _hash, ...view } = device;
    return { ok: true, token: `${id}.${secret}`, device: view };
  }

  // ---- tokens ----------------------------------------------------------------

  /** The device a token belongs to, or null. Records when and from where it was used. */
  verify(token: unknown, peer: string | null = null): RemoteDevice | null {
    if (typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    const id = token.slice(0, dot);
    const secret = token.slice(dot + 1);
    if (dot < 0 || !DEVICE_ID.test(id) || !SECRET.test(secret)) return null;
    const device = this.stored.get(id);
    // The same work for an unknown id, so timing does not tell which ids exist.
    const expected = device ? Buffer.from(device.secretHash, 'hex') : sha256('no such device');
    if (!sameDigest(sha256(secret), expected) || !device) return null;
    const now = this.now();
    const moved = peer !== null && peer !== device.lastAddress;
    device.lastSeenAt = now;
    if (peer !== null) device.lastAddress = peer;
    if (moved || now - (this.seenWritten.get(id) ?? 0) >= SEEN_WRITE_MS) {
      this.seenWritten.set(id, now);
      this.save();
    }
    const { secretHash: _hash, ...view } = device;
    return view;
  }

  /** deviceProof for one of this PodCode's devices, answering as `host`; null for an unknown device or a bad nonce. */
  prove(deviceId: unknown, host: string, nonce: unknown): string | null {
    if (typeof deviceId !== 'string' || typeof nonce !== 'string' || !PROOF_NONCE.test(nonce)) return null;
    const device = this.stored.get(deviceId);
    return device ? deviceProof(device.secretHash, host, nonce) : null;
  }

  /** Forget a device's token; its connections and terminals are ended by the listeners. */
  revoke(id: string): boolean {
    if (!this.stored.delete(id)) return false;
    this.seenWritten.delete(id);
    this.save();
    for (const listener of this.revokeListeners) listener(id);
    return true;
  }

  onRevoke(listener: (deviceId: string) => void): () => void {
    this.revokeListeners.add(listener);
    return () => this.revokeListeners.delete(listener);
  }

  /** Write last-seen times not yet on disk (when PodCode stops). */
  flush(): void {
    if (this.stored.size) this.save();
  }
}
