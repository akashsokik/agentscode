import type { Agent, Project, SuperIssue } from '../shared/types.ts';

// The core state the TypeScript lane reads (ACH-355): the remote listener's agent checks and paired
// mail, today. Under "core": "ts" it is this server's own live state. Under "core": "rust" it is the
// copy the Store and SuperStore read at boot: never written here, so it goes stale once the Rust core
// writes (old agents and issues). That is acceptable only while core=rust runs in tests; reading
// through the core's GET routes (/api/state and the super routes, ACH-345) is a requirement of the
// flip (ACH-350), and changes only what implements this interface, not its callers.

export interface CoreReads {
  agents(): Agent[];
  projects(): Project[];
  issues(): SuperIssue[];
}
