import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineInfo, EngineKind, EngineUsage, UsageWindow } from '../shared/types.ts';

/**
 * Each engine's subscription usage (5-hour and weekly limits) for the footer, read the way
 * MonoCode reads it (monocode-core/src/usage.rs): Claude's from Anthropic's OAuth usage endpoint
 * with the token Claude Code keeps in the Keychain, Codex's from `codex app-server`, and
 * Antigravity's from read-only `agy usage --json`. Credentials are read only, never refreshed or
 * written (the CLIs own their rotating refresh tokens), never logged, and never leave this process
 * except to the service that issued them.
 */

export class UsageError extends Error {
  /** Signed out or no subscription usage, as opposed to a read that failed and may work next time. */
  readonly unavailable: boolean;
  constructor(message: string, unavailable = false) {
    super(message);
    this.unavailable = unavailable;
  }
}

export type UsageFetcher = () => Promise<UsageWindow[]>;

/**
 * Where a read goes (ACH-304): the real Keychain tool and Anthropic's endpoint, or a contract run's
 * stand-ins. In a contract run nothing real is ever asked: a stand-in that was not given refuses.
 */
export interface UsageReadOptions {
  /** The `security` tool that answers for Claude's Keychain item. */
  security?: string;
  /** Claude's usage endpoint. */
  claudeUsageUrl?: string;
  /** A contract run (server/contract.ts): only the stand-ins above, never the real ones. */
  contract?: boolean;
}

/**
 * podcode-core, when rust.json gives "usage" to Rust (ACH-304): the front door this server sits
 * behind, and the user key it asks with. The reads then happen there; this tracker keeps the state.
 */
export interface RustReads {
  /** The front door, say http://127.0.0.1:4320. */
  base: string;
  key: () => string | undefined;
}

export interface TrackerOptions extends UsageReadOptions {
  rust?: RustReads;
}

/** How long a read through Rust may take: its own slowest read (20 s) and some. */
const RUST_READ_MS = 30_000;

const SECURITY = '/usr/bin/security';
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
/** What a contract run reads instead of a stand-in it was not given. */
export const CONTRACT_NO_READ = 'Claude usage is not read in contract runs.';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function numberAt(value: unknown, keys: string[]): number | undefined {
  if (!isObject(value)) return undefined;
  for (const key of keys) {
    const n = value[key];
    if (typeof n === 'number' && Number.isFinite(n)) return n;
  }
  return undefined;
}

/** An epoch in seconds or milliseconds (above 1e10 it is milliseconds), or an ISO date; as ms. */
export function timestampMs(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value
    : typeof value === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(value) ? Number(value)
    : undefined;
  if (numeric !== undefined) return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric > 1e10 ? numeric : numeric * 1000) : undefined;
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function usageWindow(value: unknown, minutes: number, percentKeys: string[]): UsageWindow | undefined {
  const used = numberAt(value, percentKeys);
  if (used === undefined || !isObject(value)) return undefined;
  const resetsAt = timestampMs(value.resetsAt) ?? timestampMs(value.resets_at);
  return { usedPercent: Math.min(100, Math.max(0, used)), minutes, ...(resetsAt ? { resetsAt } : {}) };
}

const KNOWN_WINDOWS = [300, 10_080, 43_200];

/** Whether a window for this length and model is already listed. */
function listed(windows: UsageWindow[], minutes: number, model?: string): boolean {
  return windows.some(w => w.minutes === minutes && (w.model ?? '').toLowerCase() === (model ?? '').toLowerCase());
}

/** One Codex rate-limit snapshot's windows. A window that names its length wins over the primary/secondary guess. */
function codexWindows(wrapper: unknown, model?: string): UsageWindow[] {
  if (!isObject(wrapper)) return [];
  const windows: UsageWindow[] = [];
  for (const fallbackPass of [false, true]) {
    for (const [key, fallback] of [['primary', 300], ['secondary', 10_080]] as const) {
      const raw = wrapper[key];
      const length = numberAt(raw, ['windowDurationMins', 'window_duration_mins']);
      const classified = length === undefined ? undefined : KNOWN_WINDOWS.find(m => Math.abs(length - m) <= 1);
      if ((classified === undefined) !== fallbackPass) continue;
      const minutes = classified ?? fallback;
      if (windows.some(w => w.minutes === minutes)) continue;
      const found = usageWindow(raw, minutes, ['usedPercent', 'used_percent', 'used_percentage']);
      if (found) windows.push(model ? { ...found, model } : found);
    }
  }
  return windows.sort((a, b) => a.minutes - b.minutes);
}

