import { splitPeerId, type RemoteSettings, type RemoteSnapshot } from '../shared/remote.ts';
import type { AgentDreams, Conversation, DreamRecord, PeerMessage, ServerEvent, Settings, Snapshot } from '../shared/types.ts';

/**
 * What a paired device may reach (ACH-85, docs/ACH-85-remote-api.md). Every route of the local app
 * is listed here exactly once: in REMOTE_ROUTES, which the remote listener serves with a device
 * token, or in LOCAL_ONLY_ROUTES, which it never registers at all (default deny). A route added
 * to the local app without a line here fails tests/remoteRoutes.test.ts, and until it is listed the
 * remote listener answers it 404.
 *
 * The remote list covers driving agents from another Mac (ACH-D122): agents and their transcripts,
 * sending, queueing and stopping, approvals, terminals, Changes (git status and diff, files), Work,
 * messages and channels. All git behind it runs through readGit (server/work.ts, ALL-N15).
 */
export const REMOTE_ROUTES: readonly string[] = [
  // Agents, status, transcripts and the composer.
  'GET /api/state',
  'GET /api/agents/:id/entries',
  'POST /api/agents/:id/messages',
  'POST /api/agents/:id/attachments',
  'GET /api/agents/:id/attachments/:file',
  'GET /api/agents/:id/browser-shots/:file',
  'POST /api/agents/:id/stop',
  'POST /api/agents/:id/seen',
  'POST /api/agents/:id/new-session',
  // Creating and removing agents and adding a project (ACH-92, ACH-D127, ACH-D128, ACH-D129): each
  // through the remote listener's own narrower handler (server/remoteServer.ts), never the shared one.
  'POST /api/agents',
  'DELETE /api/agents/:id',
  'POST /api/projects',
  // An agent's memory, dreams and soul proposal, read and edited as for a local agent (ACH-100,
  // ACH-D130). Dreams leave out what they learned about the user (remoteDream): user.md stays here.
  'GET /api/agents/:id/memory',
  'PATCH /api/agents/:id/memory/:entryId',
  'DELETE /api/agents/:id/memory/:entryId',
  'GET /api/agents/:id/dreams',
  'POST /api/agents/:id/dream',
  'POST /api/agents/:id/dreams/:dreamId/undo',
  'POST /api/agents/:id/soul-proposal',
  // Every setting a local PATCH changes (REMOTE_AGENT_FIELDS, ACH-93, ACH-D129); the SuperAgent's
  // model, effort and service tier only (REMOTE_SUPER_FIELDS).
  'PATCH /api/agents/:id',
  // Deleting a walkthrough (ACH-93, ACH-D132).
  'DELETE /api/agents/:id/walkthroughs/:wid',
  'GET /api/agents/:id/commands',
  'GET /api/agents/:id/produced',
  'GET /api/agents/:id/walkthroughs',
  'GET /api/agents/:id/walkthroughs/:wid',
  'GET /api/agents/:id/walkthroughs/:wid/markdown',
  'GET /api/agents/:id/walkthroughs/:wid/images/:file',
  'POST /api/approvals/:id',
  // Messages, delegations and channels: the snapshot and feed carry them; the user can stop one or post.
  'POST /api/conversations/:id/stop',
  'GET /api/channels/:id/posts',
  'POST /api/channels/:id/posts',
  'POST /api/channels/:id/attachments',
  'GET /api/channels/:id/attachments/:file',
  'POST /api/channels/:id/seen',
  // Terminals; their bytes go over /ws/terminal/:id.
  'GET /api/terminals',
  'POST /api/terminals',
  'GET /api/terminals/busy',
  'DELETE /api/terminals/:id',
  // Changes: git and files in an agent's workspace or a project.
  'GET /api/git/status',
  'GET /api/git/diff',
  'GET /api/files/tree',
  'GET /api/files/read',
  'GET /api/files/list',
  // Work, read only.
  'GET /api/work',
  'GET /api/work/changes',
  'GET /api/work/diff',
  // Cleaning up worktrees and branches, as locally: only what is on the cleanup list now, and a
  // folder with changes only when confirmed twice (forceFolders) (ACH-93, ACH-D132).
  'POST /api/work/cleanup',
  // Renaming a project, and removing it from the list (its folder stays) (ACH-93, ACH-D128).
  'PATCH /api/projects/:id',
  'DELETE /api/projects/:id',
  // Reading the engines' model lists again, with the engine CLIs on this Mac (ACH-93).
  'POST /api/models/refresh',
  // Removed agents' archive, read only, without the SuperAgent's (ACH-94, ACH-D128).
  'GET /api/archive/agents',
  // Pull requests, read only, with this Mac's GitHub login, and the engines' subscription usage
  // read with their logins: results only, never a credential (ACH-97, ACH-D133).
  'GET /api/github/prs',
  'GET /api/github/prs/detail',
  'GET /api/usage/:engine',
  'POST /api/usage/:engine/refresh',
  // Agents' browser tabs, never the SuperAgent's or the user's own (ACH-96, ACH-D131, ACH-D140).
  'GET /api/browser/tabs',
  // Notes and decisions, read only.
  'GET /api/refs',
  'GET /api/refs/search',
  'GET /api/refs/:id',
];

