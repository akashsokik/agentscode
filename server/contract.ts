/**
 * Contract mode (ACH-256, the Rust migration's R0a; docs/rust-migration). The contract tests in
 * tests/contract/ start this server as a black box, and later the Rust one, and need controls a
 * normal run never offers:
 *
 * - a user key they know (`PODCODE_CONTRACT_KEY`, 64 hex), in place of the random one per run;
 * - `GET /__contract/idle`: resolves once the server's own async work has settled;
 * - `POST /__contract/clock {advanceMs}`: moves the clock the claim leases and quiet hours read;
 * - `POST /__contract/tick`: runs the SuperAgent's minute callback now, on that clock;
 * - no reads of the user's engine logins for usage: the readers ask only the stand-ins a run gives
 *   (`PODCODE_CONTRACT_SECURITY`, `PODCODE_CONTRACT_CLAUDE_USAGE_URL`, the stub engines), ACH-304.
 *
 * It is on only with `PODCODE_CONTRACT=1`, when the server runs from its TypeScript sources, and
 * never in the desktop app (`PODCODE_NODE` set by electron/main.ts) or a packaged build, which runs
 * the compiled `server/index.js`. Contract settings and optional asset fixture paths are taken out of the environment when read, so no
 * agent, terminal or check started by the server ever inherits the key.
 */
import type { Express, NextFunction, Request, Response } from 'express';
import type { UserAuth } from './userAuth.ts';
import path from 'node:path';

export const CONTRACT_ENV = 'PODCODE_CONTRACT';
export const CONTRACT_KEY_ENV = 'PODCODE_CONTRACT_KEY';
/** The contract run's stand-in for macOS's `security` tool, which usage reads ask for Claude's login (ACH-304). */
export const CONTRACT_SECURITY_ENV = 'PODCODE_CONTRACT_SECURITY';
/** A loopback stand-in for Claude's usage endpoint; without one, a contract run never reads Claude usage. */
export const CONTRACT_CLAUDE_USAGE_URL_ENV = 'PODCODE_CONTRACT_CLAUDE_USAGE_URL';
export const ASSET_ROOTS_ENV = 'PODCODE_ASSET_ROOTS';
export interface AssetRoots { dist: string; public: string; demos: string }
const KEY = /^[0-9a-f]{64}$/;
/** The longest a test may move the clock in one step: a year. */
const MAX_ADVANCE_MS = 366 * 24 * 3_600_000;

/** The clock contract mode lets a test move: real time plus whatever the test has added. */
/**
 * PODCODE_CONTRACT_CLOCK_MS: where a contract run's clock starts, in ms ahead of the wall clock (ACH-441),
 * so a test can pin the time of day quiet hours read. 0 when unset; a value outside 0..MAX_ADVANCE_MS refuses.
 */
export function contractClockStart(env: NodeJS.ProcessEnv): number {
  const raw = env.PODCODE_CONTRACT_CLOCK_MS;
  if (raw === undefined || raw === '') return 0;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_ADVANCE_MS) throw new Error(`PODCODE_CONTRACT_CLOCK_MS must be a number of milliseconds from 0 to ${MAX_ADVANCE_MS}.`);
  return ms;
}

export class ContractClock {
  private offset: number;
  constructor(startMs = 0) { this.offset = startMs; }
  now = (): number => Date.now() + this.offset;
  /** Moves the clock forward and returns the new now. Timers already set on real time are not fired. */
  advance(ms: number): number {
    this.offset += ms;
    return this.now();
  }
}

export interface ContractSettings {
  key: string;
  clock: ContractClock;
  /** The usage readers' stand-ins (ACH-304); a reader with none refuses, never reads the real one. */
  usage: { security?: string; claudeUsageUrl?: string };
  assets?: AssetRoots;
}

/** Only a loopback URL may stand in for Claude's endpoint, so a contract run never reaches a real host. */
function loopbackUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether contract mode may be on: asked for, from the TypeScript sources (a packaged build runs
 * compiled .js), outside an app bundle, and not in the desktop app.
 */
