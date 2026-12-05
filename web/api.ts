import type { StorageCleanupCandidate, StorageCleanupResult } from '../shared/storageCleanup.ts';
import type { StorageSnapshot } from '../shared/storage.ts';
import type {
  Agent,
  AgentPatch,
  ApprovalDecision,
  Channel,
  ChannelInput,
  ChannelPost,
  Conversation,
  CreateAgentRequest,
  DirListing,
  EngineKind,
  EngineModels,
  EngineUsage,
  Entry,
  FileContent,
  FileDiff,
  GitStatus,
  ImageAttachment,
  AgentDreams,
  DreamRecord,
  DreamStatsReport,
  MemoryEntry,
  MemoryPatch,
  Project,
  Settings,
  Snapshot,
  TerminalInfo,
  IssuePriority,
  IssueRelationType,
  IssueStatus,
  RoutineSchedule,
  SuperState,
  TreeListing,
  UserProfile,
  Walkthrough,
  WalkthroughSummary,
  WorktreeCleanup,
} from '../shared/types.ts';
import type { ComposerCommand, ProjectFileList } from '../shared/composer.ts';
import type { MentionHint } from '../shared/mentions.ts';
import type { LocalNetworkStatus, RemoteFolderListing, RemotePairing, RemoteStatus } from '../shared/remote.ts';
import type { AddMachineRequest, MachineAddProjectRequest, MachineView } from '../shared/machines.ts';
import type { RefDetail, RefSearchHit, RefsIndex } from '../shared/refs.ts';
import type { PrDetail, PrPageData } from '../shared/prs.ts';
import type { CleanupRequest, CleanupResult, WorkChanges, WorkDiff, WorkTarget, WorkView } from '../shared/work.ts';
import type { EntriesAnswer } from './transcriptResume.ts';
import type { LocalUpdateStatus } from '../shared/updates.ts';

/**
 * Where files and git commands run: an agent's workspace, or a project folder, or (git only) a checkout
 * Work lists in a project, by its folder (ACH-80).
 */
export type Root = { agent: string } | { project: string; folder?: string };

export class ApiError extends Error {
  status: number;
  /** The server's machine-readable reason, when it gives one (`address-refused`). */
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, (data as { error?: string }).error ?? `Request failed (${response.status}).`, (data as { code?: string }).code);
  return data as T;
}

/** Where an attached image can be loaded from. */
export function attachmentUrl(agentId: string, image: Pick<ImageAttachment, 'id'>): string {
  return `/api/agents/${agentId}/attachments/${image.id}`;
}

/** A walkthrough's image, and its markdown. */
export function walkthroughImageUrl(agentId: string, walkthroughId: string, file: string): string {
  return `/api/agents/${agentId}/walkthroughs/${walkthroughId}/images/${file}`;
}
export function walkthroughMarkdownUrl(agentId: string, walkthroughId: string): string {
  return `/api/agents/${agentId}/walkthroughs/${walkthroughId}/markdown`;
}

/** Where an image attached to a channel post can be loaded from. */
export function channelAttachmentUrl(channelId: string, image: Pick<ImageAttachment, 'id'>): string {
  return `/api/channels/${channelId}/attachments/${image.id}`;
}

/** Upload one image's bytes; the server reads the type from them. */
async function upload(url: string, image: Blob, name: string, signal?: AbortSignal): Promise<ImageAttachment> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) },
    body: image,
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, (data as { error?: string }).error ?? `Upload failed (${response.status}).`);
  return data as ImageAttachment;
}

/** What a message names its images by. */
function imageRefs(images?: ImageAttachment[]) {
  return images?.length ? images.map(i => ({ id: i.id, name: i.name })) : undefined;
}

function rootQuery(root: Root, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({ ...('agent' in root ? { agent: root.agent } : { project: root.project, ...(root.folder ? { folder: root.folder } : {}) }), ...extra });
  return params.toString();
}