/**
 * Codex's `account/rateLimits/read` result: the account's own limits, then any a model keeps
 * apart from them (`rateLimitsByLimitId`, a limit id other than the main one, named for its model).
 */
export function parseCodexLimits(value: unknown): UsageWindow[] {
  const main = isObject(value) && isObject(value.rateLimits) ? value.rateLimits : value;
  const windows = codexWindows(main);
  const mainId = isObject(main) && typeof main.limitId === 'string' ? main.limitId : 'codex';
  const byId = isObject(value) && isObject(value.rateLimitsByLimitId) ? value.rateLimitsByLimitId : {};
  for (const [id, snapshot] of Object.entries(byId)) {
    if (id === mainId || !isObject(snapshot)) continue;
    const name = typeof snapshot.limitName === 'string' && snapshot.limitName.trim() ? snapshot.limitName.trim() : id;
    for (const w of codexWindows(snapshot, name)) if (!listed(windows, w.minutes, w.model)) windows.push(w);
  }
  return windows;
}

const CLAUDE_WINDOWS = [['five_hour', 300], ['seven_day', 10_080], ['seven_day_opus', 10_080, 'Opus'], ['seven_day_sonnet', 10_080, 'Sonnet']] as const;

/**
 * Anthropic's OAuth usage response: the 5-hour and weekly windows every model counts against, the
 * weekly ones a model family keeps on its own (`seven_day_opus`), and any other model's own limit
 * listed under `limits` (a `weekly_scoped` limit whose scope names the model).
 */
export function parseClaudeUsage(value: unknown): UsageWindow[] {
  if (!isObject(value)) throw new UsageError('Claude usage response was unexpected.');
  const windows: UsageWindow[] = [];
  for (const [key, minutes, model] of CLAUDE_WINDOWS) {
    const found = usageWindow(value[key], minutes, ['utilization', 'used_percentage', 'usedPercent']);
    if (found) windows.push(model ? { ...found, model } : found);
  }
  for (const limit of Array.isArray(value.limits) ? value.limits : []) {
    if (!isObject(limit) || typeof limit.percent !== 'number' || !Number.isFinite(limit.percent)) continue;
    const scope = isObject(limit.scope) && isObject(limit.scope.model) ? limit.scope.model : undefined;
    const name = scope && typeof scope.display_name === 'string' && scope.display_name.trim() ? scope.display_name.trim()
      : scope && typeof scope.id === 'string' && scope.id ? scope.id
      : undefined;
    // A limit scoped some other way (to a surface, say) is not one the footer can place.
    if (limit.scope && !name) continue;
    const minutes = limit.group === 'session' || limit.group === 'five_hour' ? 300 : 10_080;
    if (listed(windows, minutes, name)) continue;
    const resetsAt = timestampMs(limit.resets_at) ?? timestampMs(limit.resetsAt);
    windows.push({ usedPercent: Math.min(100, Math.max(0, limit.percent)), minutes, ...(resetsAt ? { resetsAt } : {}), ...(name ? { model: name } : {}) });
  }
  if (!windows.some(w => !w.model)) throw new UsageError('No Claude subscription usage available for this account.', true);
  return windows;
}

const ANTIGRAVITY_WINDOWS: Record<string, number> = {
  hourly: 60,
  hour: 60,
  '1h': 60,
  five_hour: 300,
  '5h': 300,
  session: 300,
  daily: 1_440,
  day: 1_440,
  one_day: 1_440,
  '1d': 1_440,
  weekly: 10_080,
  week: 10_080,
  seven_day: 10_080,
  '7d': 10_080,
  monthly: 43_200,
  month: 43_200,
  thirty_day: 43_200,
  '30d': 43_200,
};

