import { pairingLink, parsePairingLink } from '../shared/remote.ts';
import { checkBindAddress } from '../server/remoteAddress.ts';

/**
 * podcode:// pairing links opened from outside the app (ACH-90): `open 'podcode://…/pair#…'`, a click
 * in a browser or a chat. macOS hands them to main as `open-url`, a second launch as argv. Only a
 * pairing link the app would accept anyway passes: `podcode://<host>:<port>/pair#<code>`, as
 * parsePairingLink reads it, to a Tailscale or private LAN address (checkBindAddress). Anything else
 * is dropped without a word. The link carries a one-time pairing code, so it is never logged
 * (ACH-85 threat model), and it reaches the page only over the preload bridge, never in a URL.
 */

/** The canonical pairing link, or null for anything that is not one PodCode would pair with. */
export function pairingLinkFrom(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('podcode:')) return null;
  const parsed = parsePairingLink(value);
  if (!parsed) return null;
  const check = checkBindAddress(parsed.host);
  if (!check.ok) return null;
  return pairingLink(check.address, parsed.port, parsed.code);
}

/** The first pairing link among a launch's arguments (Windows and Linux pass it as one). */
export function pairingLinkFromArgv(argv: readonly string[]): string | null {
  for (const arg of argv) {
    const link = pairingLinkFrom(arg);
    if (link) return link;
  }
  return null;
}

/**
 * Links waiting for the window. One opened before the window exists, or while its page loads, is kept
 * (the newest only: a link replaces the last) and handed over once the page is ready.
 */
export class PairingLinks {
  private pending: string | null = null;
  private target: ((link: string) => void) | null = null;

  /** A link from outside: true when it is a pairing link (then shown, now or once the page is ready). */
  receive(value: unknown): boolean {
    const link = pairingLinkFrom(value);
    if (!link) return false;
    if (this.target) this.target(link);
    else this.pending = link;
    return true;
  }

  /** The page is ready: links go straight to it from now on, and a waiting one goes now. */
  attach(send: (link: string) => void): void {
    this.target = send;
    const waiting = this.pending;
    this.pending = null;
    if (waiting) send(waiting);
  }

  /** The window closed or its page is reloading: hold links until the next attach. */
  detach(): void {
    this.target = null;
  }
}
