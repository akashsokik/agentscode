// The laptop's machines (ACH-88): what Settings > Machines and the sidebar read. These types stand in
// for Hal's shared/machines.ts (docs/ACH-88-client-api.md) until his contract commit lands; then they
// re-export his, and machineOf() reads his field. Everything that depends on the shape is here.
import type { Agent } from '../../shared/types.ts';
import { parsePairingLink } from '../../shared/remote.ts';
import { LOCAL_NETWORK_BLOCKED, type Tone } from './remoteText.ts';

export type MachineState = 'connected' | 'connecting' | 'unreachable' | 'revoked' | 'local-network-blocked' | 'update-needed';

export interface MachineView {
  id: string;
  /** How it is listed: the name the user gave, or the one the Mac reported when paired. */
  name: string;
  address: string;
  port: number;
  kind: 'tailscale' | 'lan';
  encrypted: boolean;
  state: MachineState;
  /** When it last changed state (unreachable since, connecting since). */
  since: number | null;
  /** Its agents, while connected. */
  agentCount: number;
  /** The builds on each side, for "Update needed". */
  serverVersion: string | null;
  localVersion: string | null;
}

export interface AddMachineRequest {
  /** The pairing link, podcode://<host>:<port>/pair#<code> (shared/remote.ts). */
  link: string;
  name: string;
}

/** The machine an agent runs on, or null for one on this Mac. */
export function machineOf(agent: Pick<Agent, 'id'> & { machineId?: string | null }): string | null {
  return agent.machineId ?? null;
}

export interface MachineLine {
  text: string;
  tone: Tone;
  /** What the row offers besides Remove. */
  action: 'reconnect' | 'check-again' | 'open-settings' | null;
}

/** One machine's state, in words under its name. Each state reads differently and offers its own fix. */
export function machineLine(m: MachineView, now: number): MachineLine {
  const at = `${m.address.includes(':') ? `[${m.address}]` : m.address}:${m.port}`;
  const time = (ms: number | null) => (ms == null ? '' : new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
  switch (m.state) {
    case 'connected': return { text: `Connected · ${m.agentCount} agent${m.agentCount === 1 ? '' : 's'} · ${at}`, tone: 'quiet', action: null };
    case 'connecting': return { text: `Connecting to ${at}…`, tone: 'quiet', action: null };
    case 'unreachable': return { text: `Unreachable${m.since ? ` since ${time(m.since)}` : ''}. Its agents keep running there.`, tone: 'warn', action: 'reconnect' };
    case 'revoked': return { text: 'Revoked on that machine. Pair it again to use its agents.', tone: 'danger', action: null };
    case 'local-network-blocked': return { text: `Local network blocked · ${LOCAL_NETWORK_BLOCKED}`, tone: 'danger', action: 'open-settings' };
    case 'update-needed': return { text: `Update needed · it runs PodCode ${m.serverVersion ?? 'another build'}, this laptop ${m.localVersion ?? 'another'}. Update the older one, then check again.`, tone: 'warn', action: 'check-again' };
  }
  void now;
}

/** What a pasted link says before it is used: where it points, or why it is not a pairing link. */
export function readLink(link: string): { ok: true; host: string; port: number; kind: 'tailscale' | 'lan' } | { ok: false; error: string } {
  const parsed = parsePairingLink(link);
  if (!parsed) return { ok: false, error: 'This is not a PodCode pairing link. Copy it again from the other Mac.' };
  const tailscale = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(parsed.host) || /^fd7a:115c:a1e0:/i.test(parsed.host);
  return { ok: true, host: parsed.host, port: parsed.port, kind: tailscale ? 'tailscale' : 'lan' };
}

/** Remote agents by machine, in the machines' order, for the sidebar's sections (option A). */
export function agentsByMachine<T extends Pick<Agent, 'id'> & { machineId?: string | null }>(agents: readonly T[], machines: readonly Pick<MachineView, 'id'>[]): { machineId: string; agents: T[] }[] {
  return machines.map(m => ({ machineId: m.id, agents: agents.filter(a => machineOf(a) === m.id) })).filter(g => g.agents.length);
}