const ANTIGRAVITY_AUTH_PATTERN = /auth(entication)? required|unauthori[sz]ed|unauthenticated|\b401\b|not (signed|logged) in|sign ?in|log ?in required|please log ?in/i;

function antigravityWindowMinutes(bucket: Json): number | undefined {
  const numeric = numberAt(bucket, ['windowDurationMins', 'window_duration_mins', 'window_minutes']);
  if (numeric !== undefined && numeric > 0) return Math.round(numeric);
  if (typeof bucket.window === 'number' && Number.isFinite(bucket.window) && bucket.window > 0) return Math.round(bucket.window);
  if (typeof bucket.window === 'string') {
    const mapped = ANTIGRAVITY_WINDOWS[bucket.window.trim().toLowerCase()];
    if (mapped) return mapped;
  }
  const hint = `${typeof bucket.id === 'string' ? bucket.id : ''} ${typeof bucket.name === 'string' ? bucket.name : ''}`;
  if (/weekly/i.test(hint)) return 10_080;
  if (/daily/i.test(hint)) return 1_440;
  if (/5[- ]?h|five[- ]?hour/i.test(hint)) return 300;
  if (/monthly/i.test(hint)) return 43_200;
  return undefined;
}

function antigravityUsedPercent(bucket: Json): number | undefined {
  const remainingFraction = numberAt(bucket, ['remaining_fraction', 'remainingFraction']);
  if (remainingFraction !== undefined) return Math.min(100, Math.max(0, (1 - remainingFraction) * 100));
  const usedFraction = numberAt(bucket, ['used_fraction', 'usedFraction']);
  if (usedFraction !== undefined) return Math.min(100, Math.max(0, usedFraction * 100));
  const remainingPercent = numberAt(bucket, ['remaining_percent', 'remainingPercent']);
  if (remainingPercent !== undefined) return Math.min(100, Math.max(0, 100 - remainingPercent));
  const usedPercent = numberAt(bucket, ['usedPercent', 'used_percent', 'used_percentage', 'utilization']);
  return usedPercent === undefined ? undefined : Math.min(100, Math.max(0, usedPercent));
}

function antigravityGroupModel(group: Json, groupCount: number): string | undefined {
  if (groupCount <= 1 || typeof group.name !== 'string') return undefined;
  const trimmed = group.name.trim().replace(/\s+models?$/i, '').trim();
  return trimmed || undefined;
}

/**
 * Antigravity's `agy usage --json` response: quota groups under `command.data.groups`, each with
 * buckets carrying `window`, `remaining_fraction`, and `reset_time`.
 */
export function parseAntigravityUsage(value: unknown): UsageWindow[] {
  if (!isObject(value)) throw new UsageError('Antigravity usage response was unexpected.');
  if (typeof value.status === 'string' && value.status !== 'SUCCESS') {
    const detail = [value.error, value.message, value.response].filter((v): v is string => typeof v === 'string').join(' ');
    if (ANTIGRAVITY_AUTH_PATTERN.test(detail)) {
      throw new UsageError('Antigravity is not signed in. Run `agy` in a terminal once, then refresh usage.', true);
    }
    throw new UsageError('Could not read Antigravity usage.');
  }
  const data = isObject(value.command) && isObject(value.command.data) ? value.command.data
    : isObject(value.data) ? value.data
    : value;
  const groups = Array.isArray(data.groups) ? data.groups.filter(isObject) : [];
  const windows: UsageWindow[] = [];
  for (const group of groups) {
    const model = antigravityGroupModel(group, groups.length);
    for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
      if (!isObject(bucket)) continue;
      const minutes = antigravityWindowMinutes(bucket);
      const usedPercent = antigravityUsedPercent(bucket);
      if (minutes === undefined || usedPercent === undefined) continue;
      if (listed(windows, minutes, model)) continue;
      const resetsAt = timestampMs(bucket.reset_time) ?? timestampMs(bucket.resetTime) ?? timestampMs(bucket.resets_at) ?? timestampMs(bucket.resetsAt);
      windows.push({ usedPercent, minutes, ...(resetsAt ? { resetsAt } : {}), ...(model ? { model } : {}) });
    }
  }
  if (!windows.length) throw new UsageError('No Antigravity subscription usage available for this account.', true);
  return windows.sort((a, b) => a.minutes - b.minutes);
}