export const api = {
  storageCandidates: () => request<{ candidates: StorageCleanupCandidate[] }>('GET', '/api/storage/cleanup/candidates'),
  cleanupStorage: (ids: string[]) => request<StorageCleanupResult>('POST', '/api/storage/cleanup', { ids }),
  emptyStorageBackups: () => request<{ freedBytes: number }>('POST', '/api/storage/backups/empty', { confirm: true }),
  storage: (refresh = false) => request<StorageSnapshot>('GET', `/api/storage${refresh ? '?refresh=true' : ''}`),
  revealStorage: (body: { agentId: string } | { target: 'data' | 'backups' }) => request<{ opened: boolean }>('POST', '/api/storage/reveal', body),
  state: () => request<Snapshot>('GET', '/api/state'),
  refs: () => request<RefsIndex>('GET', '/api/refs'),
  /** The Pull requests page (read only); `fresh` reads GitHub again instead of the minute-long cache. */
  prs: (fresh = false) => request<PrPageData>('GET', `/api/github/prs${fresh ? '?refresh=1' : ''}`),
  prDetail: (repo: string, number: number, fresh = false) => request<PrDetail>('GET', `/api/github/prs/detail?repo=${encodeURIComponent(repo)}&number=${number}${fresh ? '&refresh=1' : ''}`),
  /** A paired Mac's Pull requests, read with its GitHub login, for its projects (ACH-97, its `prs`). */
  machinePrs: (id: string, fresh = false) => request<PrPageData>('GET', `/api/machines/${encodeURIComponent(id)}/prs${fresh ? '?refresh=1' : ''}`),
  machinePrDetail: (id: string, repo: string, number: number, fresh = false) => request<PrDetail>('GET', `/api/machines/${encodeURIComponent(id)}/prs/detail?repo=${encodeURIComponent(repo)}&number=${number}${fresh ? '&refresh=1' : ''}`),
  /** This Mac's projects' Work, or one project's: a paired Mac's by its namespaced id goes to that Mac (ACH-93). */
  work: (fresh = false, project?: string) => request<WorkView>('GET', `/api/work${fresh || project ? `?${new URLSearchParams({ ...(fresh ? { fresh: '1' } : {}), ...(project ? { project } : {}) })}` : ''}`),
  workCleanup: (body: CleanupRequest) => request<CleanupResult>('POST', '/api/work/cleanup', body),
  workChanges: (project: string, target: WorkTarget) => request<WorkChanges>('GET', `/api/work/changes?${new URLSearchParams({ project, ...target })}`),
  workDiff: (project: string, target: WorkTarget, path: string) => request<WorkDiff>('GET', `/api/work/diff?${new URLSearchParams({ project, ...target, path })}`),
  ref: (id: string) => request<RefDetail>('GET', `/api/refs/${encodeURIComponent(id)}`),
  /** The issues a decision is cited for (server/issueLinks.ts): key and title, newest link first. */
  decisionIssues: (id: string) => request<{ id: string; issues: { issueId: string; key: string; title: string }[] }>('GET', `/api/refs/${encodeURIComponent(id)}/issues`),
  searchRefs: (q: string, code?: string) => request<{ hits: RefSearchHit[] }>('GET', `/api/refs/search?q=${encodeURIComponent(q)}${code ? `&code=${encodeURIComponent(code)}` : ''}`),

  /** With `machineId`, the agent is made on that paired Mac, with its projects' namespaced ids (ACH-92). */
  createAgent: (input: CreateAgentRequest & { machineId?: string }) => request<Agent>('POST', '/api/agents', input),
  updateAgent: (id: string, patch: AgentPatch) => request<Agent>('PATCH', `/api/agents/${id}`, patch),
  removeAgent: (id: string, worktree: WorktreeCleanup = 'keep') => request<void>('DELETE', `/api/agents/${id}?worktree=${worktree}`),
  entries: (id: string) => request<Entry[]>('GET', `/api/agents/${id}/entries`),
  /** "Update to X" on a local build (ACH-239): the restart slot builds and installs the newest local main. */
  localUpdate: (version: string | undefined) => request<LocalUpdateStatus>('POST', '/api/update/local', { version }),
  localUpdateStatus: (version: string | undefined) => request<LocalUpdateStatus>('GET', `/api/update/local${version ? `?${new URLSearchParams({ version })}` : ''}`),
  /** From one entry on (ACH-238); an older server or a paired Mac's may answer with the whole list. */
  entriesFrom: (id: string, from: string) => request<EntriesAnswer>('GET', `/api/agents/${id}/entries?${new URLSearchParams({ from })}`),
  /**
   * `mentionHints`: which agent or project the user picked where two share a name. Composers send
   * through the outbox (web/sendQueue.ts), which passes `sendId`: the message's own id, said back
   * as `id` by a server that took it (ACH-228).
   */
  send: (id: string, text: string, images?: ImageAttachment[], mentionHints?: MentionHint[], sendId?: string, signal?: AbortSignal) =>
    request<{ ok: true; id?: string }>('POST', `/api/agents/${id}/messages`, { text, images: imageRefs(images), ...(mentionHints?.length ? { mentionHints } : {}), ...(sendId ? { sendId } : {}) }, signal),
  /** Upload one image for the agent's next message. */
  attach: (id: string, image: Blob, name: string, signal?: AbortSignal) => upload(`/api/agents/${id}/attachments`, image, name, signal),
  stop: (id: string) => request<{ ok: true }>('POST', `/api/agents/${id}/stop`),
  seen: (id: string) => request<{ ok: true }>('POST', `/api/agents/${id}/seen`),
  newSession: (id: string) => request<{ ok: true }>('POST', `/api/agents/${id}/new-session`),
  /** The skills and commands the agent's engine can run, for the composer's `/` picker. */
  commands: (id: string) => request<ComposerCommand[]>('GET', `/api/agents/${id}/commands`),
  /** What the agent remembered, oldest first. Changes also arrive as `memory` events. */
  memory: (id: string) => request<MemoryEntry[]>('GET', `/api/agents/${id}/memory`),
  /** Rewrite one memory entry; returns the updated entry. */
  updateMemory: (id: string, entryId: string, patch: MemoryPatch) => request<MemoryEntry>('PATCH', `/api/agents/${id}/memory/${entryId}`, patch),
  forgetMemory: (id: string, entryId: string) => request<void>('DELETE', `/api/agents/${id}/memory/${entryId}`),
  /** The agent's dreams (newest first), its dreaming stats and any soul proposal waiting. */
  dreams: (id: string) => request<AgentDreams>('GET', `/api/agents/${id}/dreams`),
  /** Dream now. Returns once the dream has started; its record arrives as a `dream` event. 409 when busy, locked or off. */
  dreamNow: (id: string) => request<{ ok: true }>('POST', `/api/agents/${id}/dream`),
  /** Undo the latest dream: memory goes back to how it was before. Returns the updated record. */
  undoDream: (id: string, dreamId: string) => request<DreamRecord>('POST', `/api/agents/${id}/dreams/${dreamId}/undo`),
  /** Accept or reject the soul proposal waiting for the agent. */
  soulProposal: (id: string, action: 'accept' | 'reject') => request<{ ok: true }>('POST', `/api/agents/${id}/soul-proposal`, { action }),
  /** What PodCode knows about the user (user.md), shared by every agent. Changes also arrive as `profile` events. */
  addProfile: (patch: MemoryPatch) => request<UserProfile>('POST', '/api/profile', patch),
  updateProfile: (entryId: string, patch: MemoryPatch) => request<UserProfile>('PATCH', `/api/profile/${entryId}`, patch),
  forgetProfile: (entryId: string) => request<UserProfile>('DELETE', `/api/profile/${entryId}`),
  /** Accept (add to user.md) or reject a proposal about the user. */
  decideProfile: (proposalId: string, action: 'accept' | 'reject') => request<UserProfile>('POST', `/api/profile/proposals/${proposalId}`, { action }),
  /** Set up the SuperAgent (409 when there is one). Changes also arrive as `super` events. */
  createSuper: () => request<Agent>('POST', '/api/super', {}),
  /** The SuperAgent's whole view with its version: for a window that missed a `superPatch` (ACH-257). */
  superView: () => request<SuperState>('GET', '/api/super'),
  /** Answer one of its questions with a choice or your own words, or put it aside. */
  answerSuper: (askId: string, body: { answer: string } | { dismiss: true }) => request<SuperState>('POST', `/api/super/asks/${askId}`, body),
  /** The issues backlog: add, change, remove and reorder (0 first). Changes also arrive as `super` events. */
  addIssue: (body: { text: string; projectId: string | null; status?: IssueStatus }) => request<SuperState>('POST', '/api/super/issues', body),
  updateIssue: (issueId: string, body: { text?: string; title?: string; projectId?: string | null; status?: IssueStatus; priority?: IssuePriority; dueDate?: string | null; labels?: string[]; assignee?: string | null; parentId?: string | null; relations?: { type: IssueRelationType; issueId: string }[]; comment?: string }) => request<SuperState>('PATCH', `/api/super/issues/${issueId}`, body),
  removeIssue: (issueId: string) => request<SuperState>('DELETE', `/api/super/issues/${issueId}`),
  moveIssue: (issueId: string, to: number) => request<SuperState>('POST', `/api/super/issues/${issueId}/move`, { to }),
  /** Retry, release or cancel an issue's work (ACH-133, ACH-134): offered only when the snapshot's `super.issueActions` lists it (web/issues/boardOverview.ts). */
  issueAction: (issueId: string, action: 'retry' | 'release' | 'cancel') => request<SuperState>('POST', `/api/super/issues/${issueId}/${action}`, {}),
  /** Scheduled routines: add (on at once), change, confirm a proposal, turn on or off, remove. */
  addRoutine: (body: { name: string; instruction: string; projectId: string | null; schedule: RoutineSchedule }) => request<SuperState>('POST', '/api/super/routines', body),
  updateRoutine: (routineId: string, body: { name?: string; instruction?: string; projectId?: string | null; schedule?: RoutineSchedule; enabled?: boolean; confirm?: true }) => request<SuperState>('PATCH', `/api/super/routines/${routineId}`, body),
  removeRoutine: (routineId: string) => request<SuperState>('DELETE', `/api/super/routines/${routineId}`),
  /** Take back one of its decisions. */
  undoSuper: (actionId: string) => request<SuperState>('POST', `/api/super/log/${actionId}/undo`),
  /** The agent's walkthroughs, newest first. */
  walkthroughs: (id: string) => request<WalkthroughSummary[]>('GET', `/api/agents/${id}/walkthroughs`),
  walkthrough: (id: string, walkthroughId: string) => request<Walkthrough>('GET', `/api/agents/${id}/walkthroughs/${walkthroughId}`),
  deleteWalkthrough: (id: string, walkthroughId: string) => request<void>('DELETE', `/api/agents/${id}/walkthroughs/${walkthroughId}`),
  /** Dreaming stats for each agent, and for agents with dreaming on and off as groups. */
  dreamStats: () => request<DreamStatsReport>('GET', '/api/dream-stats'),

  resolveApproval: (id: string, decision: ApprovalDecision) => request<{ ok: true }>('POST', `/api/approvals/${id}`, decision),
  stopConversation: (id: string) => request<Conversation>('POST', `/api/conversations/${id}/stop`),

  createChannel: (input: ChannelInput) => request<Channel>('POST', '/api/channels', input),
  updateChannel: (id: string, input: ChannelInput) => request<Channel>('PATCH', `/api/channels/${id}`, input),
  removeChannel: (id: string) => request<void>('DELETE', `/api/channels/${id}`),
  channelPosts: (id: string) => request<ChannelPost[]>('GET', `/api/channels/${id}/posts`),
  /** `threadId` posts into the thread under that top-level post. `sendId`: the post's own id (ACH-228), as for send. */
  post: (id: string, text: string, mentions: string[], threadId?: string, images?: ImageAttachment[], mentionHints?: MentionHint[], sendId?: string, signal?: AbortSignal) =>
    request<ChannelPost>('POST', `/api/channels/${id}/posts`, { text, mentions, threadId, images: imageRefs(images), ...(mentionHints?.length ? { mentionHints } : {}), ...(sendId ? { sendId } : {}) }, signal),
  /** Upload one image for the user's next post in the channel. */
  attachToChannel: (id: string, image: Blob, name: string, signal?: AbortSignal) => upload(`/api/channels/${id}/attachments`, image, name, signal),
  channelSeen: (id: string) => request<{ ok: true }>('POST', `/api/channels/${id}/seen`),

  /** With `machineId`, a folder that already exists in that paired Mac's home (ACH-92); it is never created there. */
  addProject: (input: { path: string; name?: string; create?: boolean } | MachineAddProjectRequest) => request<Project>('POST', '/api/projects', input),
  renameProject: (id: string, name: string) => request<Project>('PATCH', `/api/projects/${id}`, { name }),
  removeProject: (id: string) => request<void>('DELETE', `/api/projects/${id}`),
  /** The user picks a project's lead, or clears it with null (ACH-138, ALL-D18). */
  setProjectLead: (id: string, leadId: string | null) => request<Project>('PATCH', `/api/projects/${id}/lead`, { leadId }),

  tree: (root: Root, path = '') => request<TreeListing>('GET', `/api/files/tree?${rootQuery(root, { path })}`),
  readFile: (root: Root, path: string) => request<FileContent>('GET', `/api/files/read?${rootQuery(root, { path })}`),
  /** Every file in the workspace (git's view of it when it is a repository), for the `@` picker. */
  projectFiles: (root: Root) => request<ProjectFileList>('GET', `/api/files/list?${rootQuery(root)}`),
  gitStatus: (root: Root) => request<GitStatus>('GET', `/api/git/status?${rootQuery(root)}`),
  gitDiff: (root: Root, path: string) => request<FileDiff>('GET', `/api/git/diff?${rootQuery(root, { path })}`),

  listDirs: (path: string, hidden = false) => request<DirListing>('GET', `/api/fs?${new URLSearchParams({ path, hidden: hidden ? '1' : '0' })}`),
  mkdir: (path: string) => request<{ path: string }>('POST', '/api/fs/mkdir', { path }),

  /**
   * A shell in the project's folder; `cols` and `rows` start it at about its size. `from` splits
   * that terminal: the new shell starts in the folder the other one is in now.
   */
  createTerminal: (projectId: string, size?: { cols: number; rows: number }, from?: string) => request<TerminalInfo>('POST', '/api/terminals', { projectId, ...size, from }),
  /** Of these terminals, the ones running a program, with its name. */
  terminalsBusy: (ids: string[]) => request<Record<string, string>>('GET', `/api/terminals/busy?${new URLSearchParams({ ids: ids.join(',') })}`),
  closeTerminal: (id: string) => request<void>('DELETE', `/api/terminals/${id}`),

  /** This Mac's model lists, or with `machineId` a paired Mac's (ACH-93, its `models:refresh`); its lists arrive with its machine. */
  refreshModels: (machineId?: string) => request<Record<EngineKind, EngineModels>>('POST', '/api/models/refresh', machineId ? { machineId } : undefined),
  usage: (engine: EngineKind) => request<EngineUsage>('GET', `/api/usage/${engine}`),
  refreshUsage: (engine: EngineKind) => request<EngineUsage>('POST', `/api/usage/${engine}/refresh`),
  /** A paired Mac's usage for one of its engines, read with that Mac's logins (ACH-97, its `usage`). */
  machineUsage: (id: string, engine: EngineKind) => request<EngineUsage>('GET', `/api/machines/${encodeURIComponent(id)}/usage/${engine}`),
  refreshMachineUsage: (id: string, engine: EngineKind) => request<EngineUsage>('POST', `/api/machines/${encodeURIComponent(id)}/usage/${engine}/refresh`),
  updateSettings: (settings: Partial<Settings>) => request<Settings>('PATCH', '/api/settings', settings),

  // Settings > Remote access, this Mac as the host (ACH-85, docs/ACH-85-remote-api.md). Local only.
  remote: () => request<RemoteStatus>('GET', '/api/remote'),
  /** A refused address answers 400 with code 'address-refused' and changes nothing; an empty body retries now. */
  updateRemote: (change: { enabled?: boolean; address?: string | null; port?: number }) => request<RemoteStatus>('PATCH', '/api/remote', change),
  createPairing: () => request<RemotePairing>('POST', '/api/remote/pairing'),
  cancelPairing: () => request<void>('DELETE', '/api/remote/pairing'),
  revokeDevice: (id: string) => request<void>('DELETE', `/api/remote/devices/${encodeURIComponent(id)}`),
  localNetwork: (fresh = false) => request<LocalNetworkStatus>('GET', `/api/remote/local-network${fresh ? '?fresh=1' : ''}`),

  // Settings > Machines, this laptop as the client (ACH-88, docs/ACH-88-client-api.md). The list itself
  // comes with the snapshot and the machines event.
  machines: () => request<MachineView[]>('GET', '/api/machines'),
  renameMachine: (id: string, name: string) => request<MachineView>('PATCH', `/api/machines/${encodeURIComponent(id)}`, { name }),
  addMachine: (body: AddMachineRequest) => request<MachineView>('POST', '/api/machines', body),
  removeMachine: (id: string) => request<void>('DELETE', `/api/machines/${encodeURIComponent(id)}`),
  reconnectMachine: (id: string) => request<MachineView>('POST', `/api/machines/${encodeURIComponent(id)}/reconnect`),
  /** The folders (never files) in one folder of a paired Mac's home; its home when `path` is left out (ACH-92). */
  machineFolders: (id: string, path?: string) => request<RemoteFolderListing>('GET', `/api/machines/${encodeURIComponent(id)}/folders${path ? `?${new URLSearchParams({ path })}` : ''}`),
};
