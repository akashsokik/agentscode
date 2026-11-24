// The words Settings > Remote access (host) and Settings > Machines (laptop) show, as plain data so
// tests read them (ACH-86 demo, Kai PASS; ACH-88). Tones are the Row primitive's: quiet, warn, danger.
import type { LocalNetworkState, RemoteAddressInfo, RemoteDeviceInfo, RemoteErrorCode, RemoteStatus } from '../../shared/remote.ts';

export type Tone = 'quiet' | 'warn' | 'danger';
export interface Line { text: string; tone: Tone }

/** Every error but listen-failed retries by itself every 30 s (docs/ACH-85-remote-api.md). */
export const RETRYING = 'Trying again every 30 seconds.';
export const LAN_NOTE = 'Traffic on your local network is not encrypted. Tailscale is recommended.';
export const TAILSCALE_HELP = 'Picked from this machine’s network. Tailscale is encrypted and works wherever both machines are signed in.';
export const HOST_PERMISSION_INFO = 'This machine only receives connections; the permission matters on the machine you connect from.';
export const PERMISSION_WHY = 'PodCode needs it to reach your other machine on the network.';
export const VPN_HINT = 'A VPN such as NordVPN can also block local traffic.';
export const LOCAL_NETWORK_BLOCKED = 'macOS is blocking PodCode from your local network. Turn it on in System Settings > Privacy & Security > Local Network.';
export const WAITS_FOR_PERMISSION = 'waits for Local Network permission, above.';

/** The Access row's line: off, listening at its url, or why nothing can connect. */
export function accessLine(status: Pick<RemoteStatus, 'state' | 'url' | 'error' | 'address' | 'port'>): Line {
  if (status.state === 'off') return { text: 'Off. PodCode answers only on this machine.', tone: 'quiet' };
  if (status.state === 'listening') return { text: `On. Paired devices reach this machine at ${status.url ?? ''}.`, tone: 'quiet' };
  const where = status.address ? `${hostPart(status.address)}:${status.port}` : `port ${status.port}`;
  switch (status.error?.code) {
    case 'no-private-address': return { text: `On, but nothing can connect: this machine has no Tailscale or LAN address. ${RETRYING}`, tone: 'warn' };
    case 'address-not-on-machine': return { text: `On, but nothing can connect: ${status.address ?? 'its address'} is not on this machine right now. ${RETRYING}`, tone: 'warn' };
    case 'port-in-use': return { text: `On, but nothing can connect: port ${status.port} is in use. ${RETRYING}`, tone: 'danger' };
    case 'listen-failed':
    default: return { text: `On, but nothing can connect: PodCode could not listen on ${where}.`, tone: 'danger' };
  }
}

/** IPv6 in brackets, as a URL host. */
export function hostPart(address: string): string {
  return address.includes(':') ? `[${address}]` : address;
}

/** One address as the picker lists it: its kind (and IPv6) and the address; the hint says where and whether encrypted. */
export function addressTitle(a: Pick<RemoteAddressInfo, 'kind' | 'family' | 'address'>): string {
  const kind = a.kind === 'tailscale' ? 'Tailscale' : 'LAN';
  return `${kind}${a.family === 6 ? ' IPv6' : ''} \u00b7 ${a.address}`;
}
export function addressHint(a: Pick<RemoteAddressInfo, 'interface' | 'encrypted'>): string {
  return `${a.interface}, ${a.encrypted ? 'encrypted' : 'not encrypted'}`;
}

/** The address select's own label. */
export function addressValue(a: Pick<RemoteAddressInfo, 'kind' | 'address'> | undefined, address: string | null): string {
  if (a) return `${a.kind === 'tailscale' ? 'Tailscale' : 'LAN'} · ${a.address}`;
  return address ?? 'None found';
}

