// The laptop's machines (ACH-88), on Hal's contract (shared/machines.ts, docs/ACH-88-client-api.md):
// what Settings > Machines, the sidebar and the composer read. A machine's agents and projects carry
// `machine: { id, name }` and namespaced ids; the page calls the usual routes with them.
import type { Agent } from '../../shared/types.ts';
import type { AddMachineError, MachineState, MachineView } from '../../shared/machines.ts';
import { parsePairingLink, type RemoteCapability, type RemoteFolderError } from '../../shared/remote.ts';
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
    case 'update-needed': return { text: `Update needed · it runs PodCode ${m.server?.version ?? 'another build'}, this machine ${localVersion ?? 'another'}. Update the older one, then check again.`, tone: 'warn', action: 'check-again' };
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
  if (!parsed) return { ok: false, error: 'This is not a PodCode pairing link. Copy it again from the other machine.' };
  const tailscale = TAILSCALE.test(parsed.host);
  if (!tailscale && !PRIVATE.test(parsed.host)) return { ok: false, error: `This link points at ${parsed.host}, which is not a Tailscale or private address. Pick another address on the other machine.` };
  return { ok: true, host: parsed.host, port: parsed.port, kind: tailscale ? 'tailscale' : 'lan' };
}

/** What a failed POST /api/machines says (AddMachineError); the server's words otherwise. */
export function addError(code: string | undefined, message: string): { text: string; blocked: boolean } {
  switch (code as AddMachineError | undefined) {
    case 'local-network-blocked': return { text: LOCAL_NETWORK_BLOCKED, blocked: true };
    case 'pairing-refused': return { text: 'The link was used, expired or replaced. Make a new one on the other machine.', blocked: false };
    case 'unreachable': return { text: 'No answer at that address. Check that PodCode is open on the other machine and that both are on the same network or tailnet.', blocked: false };
    default: return { text: message, blocked: false };
  }
}

/** A machine's state in a quiet word, when it is not connected: in sentences about it, and beside it as a New agent target. */
export const MACHINE_WORDS: Partial<Record<MachineState, string>> = { connecting: 'connecting', unreachable: 'unreachable', revoked: 'revoked', 'local-network-blocked': 'blocked', 'update-needed': 'update needed' };

/**
 * The same, as short as it can be, for the Machines row in the sidebar (ACH-109, ACH-D142): the row
 * keeps the Mac's name before its state, so the word is short; the full sentence is the row's
 * tooltip (machineRowTitle) and the pane's.
 */
export const MACHINE_ROW_WORDS: Partial<Record<MachineState, string>> = { ...MACHINE_WORDS, unreachable: 'offline', 'update-needed': 'update' };

const STATE_SENTENCES: Record<MachineState, string> = {
  connected: 'is connected',
  connecting: 'is connecting',
  unreachable: 'is unreachable',
  revoked: 'no longer accepts this machine',
  'local-network-blocked': 'is blocked by macOS Local Network',
  'update-needed': 'needs an update',
};

/**
 * The Machines row's tooltip, with no closing full stop (the row adds what a click does): the Mac's
 * name, and when it is not connected its state in full, with the server's reason when there is one.
 */
export function machineRowTitle(name: string, m: Pick<MachineView, 'state' | 'message'>): string {
  if (m.state === 'connected') return name;
  const reason = m.message?.trim().replace(/\.+$/, '');
  return `${name} ${STATE_SENTENCES[m.state] ?? `is ${m.state}`}${reason ? `. ${reason}` : ''}`;
}

/**
 * Whether this Mac may offer an action on that machine now (ACH-92): it is connected and its hello
 * listed the capability. A PodCode from before ACH-92 lists none and would answer 404.
 */
export function canDo(m: Pick<MachineView, 'state' | 'capabilities'>, capability: RemoteCapability): boolean {
  return m.state === 'connected' && Boolean(m.capabilities?.includes(capability));
}

/**
 * Why a machine can't be picked as where a new agent runs, in a quiet word for the Machine list: its
 * state when it is not connected, "update needed" when its PodCode is too old to make agents from
 * here. null when it can be picked.
 */
export function targetHint(m: Pick<MachineView, 'state' | 'capabilities'>): string | null {
  if (m.state !== 'connected') return MACHINE_WORDS[m.state] ?? m.state;
  return canDo(m, 'agents:create') ? null : 'update needed';
}

/**
 * Why a paired Mac refused a folder (RemoteFolderError), in words for this Mac: its messages are
 * neutral ("the home folder"), and the two that are about where the folder is name the Mac here.
 * The rest are its words.
 */
export function folderError(code: string | undefined, message: string, machineName: string): string {
  switch (code as RemoteFolderError | undefined) {
    case 'folder-outside-home': return `Only folders in ${machineName}’s home folder can be used.`;
    case 'folder-not-found': return `That folder does not exist on ${machineName}.`;
    default: return message;
  }
}

/**
 * Whether this Mac reads and changes an agent's memory, dreams and soul proposal (ACH-D130,
 * ACH-100): every agent here and a paired Mac's, except that Mac's SuperAgent, which keeps them on
 * its own Mac. Its routes answer 403 `super-not-allowed` from here, and its events never arrive
 * (SUPER_LOCAL_ROUTES, server/remoteServer.ts).
 */
export function memoryHere(agent: Pick<Agent, 'role'> & { machine?: { id: string } | null }): boolean {
  return !(agent.machine && agent.role === 'super');
}

/**
 * Whether an agent can be removed from here (ACH-92, ACH-D128): any agent on this Mac; a paired
 * Mac's while that Mac is connected and can delete agents, never its SuperAgent (403 there).
 */
export function removableHere(agent: Pick<Agent, 'role'> & { machine?: { id: string } | null }, machines: readonly Pick<MachineView, 'id' | 'state' | 'capabilities'>[]): boolean {
  if (!agent.machine) return true;
  const machine = machines.find(m => m.id === agent.machine?.id);
  return machine !== undefined && canDo(machine, 'agents:delete') && agent.role !== 'super';
}

/**
 * Whether an agent's settings beyond model, effort and service tier can change from here (ACH-93):
 * any agent on this Mac; a paired Mac's while that Mac lists `agents:edit`. An older one would answer
 * 409 not-supported, so the change is held back instead (its model picker still works there).
 */
export function editableHere(agent: { machine?: { id: string } | null }, machines: readonly Pick<MachineView, 'id' | 'state' | 'capabilities'>[]): boolean {
  if (!agent.machine) return true;
  const machine = machines.find(m => m.id === agent.machine?.id);
  return machine !== undefined && canDo(machine, 'agents:edit');
}

/** A machine's agents for its sidebar section (option A), in the machines' order. */
export function agentsByMachine<T extends Pick<Agent, 'id'> & { machine?: { id: string } | null }>(agents: readonly T[], machines: readonly Pick<MachineView, 'id'>[]): { machineId: string; agents: T[] }[] {
  return machines.map(m => ({ machineId: m.id, agents: agents.filter(a => machineOf(a) === m.id) })).filter(g => g.agents.length);
}
