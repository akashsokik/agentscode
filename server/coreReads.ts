import type { Agent, PeerMessage, Project, SuperIssue } from '../shared/types.ts';
import { callCore, CoreUnavailable, type CoreClientOptions } from './coreClient.ts';

// The core state the TypeScript lane reads (ACH-355, ACH-365): the remote listener's agent checks and
// paired mail, and the Work bridge's projects, agents and mail (ACH-353).
// - Under "core": "ts" it is this server's own live state (ownReads), exactly as before.
// - Under "core": "rust" this server's Store is a copy read at boot that goes stale once the Rust core
//   writes, so it is read through the core instead (rustReads): GET /api/state on the front door with
//   the user's key, answered by the core itself (`x-podcode-core: rust`). A route calls load() first;
//   when the core cannot answer (a 503, no marker, no answer) load() throws CoreUnavailable and the
//   route answers 503: it never serves the stale copy.

export interface CoreView {
  agents(): Agent[];
  projects(): Project[];
  issues(): SuperIssue[];
  messages(): PeerMessage[];
}

export interface CoreReads extends CoreView {
  /**
   * The core state now. Under core=rust a fresh read through the core, which the sync reads above then
   * give until the next load; under core=ts this server's own, at once. Throws CoreUnavailable (503).
   */
  load(): Promise<CoreView>;
}

/** core=ts: this server's own live state. */
export function ownReads(view: CoreView): CoreReads {
  return {
    agents: () => view.agents(),
    projects: () => view.projects(),
    issues: () => view.issues(),
    messages: () => view.messages(),
    load: async () => view,
  };
}

/** What GET /api/state must carry for a read: the agents, projects and messages, and the SuperAgent's issues. */
function viewOf(state: unknown): CoreView {
  const s = state as { agents?: unknown; projects?: unknown; messages?: unknown; super?: { issues?: unknown } } | null;
  if (!s || !Array.isArray(s.agents) || !Array.isArray(s.projects) || !Array.isArray(s.messages) || !Array.isArray(s.super?.issues)) {
    throw new CoreUnavailable('The Rust core\'s GET /api/state did not carry the agents, projects, messages and issues.');
  }
  const agents = s.agents as Agent[];
  const projects = s.projects as Project[];
  const messages = s.messages as PeerMessage[];
  const issues = s.super!.issues as SuperIssue[];
  return { agents: () => agents, projects: () => projects, issues: () => issues, messages: () => messages };
}

/**
 * core=rust: the state read through the core. Before the first load the sync reads throw
 * CoreUnavailable rather than give the boot copy.
 */
export function rustReads(options: CoreClientOptions): CoreReads {
  let last: CoreView | null = null;
  const current = (): CoreView => {
    if (!last) throw new CoreUnavailable('The core state has not been read from the Rust core yet.');
    return last;
  };
  return {
    agents: () => current().agents(),
    projects: () => current().projects(),
    issues: () => current().issues(),
    messages: () => current().messages(),
    async load() {
      let state: unknown;
      try {
        state = await callCore(options, 'GET', '/api/state');
      } catch (err) {
        // Any refusal of a read (a 401 too) is the core not answering it: 503, never the stale copy.
        if (err instanceof CoreUnavailable) throw err;
        throw new CoreUnavailable(`The Rust core refused GET /api/state: ${(err as Error).message}`);
      }
      const view = viewOf(state);
      last = view;
      return view;
    },
  };
}
