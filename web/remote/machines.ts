// The laptop's machines (ACH-88), on Hal's contract (shared/machines.ts, docs/ACH-88-client-api.md):
// what Settings > Machines, the sidebar and the composer read. A machine's agents and projects carry
// `machine: { id, name }` and namespaced ids; the page calls the usual routes with them.
import type { Agent } from '../../shared/types.ts';
import type { AddMachineError, MachineView } from '../../shared/machines.ts';
import { parsePairingLink } from '../../shared/remote.ts';
import { LOCAL_NETWORK_BLOCKED, type Tone } from './remoteText.ts';

export type { AddMachineRequest, MachineState, MachineView } from '../../shared/machines.ts';

/** The machine an agent (or project) runs on, or null for one on this Mac. */
export function machineOf(item: { machine?: { id: string } | null }): string | null {
  return item.machine?.id ?? null;
}

export interface MachineLine {
  text: string;
  tone: Tone;
  /** What the row offers besides Remove. */
  action: 'reconnect' | 'check-again' | 'open-settings' | null;
}

const at = (m: Pick<MachineView, 'host' | 'port'>) => `${m.host.includes(':') ? `[${m.host}]` : m.host}:${m.port}`;
const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/**
 * One machine's state, in words under its name. Each state reads differently and offers its own fix:
 * "unreachable" is amber with Reconnect, "Local network blocked" red with Open System Settings, and
 * "Update needed" names the other Mac's build with Check again (POST reconnect).
 */
export function machineLine(m: MachineView, localVersion: string | null, now = Date.now()): MachineLine {
  // Unreachable and blocked machines retry by themselves (retryAt); say when, in seconds.
  const retry = m.retryAt && m.retryAt > now ? ` Trying again in ${Math.ceil((m.retryAt - now) / 1000)} s.` : '';
  switch (m.state) {
    case 'connected': return { text: `Connected · ${m.agents} agent${m.agents === 1 ? '' : 's'} · ${at(m)}`, tone: 'quiet', action: null };
    case 'connecting': return { text: `Connecting to ${at(m)}…`, tone: 'quiet', action: null };
    case 'unreachable': return { text: `Unreachable${m.lastSeenAt ? ` since ${clock(m.lastSeenAt)}` : ''}. Its agents keep running there.${retry}`, tone: 'warn', action: 'reconnect' };
    case 'revoked': return { text: 'Revoked on that machine. Pair it again to use its agents.', tone: 'danger', action: null };
    case 'local-network-blocked': return { text: `Local network blocked · ${LOCAL_NETWORK_BLOCKED}${retry}`, tone: 'danger', action: 'open-settings' };
    case 'update-needed': return { text: `Update needed · it runs PodCode ${m.server?.version ?? 'another build'}, this laptop ${localVersion ?? 'another'}. Update the older one, then check again.`, tone: 'warn', action: 'check-again' };
  }
}

const TAILSCALE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|^fd7a:115c:a1e0:/i;
// Private LAN: 10/8, 172.16/12, 192.168/16, and IPv6 unique local (fc00::/7).
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^f[cd][0-9a-f]{0,2}:/i;

/**
 * What a pasted link says before it is used: where it points, or why it can't be used. Like the
 * server (`bad-link`, checkBindAddress), only a Tailscale or private LAN host is accepted, so a link
 * to a public or loopback address is turned down here before its one-use code is spent.
 */
export function readLink(link: string): { ok: true; host: string; port: number; kind: 'tailscale' | 'lan' } | { ok: false; error: string } {
  const parsed = parsePairingLink(link);
  if (!parsed) return { ok: false, error: 'This is not a PodCode pairing link. Copy it again from the other Mac.' };
  const tailscale = TAILSCALE.test(parsed.host);
  if (!tailscale && !PRIVATE.test(parsed.host)) return { ok: false, error: `This link points at ${parsed.host}, which is not a Tailscale or private address. Pick another address on the other Mac.` };
  return { ok: true, host: parsed.host, port: parsed.port, kind: tailscale ? 'tailscale' : 'lan' };
}

/** What a failed POST /api/machines says (AddMachineError); the server's words otherwise. */
export function addError(code: string | undefined, message: string): { text: string; blocked: boolean } {
  switch (code as AddMachineError | undefined) {
    case 'local-network-blocked': return { text: LOCAL_NETWORK_BLOCKED, blocked: true };
    case 'pairing-refused': return { text: 'The link was used, expired or replaced. Make a new one on the other Mac.', blocked: false };
    case 'unreachable': return { text: 'No answer at that address. Check that PodCode is open on the other Mac and that both are on the same network or tailnet.', blocked: false };
    default: return { text: message, blocked: false };
  }
}

/** A machine's agents for its sidebar section (option A), in the machines' order. */
export function agentsByMachine<T extends Pick<Agent, 'id'> & { machine?: { id: string } | null }>(agents: readonly T[], machines: readonly Pick<MachineView, 'id'>[]): { machineId: string; agents: T[] }[] {
  return machines.map(m => ({ machineId: m.id, agents: agents.filter(a => machineOf(a) === m.id) })).filter(g => g.agents.length);
}
