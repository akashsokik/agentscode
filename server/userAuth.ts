import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

/** Electron keeps its run key in memory. Browsers get separate expiring sessions, stored
 * only in origin-scoped IndexedDB by the authentication service worker. Never accept cookies:
 * localhost cookies are shared across ports and can be collected by an unrelated server. */

export const USER_HEADER = 'x-podcode-user';
/** Legacy cookie name, only used to clear it on login. Never accepted as authentication. */
export const USER_COOKIE = 'podcode_user';
/** What main and podcode-core say to each other about it, over the desktop channel (ACH-397). */
export const USER_TOKEN_MESSAGE = 'podcode:user-token';

export interface UserAuth {
  /** Whether these request headers carry the user's key (explicit header only). */
  allows(headers: IncomingHttpHeaders): boolean;
  /** The Rust core bridge accepts the run key only, never a browser session. */
  allowsCore?(headers: IncomingHttpHeaders): boolean;
  /** Whether a window has used the key yet this run: the hand-off reached it (GET /api/health's \`window\`). */
  windowSignedIn?(): boolean;
}

function same(expected: string, given: unknown): boolean {
  if (typeof given !== 'string' || !expected) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** One server run's key, and the one-time sign-in code for a browser without the desktop app. */
export class UserKey implements UserAuth {
  private key: string;
  private loginCode: string | null = null;
  private used = false;
  private sessions = new Map<string, number>();
  private tickets = new Map<string, { path: string; origin: string; expires: number }>();
  /** Called after a sign-in code is used, so the server can print the next one (one browser each). */
  onLoginUsed: (() => void) | null = null;

  /** `token`: contract mode's fixed key (server/contract.ts, ACH-256); otherwise a new random one per run. */
  constructor(token?: string) {
    this.key = token ?? randomBytes(32).toString('hex');
  }

  get token(): string { return this.key; }

  /**
   * The desktop app's key changed (ACH-397): podcode-core started again with a new one, which main
   * passed on. The old key is refused from now on; sign-in sessions and tickets stay.
   */
  replace(token: string): void {
    if (/^[0-9a-f]{64}$/.test(token)) this.key = token;
  }

  allows(headers: IncomingHttpHeaders): boolean {
    const given = headers[USER_HEADER];
    this.prune();
    const ok = same(this.token, given) || (typeof given === 'string' && this.sessions.has(given));
    if (ok) this.used = true;
    return ok;
  }

  allowsCore(headers: IncomingHttpHeaders): boolean {
    return same(this.token, headers[USER_HEADER]);
  }

  private prune(): void {
    for (const [token, expires] of this.sessions) if (expires <= Date.now()) this.sessions.delete(token);
    for (const [token, ticket] of this.tickets) if (ticket.expires <= Date.now()) this.tickets.delete(token);
  }

  newBrowserSession(): string {
    this.prune();
    const token = randomBytes(32).toString('hex');
    this.sessions.set(token, Date.now() + LOGIN_MAX_AGE_S * 1000);
    return token;
  }

  socketTicket(path: string, origin: string): string {
    this.prune();
    const token = randomBytes(32).toString('hex');
    this.tickets.set(token, { path, origin, expires: Date.now() + 30_000 });
    return token;
  }

  redeemSocketTicket(token: string, path: string, origin: string | undefined): boolean {
    this.prune();
    const ticket = this.tickets.get(token);
    if (!ticket || ticket.path !== path || ticket.origin !== origin) return false;
    this.tickets.delete(token);
    this.used = true;
    return true;
  }

  windowSignedIn(): boolean {
    return this.used;
  }

  /** A fresh one-time sign-in code (the last one stops working). */
  newLoginCode(): string {
    this.loginCode = randomBytes(16).toString('hex');
    return this.loginCode;
  }

  /** Use the sign-in code: true once, for the code last made. */
  redeemLoginCode(code: unknown): boolean {
    if (!this.loginCode || !same(this.loginCode, code)) return false;
    this.loginCode = null;
    this.onLoginUsed?.();
    return true;
  }
}

/** For tests that exercise the API itself, not the key: every request passes. */
export const OPEN_AUTH: UserAuth = { allows: () => true };

/**
 * Routes reachable without the user's key, each with its own check or nothing to expose:
 * agents' tool calls (their own Bearer tokens), the git push check in agents' shells (a one-time
 * token only PodCode issued; a restore of its own files), the sign-in link, and a health line
 * for scripts. Everything else under /api needs the key.
 */
export const OPEN_ROUTES: readonly string[] = ['POST /api/comms', 'POST /api/push-guard/redeem', 'POST /api/push-guard/check', 'GET /api/health', 'GET /login'];

export function isOpenRoute(method: string, pathname: string): boolean {
  return OPEN_ROUTES.includes(`${method === 'HEAD' ? 'GET' : method} ${pathname.toLowerCase().replace(/\/+$/, '') || '/'}`);
}

/** How long a browser's sign-in lasts (no desktop app): half a day, then a new link. */
export const LOGIN_MAX_AGE_S = 12 * 60 * 60;

/** Where a sign-in may send the browser next: a path on this server only, never //host or /\\host. */
export function safeNext(to: unknown): string {
  return typeof to === 'string' && !/[\x00-\x20\x7f]/.test(to) && /^\/(?![\/\\])/.test(to) ? to : '/';
}