const QUOTA_UNITS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

/**
 * The message agy prints when a turn runs into the plan's quota (ACH-169): "⚠ Individual quota
 * reached. Please upgrade your subscription to increase your limits. Resets in 121h28m15s." As a
 * window: the plan's weekly limit (the one bucket `agy usage --json` reports), all of it used, resetting
 * after the time it gives. Null for any other text.
 */
export function parseAntigravityQuotaText(text: string, now: number): UsageWindow | null {
  if (!/\bquota reached\b/i.test(text)) return null;
  const after = /\bresets? in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text)?.[1];
  const ms = after ? [...after.matchAll(/(\d+)\s*([dhms])/gi)].reduce((sum, [, n, unit]) => sum + Number(n) * QUOTA_UNITS[unit.toLowerCase()], 0) : 0;
  return { usedPercent: 100, minutes: 10_080, ...(ms > 0 ? { resetsAt: now + ms } : {}) };
}

// ---- Claude ------------------------------------------------------------------

/** Claude Code's Keychain item: one per config folder, named after a hash of it when one is set. */
function keychainService(configDir: string | undefined): string {
  if (!configDir) return 'Claude Code-credentials';
  const digest = crypto.createHash('sha256').update(configDir.normalize('NFC')).digest('hex');
  return `Claude Code-credentials-${digest.slice(0, 8)}`;
}

/** The raw Keychain secret, or undefined when there is no item or it cannot be read. */
function readKeychain(service: string, security = SECURITY): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile(security, ['find-generic-password', '-s', service, '-w'], { timeout: 5_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve(error ? undefined : stdout);
    });
  });
}

/** A credentials blob with a non-blank access token, or undefined. Never echoes what it read. */
export function credentialBlob(raw: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(raw.trim());
    if (!isObject(value)) return undefined;
    const oauth = isObject(value.claudeAiOauth) ? value.claudeAiOauth : value;
    return typeof oauth.accessToken === 'string' && oauth.accessToken.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}