/** The Address row's line, from the server's error and the chosen address. */
export function addressLine(status: Pick<RemoteStatus, 'error' | 'address' | 'addresses'>, refused: string | null): Line {
  if (refused) {
    const all = refused === '::' || refused === '0.0.0.0';
    const why = all ? 'it means every address on this machine, public ones included' : 'it is not a Tailscale or LAN address';
    return { text: `${refused} was refused: ${why}. PodCode listens on one Tailscale or LAN address. Nothing changed.`, tone: 'danger' };
  }
  if (status.error?.code === 'no-private-address') return { text: 'No Tailscale or LAN address on this machine. Start Tailscale here, or join your network.', tone: 'warn' };
  if (status.error?.code === 'address-not-on-machine') return { text: `${status.address} is not on any interface right now: Tailscale is down, or the network changed. Start Tailscale again, or pick another address.`, tone: 'warn' };
  const chosen = status.addresses.find(a => a.address === status.address);
  if (chosen && !chosen.encrypted) return { text: LAN_NOTE, tone: 'quiet' };
  return { text: TAILSCALE_HELP, tone: 'quiet' };
}

/** The Port row's line. */
export function portLine(status: Pick<RemoteStatus, 'error' | 'port' | 'address'>): Line {
  if (status.error?.code === 'port-in-use') return { text: `Port ${status.port} is in use by another app. Pick a free one, such as ${status.port + 1}.`, tone: 'danger' };
  if (status.error?.code === 'listen-failed') return { text: `PodCode could not listen: ${status.error.message}. Try again, or pick another port.`, tone: 'danger' };
  return { text: 'Your devices use this port. PodCode keeps localhost:4320 for this machine.', tone: 'quiet' };
}

/** Whether an error retries by itself (all but listen-failed). */
export function retriesItself(code: RemoteErrorCode | undefined): boolean {
  return code !== undefined && code !== 'listen-failed' && code !== 'address-refused';
}

const DAY = 86_400_000;
/** "just now", "5 minutes ago", "2 hours ago", "12 days ago". */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'just now';
  const units: [number, string][] = [[DAY, 'day'], [3_600_000, 'hour'], [60_000, 'minute']];
  for (const [size, name] of units) {
    const n = Math.floor(ms / size);
    if (n >= 1) return `${n} ${name}${n === 1 ? '' : 's'} ago`;
  }
  return 'just now';
}

/** A device's line: when it was last seen, from where, and when it was paired. */
export function deviceLine(d: Pick<RemoteDeviceInfo, 'lastSeenAt' | 'lastAddress' | 'createdAt'>, now: number): string {
  const paired = new Date(d.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const from = d.lastAddress ? ` from ${d.lastAddress}` : '';
  if (d.lastSeenAt == null) return `Not connected yet · paired ${paired}`;
  const seen = now - d.lastSeenAt < 60_000 ? `Connected now${from}` : `Last seen ${ago(now - d.lastSeenAt)}${from}`;
  return `${seen} · paired ${paired}`;
}

/** The pairing countdown: "Expires in 9:42", or "Link expired". */
export function countdown(msLeft: number): string {
  const s = Math.max(0, Math.ceil(msLeft / 1000));
  if (s <= 0) return 'Link expired';
  return `Expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * The laptop's Local Network row: its state in quiet words, and its line. The probe cannot tell an
 * unanswered macOS prompt from a denial (macOS prompts on the first connection, which is the probe), so
 * blocked is "Not allowed yet" and gates adding a machine; unknown means it found no local network to
 * test (a Tailscale-only laptop, say), so its line is quiet and nothing waits for it.
 */
export function permissionLine(state: LocalNetworkState): Line & { words: string } {
  if (state === 'granted') return { words: 'Allowed', text: PERMISSION_WHY, tone: 'quiet' };
  if (state === 'blocked') return { words: 'Not allowed yet', text: `${PERMISSION_WHY} Answer the macOS prompt if it’s showing, or turn PodCode on in System Settings > Privacy & Security > Local Network. ${VPN_HINT}`, tone: 'danger' };
  return { words: 'Can’t check right now', text: `${PERMISSION_WHY} PodCode couldn’t find your local network. Over Tailscale you can go ahead; on a local network, check that this machine is on the same network as the other machine.`, tone: 'quiet' };
}