/** Routes only the remote listener has: the pairing exchange (no token; a pairing code), a token check, the instance proof and the folder picker (ACH-92). */
export const REMOTE_OWN_ROUTES: readonly string[] = [
  'POST /api/remote/pair', 'GET /api/remote/hello', 'POST /api/remote/prove', 'GET /api/remote/folders',
  // A device's agents messaging this Mac's agents, and collecting their answers (ACH-112, ACH-D128).
  'POST /api/remote/messages', 'GET /api/remote/messages/pending', 'POST /api/remote/messages/:id/collected',
];

/** Every other route of the local app, with why it stays on this Mac. */
export const LOCAL_ONLY_ROUTES: Readonly<Record<string, string>> = {
  'GET /api/internal/browser/tabs': 'podcode-core reads main\'s browser tabs under core=rust; the local run key only (ACH-378)',
  'GET /api/internal/paired-mail': 'podcode-core reads the paired machines for mail under core=rust; the local run key only (ACH-375)',
  'POST /api/internal/paired-mail/send': 'podcode-core sends mail to a paired Mac\'s agent under core=rust; the local run key only (ACH-375)',
  'POST /api/internal/work/:operation': 'Rust Work live inputs and cache require the local run key (ACH-353)',
  'POST /api/internal/machines/:operation': "podcode-core's bridge to the desktop app's safeStorage and LAN relays, and paired mail, require the local run key (ACH-376)",
  'POST /api/internal/refs/:operation': 'Rust refs metadata and tool results require the local run key; paired devices never call this bridge (ACH-265)',
  'POST /api/front/check': 'podcode-core asks it, on this Mac, whether a request passes the guards (ACH-266); a paired device never needs it',
  // Required local only (ACH-85).
  'GET /api/remote': 'remote access settings',
  'PATCH /api/remote': 'remote access settings',
  'POST /api/remote/pairing': 'pairing codes: a paired device can never pair others',
  'DELETE /api/remote/pairing': 'pairing codes',
  'GET /api/remote/devices': 'paired devices',
  'GET /api/machines': 'paired machines (ACH-88)',
  'POST /api/machines': 'pairs with another machine (ACH-88)',
  'PATCH /api/machines/:id': 'paired machines (ACH-88)',
  'DELETE /api/machines/:id': 'paired machines (ACH-88)',
  'POST /api/machines/:id/reconnect': 'paired machines (ACH-88)',
  'GET /api/machines/:id/archive': 'a paired machine\'s archive of removed agents, passed on to its GET /api/archive/agents (ACH-94)',
  'GET /api/machines/:id/prs': 'a paired machine\'s Pull requests, passed on to its GET /api/github/prs (ACH-97)',
  'GET /api/machines/:id/prs/detail': 'a paired machine\'s PR detail, passed on to its GET /api/github/prs/detail (ACH-97)',
  'GET /api/machines/:id/usage/:engine': 'a paired machine\'s engine usage, passed on to its GET /api/usage/:engine (ACH-97)',
  'POST /api/machines/:id/usage/:engine/refresh': 'a paired machine\'s engine usage, read again (ACH-97)',
  'GET /api/machines/:id/folders': 'a paired machine\'s folder picker, passed on to its GET /api/remote/folders (ACH-92)',
  'GET /api/remote/local-network': 'probes this machine\'s Local Network permission (ACH-D124)',
  'DELETE /api/remote/devices/:id': 'revoke',
  'GET /login': 'the local sign-in code',
  'GET /browser-auth-sw.js': 'origin-scoped local browser authentication worker',
  'POST /api/auth/socket-ticket': 'local browser session socket credentials',
  'GET /api/storage': 'storage settings',
  'GET /api/internal/storage/source': 'local core bridge: storage inputs and cleanup generation (ACH-305)',
  'POST /api/storage/refresh': 'storage settings',
  'POST /api/storage/reveal': 'desktop only: opens Finder',
  'GET /api/storage/cleanup/candidates': 'storage cleanup',
  'POST /api/storage/cleanup': 'storage cleanup: deletes',
  'POST /api/storage/backups/empty': 'storage cleanup: deletes',
  // Agents' own credentials and scripts on this Mac.
  'GET /api/health': 'scripts on this machine',
  'POST /api/update/local': 'this Mac\'s own app: rebuilds and restarts it (ACH-239)',
  'GET /api/update/local': 'this Mac\'s own app update (ACH-239)',
  'POST /api/comms': 'agents\' tool calls, with their own tokens',
  'POST /api/push-guard/redeem': 'the git push guard in agents\' shells',
  'POST /api/push-guard/check': 'the git push guard in agents\' shells',
  // Disk and settings.
  'GET /api/fs': 'lists any folder on disk',
  'POST /api/fs/mkdir': 'creates folders anywhere',
  'PATCH /api/settings': 'app settings, autonomy and cost caps',
  // Channels: on this Mac for now.
  'POST /api/channels': 'creates channels',
  'PATCH /api/channels/:id': 'changes channel members',
  'DELETE /api/channels/:id': 'removes channels',
  // Dream stats across all agents, the profile and the SuperAgent: the user on this Mac.
  'GET /api/dream-stats': 'dreaming stats across every agent here',
  'GET /api/profile': 'user.md',
  'POST /api/profile': 'user.md',
  'PATCH /api/profile/:entryId': 'user.md',
  'DELETE /api/profile/:entryId': 'user.md',
  'POST /api/profile/proposals/:proposalId': 'user.md',
  'GET /api/super': 'the SuperAgent',
  'POST /api/super': 'sets up the SuperAgent',
  'POST /api/super/asks/:askId': 'answers the SuperAgent as the user',
  'PATCH /api/projects/:id/lead': 'a project\'s lead: the user\'s pick, on this machine only (ACH-138, ALL-D18)',
  'POST /api/super/issues': 'issues',
  'PATCH /api/super/issues/:issueId': 'issues',
  'DELETE /api/super/issues/:issueId': 'issues',
  'POST /api/super/issues/:issueId/move': 'issues',
  'POST /api/super/issues/:issueId/retry': 'issues (the Board\'s row actions, ACH-133)',
  'POST /api/super/issues/:issueId/release': 'issues (the Board\'s row actions, ACH-133)',
  'POST /api/super/issues/:issueId/cancel': 'issues (the Board\'s row actions, ACH-133)',
  'POST /api/super/goals': 'issues (old name)',
  'PATCH /api/super/goals/:issueId': 'issues (old name)',
  'DELETE /api/super/goals/:issueId': 'issues (old name)',
  'POST /api/super/goals/:issueId/move': 'issues (old name)',
  'POST /api/super/routines': 'scheduled routines',
  'PATCH /api/super/routines/:routineId': 'scheduled routines',
  'DELETE /api/super/routines/:routineId': 'scheduled routines',
  'POST /api/super/log/:actionId/undo': 'undoes SuperAgent actions',
  'GET /api/refs/:id/issues': 'issue keys and titles (the SuperAgent\'s issues)',
  'GET /api/notes/:id/issues': 'issue keys and titles (the SuperAgent\'s issues)',
  'GET /api/issues/:issueId/decisions': 'the SuperAgent\'s issues',
};

