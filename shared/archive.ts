// A removed agent's archive entry (server/agentArchive.ts): GET /api/archive/agents on this Mac, and
// GET /api/machines/:id/archive for a paired Mac's (ACH-94), whose entries are namespaced and tagged
// with the machine like its agents.

import type { MachineRef } from './machines.ts';

export interface ArchivedWorktree {
  /** Where it is now, relative to the archived folder. */
  path: string;
  /** The repository it belongs to (its main working tree), when known. */
  repo: string | null;
  branch: string | null;
  /** It had uncommitted changes or untracked files when it was archived. */
  dirty: boolean;
  /** repaired: still a working checkout; unregistered: its registration removed, files kept; failed: see error. */
  action: 'repaired' | 'unregistered' | 'failed';
  error?: string;
}

/** One of the agent's other folders (its attachments), moved in after its home. */
export interface ArchivedExtra {
  name: string;
  /** Where it is now, relative to the archived folder (under .archive-extras/), or where it stayed when the move failed. */
  path: string;
  /** moved: in the archive; failed: left where it was, see error. */
  action: 'moved' | 'failed';
  error?: string;
}

export interface ArchivedAgent {
  id: string;
  name: string;
  role: string;
  engine: string;
  projectId: string | null;
  archivedAt: string;
  /** The archived folder, absolute. */
  dir: string;
  worktrees: ArchivedWorktree[];
  /** Absent in archives made before extras were recorded. */
  extras?: ArchivedExtra[];
  /** Set when the transcript could not be copied in; the live transcript is then kept. */
  transcriptError?: string;
  /** The agent had no home folder: the archive holds only its transcript and extras. */
  noHome?: boolean;
  /** Set when .archived.json could not be written (the folder is then not listed); the live transcript is kept. Never saved in the file. */
  metaError?: string;
  /** The paired Mac it was removed on, for one listed from there (ACH-94); its id and projectId are then namespaced. */
  machine?: MachineRef;
}
