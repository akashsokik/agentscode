import type { Agent, Entry, PeerMessage, Project } from '../shared/types.ts';
import type { RemoteMessageRequest } from '../shared/remote.ts';
import type { Machines } from './machines.ts';
import type { AgentManager } from './manager.ts';
import type { CoreMail } from './coreClient.ts';

/**
 * This Mac's agents and a paired Mac's agents messaging each other (ACH-112, ACH-D128). The
 * manager's comms tools reach a paired Mac's agents through this, by their namespaced ids
 * (`<machineId>--<id>`); Machines passes their messages on and brings the answers back.
 *
 * Each message between one of this Mac's agents and a paired Mac's agent is kept here too, as
 * this Mac's own copy (ids namespaced): the receipt of one sent from here, and the delivered copy
 * of an answer, which this Mac's agent then answers by its id like any other message. A paired
 * Mac's agents can only answer what this Mac's agents sent them: they never start a conversation
 * with an agent here (that takes pairing the other way, where this Mac is the paired one).
 */
export interface PairedMail {
  /** Every paired Mac's agents and projects, namespaced and tagged with their machine (Machines.paired). */
  paired(): { agents: Agent[]; projects: Project[] };
  /** Whether this Mac's agents can message that machine's agents now. */
  canMessage(machineId: string): boolean;
  /** That machine's record of the message (its ids), or its error. */
  send(machineId: string, body: RemoteMessageRequest): Promise<PeerMessage>;
  /** A machine's agent's transcript. */
  entries(machineId: string, agentId: string): Promise<Entry[]>;
}

/** Connect the manager with the paired machines, where the server starts and in tests alike. */
/** What linkMachines uses of the machines: Machines here, or podcode-core's (server/rustMachines.ts, ACH-376). */
export type PairedMachines = Pick<Machines, 'paired' | 'canMessage' | 'sendMail' | 'entries' | 'setMail'>;

export function linkMachines(manager: AgentManager, machines: PairedMachines, core?: CoreMail): void {
  // A paired Mac's agents can be mentioned in a message here (ACH-98).
  manager.pairedMentions = () => machines.paired();
  manager.pairedMail = {
    paired: () => machines.paired(),
    canMessage: machineId => machines.canMessage(machineId),
    send: (machineId, body) => machines.sendMail(machineId, body),
    entries: (machineId, agentId) => machines.entries(machineId, agentId),
  };
  // Under "core": "rust" the Mailbox is the Rust core's (ACH-355): mail from a machine goes to it.
  machines.setMail(core ? {
    receive: (machine, message) => core.receive(machine, message),
    status: (machine, message) => core.status(machine, message),
  } : {
    receive: (machine, message) => manager.receivePaired(machine, message),
    status: (machine, message) => manager.pairedStatus(machine, message),
  });
}