async function claudeCredentials(options: UsageReadOptions = {}): Promise<Json | undefined> {
  const configDir = process.env.CLAUDE_CONFIG_DIR || undefined;
  // On macOS the CLI keeps its login in the Keychain. An item that is there but blank means signed
  // out; an old .credentials.json must not stand in for it. A contract run asks its stand-in, on
  // every platform, and never the real tool.
  if (options.contract ? Boolean(options.security) : process.platform === 'darwin') {
    const raw = await readKeychain(keychainService(configDir), options.contract ? options.security : SECURITY);
    if (raw !== undefined) return credentialBlob(raw);
  }
  try {
    return credentialBlob(fs.readFileSync(path.join(configDir ?? path.join(os.homedir(), '.claude'), '.credentials.json'), 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The access token lasts hours; while a refresh token is there the CLI renews it on its next run,
 * so an expired one is not a sign-out: the last usage stays and the next read will work.
 */
export function expiredError(oauth: Json): UsageError {
  const renewable = typeof oauth.refreshToken === 'string' && oauth.refreshToken.trim() !== '';
  return renewable
    ? new UsageError('Claude usage updates after your next Claude message.')
    : new UsageError('Claude sign-in expired. Run claude auth login, then refresh.', true);
}

export async function fetchClaudeUsage(options: UsageReadOptions = {}): Promise<UsageWindow[]> {
  if (options.contract && !options.security) throw new UsageError(CONTRACT_NO_READ, true);
  const credentials = await claudeCredentials(options);
  if (!credentials) throw new UsageError('Sign in with claude auth login, then refresh usage.', true);
  const oauth = isObject(credentials.claudeAiOauth) ? credentials.claudeAiOauth : credentials;
  const token = String(oauth.accessToken);
  const expiry = typeof oauth.expiresAt === 'number' ? oauth.expiresAt : timestampMs(oauth.expiresAt);
  if (expiry !== undefined && expiry <= Date.now()) throw expiredError(oauth);
  if (options.contract && !options.claudeUsageUrl) throw new UsageError(CONTRACT_NO_READ, true);
  let response: Response;
  try {
    response = await fetch(options.contract ? options.claudeUsageUrl! : CLAUDE_USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.0' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new UsageError('Could not reach Claude usage. Try refreshing again.');
  }
  if (response.status === 401) throw expiredError(oauth);
  if (response.status === 403) throw new UsageError('Claude usage is unavailable for this account.', true);
  if (!response.ok) throw new UsageError(`Claude usage request failed (${response.status}).`);
  const body = await response.text().catch(() => '');
  if (!body || body.length > 1024 * 1024) throw new UsageError('Could not read Claude usage response.');
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new UsageError('Claude usage response was not JSON.');
  }
  return parseClaudeUsage(value);
}

// ---- Codex -------------------------------------------------------------------

function codexError(message: string): UsageError {
  const lower = message.toLowerCase();
  if (['not installed', 'not signed in', 'not authenticated', 'authentication required', 'not logged in'].some(s => lower.includes(s))) {
    return new UsageError('Sign in with codex login, then refresh usage.', true);
  }
  return new UsageError(message.length > 200 ? `${message.slice(0, 199)}...` : message || 'Codex usage request failed.');
}

/** Asks a short-lived `codex app-server` for the account's rate limits over its JSON-RPC lines. */
export function fetchCodexUsage(binPath: string | null, timeoutMs = 20_000): Promise<UsageWindow[]> {
  if (!binPath) return Promise.reject(new UsageError('Codex is not installed.', true));
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let done = false;
    let buffer = '';
    const finish = (error: UsageError | null, windows?: UsageWindow[]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(windows ?? []);
    };
    const timer = setTimeout(() => finish(new UsageError('Codex usage request timed out.')), timeoutMs);
    const send = (message: Json) => {
      if (!done && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    child.stdin.on('error', () => {});
    child.on('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ENOENT' ? new UsageError('Codex is not installed.', true) : new UsageError('Could not start Codex.')));
    child.on('exit', () => finish(new UsageError('Codex exited before reporting usage.')));
    const handle = (line: string) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!isObject(message)) return;
      const failure = isObject(message.error) ? String(message.error.message ?? 'Codex usage request failed.') : undefined;
      // A request from the server: answer the clock, decline the rest.
      if (typeof message.method === 'string' && message.id !== undefined) {
        send(message.method === 'currentTime/read'
          ? { id: message.id, result: { currentTimeAt: Math.floor(Date.now() / 1000) } }
          : { id: message.id, error: { code: -32601, message: 'Unsupported method' } });
        return;
      }
      if (message.id === 1) {
        if (failure) return finish(codexError(failure));
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read', params: {} });
      } else if (message.id === 2) {
        if (failure) return finish(codexError(failure));
        const windows = parseCodexLimits(message.result);
        if (!windows.length) return finish(new UsageError('No Codex subscription usage available for this account.', true));
        finish(null, windows);
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line) handle(line);
      }
      if (buffer.length > 4 * 1024 * 1024) finish(new UsageError('Codex usage response was too large.'));
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'podcode', version: '0.1.0' }, capabilities: { experimentalApi: true } } });
  });
}

// ---- Antigravity -------------------------------------------------------------