/** WebSocket paths: the event feed, terminals and agents' browser tabs (ACH-96); the desktop app's browser bridge never. */
export const REMOTE_SOCKETS: readonly string[] = ['/ws', '/ws/terminal/:id', '/ws/browser/:tabId'];
export const LOCAL_ONLY_SOCKETS: readonly string[] = ['/browser-bridge'];

/**
 * Feed events a remote socket receives after its first snapshot (which is sent on its own, as
 * remoteSnapshot). A new event type stays off remote sockets until it is listed. Left out: the
 * SuperAgent's state ('super'), app settings ('settings'), the profile, build events, and any later
 * full 'snapshot' (Kai, ACH-85 review). An agent's memory, dreams and soul proposal go out since
 * ACH-100 (ACH-D130), dreams without what they learned about the user (remoteDream).
 */
export const REMOTE_EVENTS: ReadonlySet<ServerEvent['type']> = new Set<ServerEvent['type']>([
  'agent', 'agentRemoved', 'project', 'projectRemoved', 'entry', 'message', 'conversation',
  'channel', 'channelRemoved', 'post', 'approval', 'approvalResolved', 'terminals', 'models', 'refs',
  'memory', 'dream', 'soulProposal',
  // ACH-96: only ever sent filtered (remoteBrowserTabs), and only to paired devices (Hub.broadcastRemote).
  'browserTabs',
]);