export function contractAllowed(env: NodeJS.ProcessEnv, where: { desktop: boolean; source: string }): boolean {
  if (env[CONTRACT_ENV] !== '1' || where.desktop) return false;
  return where.source.endsWith('.ts') && !/\.app\/Contents\/|app\.asar/.test(where.source);
}

/**
 * Reads contract mode's settings and removes them from `env`, whatever they hold, so they never reach
 * a child process. Returns null when contract mode is off; throws when it is asked for with a key
 * that is not 64 hex digits, so a run that meant to be a contract target never starts with a random key.
 */
export function takeContract(env: NodeJS.ProcessEnv, where: { desktop: boolean; source: string }): ContractSettings | null {
  const allowed = contractAllowed(env, where);
  const key = env[CONTRACT_KEY_ENV];
  const rawAssets = env[ASSET_ROOTS_ENV];
  const security = env[CONTRACT_SECURITY_ENV];
  const claudeUsageUrl = loopbackUrl(env[CONTRACT_CLAUDE_USAGE_URL_ENV]);
  for (const name of [CONTRACT_ENV, CONTRACT_KEY_ENV, ASSET_ROOTS_ENV, CONTRACT_SECURITY_ENV, CONTRACT_CLAUDE_USAGE_URL_ENV]) delete env[name];
  if (!allowed) return null;
  if (!key || !KEY.test(key)) throw new Error(`${CONTRACT_ENV}=1 needs ${CONTRACT_KEY_ENV} set to 64 hex digits.`);
  let assets: AssetRoots | undefined;
  if (rawAssets !== undefined) {
    try {
      const value = JSON.parse(rawAssets);
      if (!value || !['dist', 'public', 'demos'].every(k => typeof value[k] === 'string' && path.isAbsolute(value[k]) && !value[k].includes('\0'))) throw new Error('paths');
      assets = { dist: value.dist, public: value.public, demos: value.demos };
    } catch { throw new Error(`${ASSET_ROOTS_ENV} needs JSON with absolute dist, public and demos paths.`); }
  }
  return { key, clock: new ContractClock(contractClockStart(env)), usage: { ...(security ? { security } : {}), ...(claudeUsageUrl ? { claudeUsageUrl } : {}) }, ...(assets ? { assets } : {}) };
}

export interface ContractHooks {
  clock: ContractClock;
  /** Runs the same callback as the SuperAgent's minute timer, without advancing time. */
  tick(): void;
  /** Resolves once the server's own async work has settled (AgentManager.idle). */
  idle(): Promise<void>;
  /** What is still pending, for a 503 from /__contract/idle. */
  pending(): string[];
}

/**
 * The contract routes, mounted by createServer only when it is given hooks. They sit outside /api,
 * so the API's key check (userOnly) does not cover them: each checks the key itself.
 */
export function mountContractRoutes(app: Express, auth: UserAuth, hooks: ContractHooks): void {
  const keyed = (req: Request, res: Response, next: NextFunction): void => {
    if (auth.allows(req.headers)) next();
    else res.status(401).json({ error: 'The contract routes need the user key.' });
  };
  app.get('/__contract/idle', keyed, async (req, res) => {
    const asked = Number(req.query.timeoutMs);
    const timeoutMs = Number.isFinite(asked) ? Math.min(Math.max(asked, 50), 60_000) : 10_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
    const settled = await Promise.race([hooks.idle().then(() => true as const), late]);
    clearTimeout(timer);
    if (settled) res.json({ idle: true });
    else res.status(503).json({ idle: false, pending: hooks.pending() });
  });
  app.post('/__contract/clock', keyed, (req, res) => {
    const advanceMs = Number(req.body?.advanceMs);
    if (!Number.isFinite(advanceMs) || advanceMs < 0 || advanceMs > MAX_ADVANCE_MS) {
      res.status(400).json({ error: `advanceMs must be a number of milliseconds from 0 to ${MAX_ADVANCE_MS}.` });
      return;
    }
    res.json({ now: hooks.clock.advance(advanceMs) });
  });
  app.post('/__contract/tick', keyed, (_req, res) => {
    hooks.tick();
    res.json({ now: hooks.clock.now() });
  });
}
