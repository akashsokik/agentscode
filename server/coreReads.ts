import type { Agent, PeerMessage, Project, Snapshot, SuperIssue } from '../shared/types.ts';
import { callCore, CoreUnavailable, type CoreClientOptions } from './coreClient.ts';

// The core state the TypeScript lane reads (ACH-355, ACH-365): the remote listener's agent checks and
// paired mail, and the Work bridge's projects, agents and mail (ACH-353).
// - Under "core": "ts" it is this server's own live state (ownReads), exactly as before.
// - Under "core": "rust" this server's Store is a copy read at boot that goes stale once the Rust core
//   writes, so it is read through the core instead (rustReads): GET /api/state on the front door with
//   the user's key, answered by the core itself (`x-podcode-core: rust`), and the whole mail from GET
//   /api/core/messages (the snapshot has the last 500 only, ACH-410). A route calls load() first;
//   when the core cannot answer (a 503, no marker, no answer) load() throws CoreUnavailable and the
//   route answers 503: it never serves the stale copy.

export interface CoreView {
  /** The snapshot a window gets (GET /api/state): what a paired device's state and greeting show. */
  snapshot(): Snapshot;
  agents(): Agent[];
  projects(): Project[];
  issues(): SuperIssue[];
  /**
   * The mail: every message when the read asked for it (`load({ mail: true })`, which the Work rows
   * need), else the snapshot's last 500.
   */
  messages(): PeerMessage[];
}

export interface CoreReads extends CoreView {
  /**
   * The whole mail of the newest read that asked for it (`load({ mail: true })`), kept apart from the
   * view a later read replaces (ACH-422): Work reads it after its git awaits, while a tab's read without
   * the mail may land in between. Under core=ts this server's own mail.
   */
  mail(): PeerMessage[];
  /**
   * The core state now. Under core=rust a fresh read through the core, which the sync reads above then
   * give until the next load; under core=ts this server's own, at once. Throws CoreUnavailable (503).
   */
  load(options?: { mail?: boolean }): Promise<CoreView>;
}

/** core=ts: this server's own live state. */
export function ownReads(view: CoreView): CoreReads {
  return {
    snapshot: () => view.snapshot(),
    agents: () => view.agents(),
    projects: () => view.projects(),
    issues: () => view.issues(),
    messages: () => view.messages(),
    mail: () => view.messages(),
    load: async () => view,
  };
}

/** What GET /api/state must carry for a read (the agents, projects and messages, and the SuperAgent's issues), with the whole mail. */
function viewOf(state: unknown, mail?: unknown): CoreView {
  const s = state as { agents?: unknown; projects?: unknown; messages?: unknown; super?: { issues?: unknown } } | null;
  if (!s || !Array.isArray(s.agents) || !Array.isArray(s.projects) || !Array.isArray(s.messages) || !Array.isArray(s.super?.issues)) {
    throw new CoreUnavailable('The Rust core\'s GET /api/state did not carry the agents, projects, messages and issues.');
  }
  const agents = s.agents as Agent[];
  const projects = s.projects as Project[];
  if (mail !== undefined && !Array.isArray(mail)) throw new CoreUnavailable('The Rust core\'s GET /api/core/messages did not carry the mail.');
  const messages = (mail ?? s.messages) as PeerMessage[];
  const issues = s.super!.issues as SuperIssue[];
  const snapshot = state as Snapshot;
  return { snapshot: () => snapshot, agents: () => agents, projects: () => projects, issues: () => issues, messages: () => messages };
}

/**
 * core=rust: the state read through the core. Before the first load the sync reads throw
 * CoreUnavailable rather than give the boot copy.
 */
export function rustReads(options: CoreClientOptions): CoreReads {
  let last: CoreView | null = null;
  let lastMail: PeerMessage[] | null = null;
  const current = (): CoreView => {
    if (!last) throw new CoreUnavailable('The core state has not been read from the Rust core yet.');
    return last;
  };
  return {
    snapshot: () => current().snapshot(),
    agents: () => current().agents(),
    projects: () => current().projects(),
    issues: () => current().issues(),
    messages: () => current().messages(),
    mail: () => {
      if (!lastMail) throw new CoreUnavailable('The mail has not been read from the Rust core yet.');
      return lastMail;
    },
    async load(read = {}) {
      let state: unknown;
      let mail: unknown;
      try {
        // The whole mail only for a read that needs it (ACH-415): the snapshot has the last 500.
        [state, mail] = await Promise.all([callCore(options, 'GET', '/api/state'), read.mail ? callCore(options, 'GET', '/api/core/messages') : undefined]);
      } catch (err) {
        // Any refusal of a read (a 401 too) is the core not answering it: 503, never the stale copy.
        if (err instanceof CoreUnavailable) throw err;
        throw new CoreUnavailable(`The Rust core refused a read: ${(err as Error).message}`);
      }
      const view = viewOf(state, mail);
      last = view;
      if (read.mail) lastMail = view.messages();
      return view;
    },
  };
}