/**
 * A dream as a paired device sees it: without `profile`, what it learned about the user for
 * user.md. The profile stays on this Mac (ACH-85); ACH-D130 opens an agent's memory, dreams and
 * soul, not user.md.
 */
export function remoteDream(dream: DreamRecord): DreamRecord {
  const { profile: _profile, ...rest } = dream;
  return rest;
}

export function remoteDreams(view: AgentDreams): AgentDreams {
  return { ...view, dreams: view.dreams.map(remoteDream) };
}

/** Settings without the SuperAgent's (every key that starts with `super`). */
export function remoteSettings(settings: Settings): RemoteSettings {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => !key.startsWith('super'))) as RemoteSettings;
}

/**
 * Mail between this Mac's agents and another paired device's agents is not this device's to see
 * (ACH-112): a message to or from an agent on a device other than `deviceId`, or a conversation
 * one started. With no device, no such mail at all.
 */
function otherDevice(id: string, deviceId: string | null): boolean {
  const peer = splitPeerId(id);
  return peer !== null && peer.deviceId !== deviceId;
}
export const messageFor = (message: PeerMessage, deviceId: string | null): boolean => !otherDevice(message.fromAgentId, deviceId) && !otherDevice(message.toAgentId, deviceId);
export const conversationFor = (conversation: Conversation, deviceId: string | null): boolean => !otherDevice(conversation.startedBy, deviceId);

/** The snapshot for a paired device: no profile, no SuperAgent state or settings, no other device's mail; home stays. */
export function remoteSnapshot(snapshot: Snapshot, deviceId: string | null = null): RemoteSnapshot {
  const { profile: _profile, super: _super, settings, messages, conversations, ...rest } = snapshot;
  return {
    ...rest,
    messages: messages.filter(m => messageFor(m, deviceId)),
    conversations: conversations.filter(c => conversationFor(c, deviceId)),
    settings: remoteSettings(settings),
  };
}

/** What a remote socket gets of a feed event: the event when it is listed (a dream without its profile part, not another device's mail), else nothing. */
export function remoteEvent(event: ServerEvent, deviceId: string | null = null): ServerEvent | null {
  if (!REMOTE_EVENTS.has(event.type)) return null;
  if (event.type === 'message' && !messageFor(event.message, deviceId)) return null;
  if (event.type === 'conversation' && !conversationFor(event.conversation, deviceId)) return null;
  return event.type === 'dream' ? { ...event, dream: remoteDream(event.dream) } : event;
}

export function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

const remote = new Set(REMOTE_ROUTES);
export function isRemoteRoute(method: string, path: string): boolean {
  return remote.has(routeKey(method, path));
}