/** Reads Antigravity plan limits via the read-only `agy usage --json` subcommand (stdin ignored, ACH-151). */
export function fetchAntigravityUsage(binPath: string | null, timeoutMs = 20_000): Promise<UsageWindow[]> {
  if (!binPath) return Promise.reject(new UsageError('Antigravity is not installed.', true));
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, ['usage', '--json'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
    let done = false;
    let stdout = '';
    let stderr = '';
    const finish = (error: UsageError | null, windows?: UsageWindow[]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(windows ?? []);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new UsageError('Antigravity usage request timed out.'));
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 1024 * 1024) stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'ENOENT' ? new UsageError('Antigravity is not installed.', true) : new UsageError('Could not start Antigravity.'));
    });
    child.on('close', code => {
      if (done) return;
      const combined = `${stderr}\n${stdout}`;
      if (ANTIGRAVITY_AUTH_PATTERN.test(combined)) {
        return finish(new UsageError('Antigravity is not signed in. Run `agy` in a terminal once, then refresh usage.', true));
      }
      const trimmed = stdout.trim();
      if (!trimmed) {
        return finish(new UsageError(code === 0 ? 'Antigravity usage response was empty.' : 'Could not reach Antigravity usage. Try refreshing again.'));
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // At the quota, agy may print its quota line instead: that is the state to show.
        const reached = parseAntigravityQuotaText(combined, Date.now());
        if (reached) return finish(null, [reached]);
        return finish(new UsageError(code === 0 ? 'Antigravity usage response was not JSON.' : 'Could not reach Antigravity usage. Try refreshing again.'));
      }
      try {
        finish(null, parseAntigravityUsage(parsed));
      } catch (err) {
        finish(err instanceof UsageError ? err : new UsageError('Could not read Antigravity usage.'));
      }
    });
  });
}

// ---- through Rust ------------------------------------------------------------------

/**
 * A read podcode-core did (ACH-304, rust/podcode-core/src/families/usage.rs): its windows, or its
 * error thrown as this process would have thrown it. Null when Rust did not answer (not running, the
 * family not switched on there, or anything not its answer): then this process reads itself.
 */
export async function readThroughRust(rust: RustReads, engine: EngineKind): Promise<UsageWindow[] | null> {
  const key = rust.key();
  if (!key) return null;
  let body: unknown;
  try {
    const response = await fetch(`${rust.base}/api/usage/${engine}/read`, { headers: { 'x-podcode-user': key }, signal: AbortSignal.timeout(RUST_READ_MS) });
    if (response.status !== 200 || !(response.headers.get('content-type') ?? '').startsWith('application/json')) return null;
    body = await response.json();
  } catch {
    return null;
  }
  if (!isObject(body)) return null;
  if (typeof body.error === 'string') throw new UsageError(body.error, body.unavailable === true);
  return Array.isArray(body.windows) && body.windows.every(isWindow) ? body.windows : null;
}

const isWindow = (value: unknown): value is UsageWindow =>
  isObject(value) && Number.isFinite(value.usedPercent) && Number.isFinite(value.minutes) &&
  (value.resetsAt === undefined || Number.isFinite(value.resetsAt)) && (value.model === undefined || typeof value.model === 'string');

/** Each reader asks Rust first, and reads in-process when Rust did not answer. */
function throughRust(rust: RustReads, local: Record<'claude' | 'codex' | 'antigravity', UsageFetcher>): Partial<Record<EngineKind, UsageFetcher>> {
  const fallBack = new Set<EngineKind>();
  const via = (engine: 'claude' | 'codex' | 'antigravity'): UsageFetcher => async () => {
    const windows = await readThroughRust(rust, engine);
    if (windows) return windows;
    if (!fallBack.has(engine)) console.warn(`[usage] podcode-core did not read ${engine} usage; reading it here.`);
    fallBack.add(engine);
    return local[engine]();
  };
  return { claude: via('claude'), codex: via('codex'), antigravity: via('antigravity') };
}

// ---- the tracker -----------------------------------------------------------------

interface Slot {
  windows?: UsageWindow[];
  updatedAt?: number;
  error?: string;
  unavailable?: boolean;
  attemptedAt?: number;
  pending?: Promise<void>;
}

/** How long a read stands: 15 minutes, or 5 once a window it reported has reset. */
const FRESH_MS = 15 * 60_000;
const FRESH_AFTER_RESET_MS = 5 * 60_000;

/**
 * Reads each engine's usage when asked and keeps it for a while, one read in flight per engine.
 * Nothing is read until the footer asks, so starting the server (or a test) touches no login.
 */
export class UsageTracker {
  private slots = new Map<EngineKind, Slot>();
  private engines: () => Record<EngineKind, EngineInfo>;
  private fetchers: Partial<Record<EngineKind, UsageFetcher>>;

