import fs from 'node:fs';
import path from 'node:path';

// ACH-258 (R1 of the Rust plan, docs/rust-migration/PLAN.md section 4.6): the rollback switches in
// `<data dir>/rust.json`, read by Electron (which front door to start) and, as slices land, by this
// server (which file families it must not write). podcode-core reads the same file
// (rust/podcode-core/src/switches.rs) with the same defaults.
//
// A missing file means this build's defaults: everything on TypeScript, the front door included (a
// slice ships off until its contract files pass against Rust). A malformed file is reported and
// treated as missing.

export const RUST_SWITCHES_FILE = 'rust.json';
/** Held by a running podcode-core front door: its pid and the families it owns (switches.rs). */
export const RUST_LOCK_FILE = 'rust-core.lock';

export type Owner = 'rust' | 'ts';

export interface RustSwitches {
  /** 'rust': podcode-core is the front door on the public port; 'ts': this server is, as before R1. */
  front: Owner;
  /** File families by owner; a family not listed is TypeScript's. */
  families: Record<string, Owner>;
  engines: Record<string, string>;
  core: Owner;
  /**
   * R13c (ACH-447): 'none' with core 'rust' runs podcode-core alone, with no TypeScript server behind
   * it (electron/main.ts starts none). Left out, or anything but "none" in the file: 'ts', as before.
   */
  server?: ServerKind;
  /** Why the file was not used, when it was there but unreadable or malformed, or a switch in it does not count. */
  warning?: string;
}

/** Whether a TypeScript server runs behind podcode-core: 'ts' (the default), or 'none' (R13c). */
export type ServerKind = 'ts' | 'none';

export const DEFAULT_SWITCHES: RustSwitches = Object.freeze({ front: 'ts', families: {}, engines: {}, core: 'ts', server: 'ts' }) as RustSwitches;

const owner = (value: unknown): Owner => (value === 'rust' ? 'rust' : 'ts');

export function readRustSwitches(dataDir: string): RustSwitches {
  const file = path.join(dataDir, RUST_SWITCHES_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_SWITCHES };
    return { ...DEFAULT_SWITCHES, warning: `cannot read ${file}: ${(err as Error).message}; using the defaults` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ...DEFAULT_SWITCHES, warning: `${file} is not valid: ${(err as Error).message}; using the defaults` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_SWITCHES, warning: `${file} is not an object; using the defaults` };
  const r = raw as Record<string, unknown>;
  const map = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
  const switches: RustSwitches = {
    front: owner(r.front),
    families: Object.fromEntries(Object.entries(map(r.families)).map(([k, v]) => [k, owner(v)])),
    engines: Object.fromEntries(Object.entries(map(r.engines)).filter(([, v]) => typeof v === 'string')) as Record<string, string>,
    core: owner(r.core),
    server: r.server === 'none' ? 'none' : 'ts',
  };
  // "server": "none" is read only under the Rust core (switches.rs read says the same).
  if (switches.server === 'none' && switches.core !== 'rust') switches.warning = `${file}: "server": "none" counts only with "core": "rust"; the TypeScript server still starts`;
  return switches;
}

/**
 * Whether a TypeScript server runs behind podcode-core (R13c, ACH-447): always, unless "server": "none"
 * under "core": "rust". switches.rs typescript_server is the same rule; electron/main.ts starts the
 * server by it.
 */
export function typescriptServer(switches: Pick<RustSwitches, 'core' | 'server'>): boolean {
  return !(switches.core === 'rust' && switches.server === 'none');
}

/** Who writes a file family now: what rust.json says, else TypeScript. */
export function familyOwner(switches: RustSwitches, family: string): Owner {
  return switches.families[family] ?? 'ts';
}

/**
 * Whether podcode-core serves a route family now, as its family.rs `enabled()` decides: it is this
 * server's front door (front on Rust, and a public port other than this server's own), and either
 * the core is Rust's (then every family is, ACH-345) or rust.json switches that family to Rust.
 * Without a front door nothing in Rust serves it, whatever rust.json says.
 */
export function familyInRust(switches: RustSwitches, family: string, behindFrontDoor: boolean): boolean {
  return behindFrontDoor && switches.front === 'rust' && (switches.core === 'rust' || familyOwner(switches, family) === 'rust');
}
