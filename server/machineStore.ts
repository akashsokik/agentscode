import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MACHINE_ID } from '../shared/machines.ts';

/**
 * The machines this PodCode is paired with (ACH-88, docs/ACH-88-client-api.md "Where the token is
 * kept"): <dataDir>/machines.json, mode 0600, written whole through a temporary file. Each device
 * token is sealed when a Sealer can (Electron safeStorage through the desktop app, keyed in the
 * macOS Keychain), else kept as it is ("seal": "none"). Opened tokens stay in memory only. The
 * token is never part of what list() returns.
 */

export const MACHINES_FILE = 'machines.json';

/** Seals tokens at rest; `seal` and `open` resolve null when they cannot (no desktop app, no Keychain). */
export interface Sealer {
  readonly kind: 'safeStorage' | 'none';
  seal(text: string): Promise<string | null>;
  open(sealed: string): Promise<string | null>;
}

/** No sealing: the 0600 file is the protection (npm run dev, or a server the app did not start). */
export const plainSealer: Sealer = { kind: 'none', seal: async () => null, open: async () => null };

export interface MachineRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  /** This device's id on that machine. */
  deviceId: string;
  addedAt: number;
  /** That PodCode's stable instance id, from its hello: the same machine at any address. */
  instanceId?: string;
}

interface StoredMachine extends MachineRecord {
  seal: 'safeStorage' | 'none';
  /** The token, or its sealed form (base64) when `seal` is safeStorage. */
  token: string;
}

const TOKEN = /^dev_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/;
export const INSTANCE_ID = /^inst_[0-9a-f]{16}$/;

export function validToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN.test(token);
}

export function newMachineId(): string {
  return `mach_${randomBytes(4).toString('hex')}`;
}

export function cleanMachineName(name: unknown): string {
  const text = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  return text.slice(0, 64);
}

export class MachineStore {
  readonly file: string;
  private readonly sealer: Sealer;
  private machines = new Map<string, StoredMachine>();
  private opened = new Map<string, string>();

  constructor(dataDir: string, sealer: Sealer = plainSealer) {
    this.file = path.join(dataDir, MACHINES_FILE);
    this.sealer = sealer;
  }

  load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    try {
      const data = JSON.parse(raw) as { machines?: Partial<StoredMachine>[] };
      for (const m of Array.isArray(data.machines) ? data.machines : []) {
        if (!m || !MACHINE_ID.test(String(m.id)) || typeof m.host !== 'string' || typeof m.token !== 'string' || !m.token) continue;
        const port = Number(m.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
        this.machines.set(m.id!, {
          id: m.id!,
          name: cleanMachineName(m.name) || m.host,
          host: m.host,
          port,
          deviceId: typeof m.deviceId === 'string' ? m.deviceId : '',
          addedAt: Number(m.addedAt) || 0,
          ...(typeof m.instanceId === 'string' && INSTANCE_ID.test(m.instanceId) ? { instanceId: m.instanceId } : {}),
          seal: m.seal === 'safeStorage' ? 'safeStorage' : 'none',
          token: m.token,
        });
      }
    } catch (err) {
      const aside = `${this.file}.corrupt-${Date.now()}`;
      try { fs.renameSync(this.file, aside); } catch { /* gone */ }
      console.error(`[machines] ${MACHINES_FILE} could not be read; kept as ${path.basename(aside)}.`, (err as Error).message);
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, machines: [...this.machines.values()] }, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.file);
  }

  list(): MachineRecord[] {
    return [...this.machines.values()].map(({ seal: _seal, token: _token, ...record }) => record).sort((a, b) => a.addedAt - b.addedAt);
  }

  get(id: string): MachineRecord | null {
    return this.list().find(m => m.id === id) ?? null;
  }

  findByInstance(instanceId: string): MachineRecord | null {
    return this.list().find(m => m.instanceId === instanceId) ?? null;
  }

  /** Record a machine's instance id when it has none yet (paired before hello carried it); never change one. */
  setInstance(id: string, instanceId: string): void {
    const m = this.machines.get(id);
    if (!m || m.instanceId || !INSTANCE_ID.test(instanceId)) return;
    m.instanceId = instanceId;
    this.save();
  }

  findByAddress(host: string, port: number): MachineRecord | null {
    return this.list().find(m => m.host === host && m.port === port) ?? null;
  }

  /** How a machine's token is kept, for the docs' promise and tests. */
  sealOf(id: string): 'safeStorage' | 'none' | null {
    return this.machines.get(id)?.seal ?? null;
  }

  /** Add or replace a machine and its token; sealed when the sealer can. */
  async put(record: MachineRecord, token: string): Promise<void> {
    if (!validToken(token)) throw new Error('Not a device token.');
    const sealed = this.sealer.kind === 'safeStorage' ? await this.sealer.seal(token) : null;
    this.machines.set(record.id, { ...record, seal: sealed ? 'safeStorage' : 'none', token: sealed ?? token });
    this.opened.set(record.id, token);
    this.save();
  }

  rename(id: string, name: string): void {
    const m = this.machines.get(id);
    if (!m) return;
    m.name = name;
    this.save();
  }

  remove(id: string): boolean {
    this.opened.delete(id);
    if (!this.machines.delete(id)) return false;
    this.save();
    return true;
  }

  /** The machine's token, opened once and kept in memory; null when it cannot be opened here. */
  async token(id: string): Promise<string | null> {
    const known = this.opened.get(id);
    if (known) return known;
    const m = this.machines.get(id);
    if (!m) return null;
    const token = m.seal === 'none' ? m.token : await this.sealer.open(m.token);
    if (!validToken(token)) return null;
    this.opened.set(id, token);
    return token;
  }
}