  constructor(engines: () => Record<EngineKind, EngineInfo>, fetchers?: Partial<Record<EngineKind, UsageFetcher>>, options: TrackerOptions = {}) {
    this.engines = engines;
    const { rust, ...reads } = options;
    const local = {
      claude: () => fetchClaudeUsage(reads),
      codex: () => fetchCodexUsage(this.engines().codex?.path ?? null),
      antigravity: () => fetchAntigravityUsage(this.engines().antigravity?.path ?? null),
    };
    this.fetchers = fetchers ?? (rust ? throughRust(rust, local) : local);
  }

  /** Whether the footer can show usage for this engine: it is installed and has a reader. */
  has(engine: string): engine is EngineKind {
    const info = (this.engines() as Partial<Record<string, EngineInfo>>)[engine];
    return Boolean(info?.available && this.fetchers[engine as EngineKind]);
  }

  /**
   * A limit a turn ran into (ACH-169, agy's quota line): shown at once, in place of the window of the
   * same length; the engine's own next read replaces it.
   */
  noteLimit(engine: EngineKind, window: UsageWindow, now = Date.now()): void {
    const slot = this.slot(engine);
    slot.windows = [...(slot.windows ?? []).filter(w => w.minutes !== window.minutes || w.model !== window.model), window].sort((a, b) => a.minutes - b.minutes);
    slot.updatedAt = now;
    slot.error = undefined;
    slot.unavailable = undefined;
  }

  /** The engine's usage, read again first when stale or when `force` asks. */
  async usage(engine: EngineKind, force = false): Promise<EngineUsage> {
    await this.refresh(engine, force);
    const slot = this.slot(engine);
    return {
      windows: slot.windows ?? [],
      ...(slot.updatedAt ? { updatedAt: slot.updatedAt } : {}),
      ...(slot.error ? { error: slot.error } : {}),
      ...(slot.unavailable ? { unavailable: true } : {}),
    };
  }

  /** What was last read for the engine, without reading (ACH-203: list_agents and the claim prompt); undefined before any read. */
  cached(engine: EngineKind): EngineUsage | undefined {
    const slot = this.slots.get(engine);
    if (!slot || (!slot.windows && !slot.error && !slot.unavailable)) return undefined;
    return {
      windows: slot.windows ?? [],
      ...(slot.updatedAt ? { updatedAt: slot.updatedAt } : {}),
      ...(slot.error ? { error: slot.error } : {}),
      ...(slot.unavailable ? { unavailable: true } : {}),
    };
  }

  private slot(engine: EngineKind): Slot {
    let slot = this.slots.get(engine);
    if (!slot) this.slots.set(engine, (slot = {}));
    return slot;
  }

  private refresh(engine: EngineKind, force: boolean): Promise<void> {
    const slot = this.slot(engine);
    if (slot.pending) return slot.pending;
    const fetcher = this.fetchers[engine];
    if (!fetcher) return Promise.resolve();
    const now = Date.now();
    const resetPassed = slot.windows?.some(w => w.resetsAt !== undefined && slot.updatedAt !== undefined && w.resetsAt > slot.updatedAt && w.resetsAt <= now);
    const fresh = resetPassed ? FRESH_AFTER_RESET_MS : FRESH_MS;
    if (!force && slot.attemptedAt !== undefined && now - slot.attemptedAt < fresh) return Promise.resolve();
    slot.attemptedAt = now;
    slot.pending = fetcher()
      .then(windows => {
        slot.windows = windows;
        slot.updatedAt = Date.now();
        slot.error = undefined;
        slot.unavailable = undefined;
      }, (error: unknown) => {
        const failure = error instanceof UsageError ? error : new UsageError('Could not read usage.');
        slot.error = failure.message;
        slot.unavailable = failure.unavailable || undefined;
        // Signed out clears what was there; a failed read keeps the last one.
        if (failure.unavailable) {
          slot.windows = undefined;
          slot.updatedAt = undefined;
        }
      })
      .finally(() => {
        slot.pending = undefined;
      });
    return slot.pending;
  }
}
