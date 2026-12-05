# ACH-252 part 1a: inventory of server/'s core (main dbd4cc5)

Read-only, from a `git archive` of dbd4cc5 (`server/`, `shared/`). Every `file:line` is at that
commit. Line counts are from `wc -l`. The engines, processes, remote access and Electron are Tam's
half and appear here only where the core calls them.

Contents:
- (a) Files: size, role, hot paths, I/O
- (b) HTTP API surface
- (c) WebSocket protocol
- (d) Persistence formats under ~/.podcode
- (e) /api/comms tool dispatch
- (f) Coupling notes and strangler seams

## (a) Files

16,276 lines in the 22 files below. `manager.ts` alone is 6,399 lines (39%).

| File | LOC | Role | Hot paths | I/O |
|---|---|---|---|---|
@@MANAGER_ROW@@
| server/app.ts | 815 | Express app: guards (loopback, user key), the REST routes (`apiRoutes`), the WebSocket upgrade router, static `dist`, `/demos` | Every request runs `localOnly` (app.ts:78), `userOnly` (app.ts:67), `express.json` (2 MB) and `trackRequests` (app.ts:170, names the request in the stall log). Each WS connect sends a snapshot, the terminals and the build id (app.ts:792-797). | Sync: `realpathSync`/`statSync` for `/demos` (app.ts:111-118); `existsSync` (app.ts:230, 725); `mkdirSync` for `POST /api/fs/mkdir` (app.ts:676). Timer: WS ping every 30 s (app.ts:801). |
| server/hub.ts | 58 | Fan-out of `ServerEvent`s to every `/ws` socket. Paired devices see a filtered view (hub.ts:17). | Every broadcast: one `JSON.stringify` per event, sent to every open socket (hub.ts:29-41). Called from every state change in the manager. | None. |
| server/store.ts | 431 | In-memory state: agents, projects, messages, conversations, channels, posts, settings. Owns `state.json` and the transcript JSONL files. | `save()` on every change: 150 ms debounce, async single-flight write (store.ts:138-150, 175-185). Each transcript entry is appended synchronously (store.ts:221). Reads go through an incremental tail cache (ACH-231, store.ts:249-275). | Sync: load, mkdir, migrate (store.ts:101-127); `flush()` writes and renames synchronously (store.ts:153-163); `appendFileSync` per entry (store.ts:221); `open`/`read`/`close` for transcript tails (store.ts:257-275). Async: `fsp.mkdir` and `fsp.writeFile`, then a sync rename (store.ts:176-180). Timer: save debounce (store.ts:141). |
| server/index.ts | 151 | Process entry: data-folder migration (boot.ts), server.log, stall log, starts the HTTP server and the manager. | Start only. | Sync `existsSync` (index.ts:134). Log files through stallLog.ts and updaterLog.ts (not in this half). |
| server/boot.ts | 17 | First import: moves `~/.agentscode` to `~/.podcode` once (dataDir.ts), and cleans the environment before any process starts. | Start only. | Through dataDir.ts. |
| server/config.ts | 119 | Constants and environment: `PORT`, the data folder, `NODE_RUNTIME`, `COMMS_MCP_ENTRY`, the dev port. | Imported everywhere; no runtime work. | None (reads `process.env`). |
| server/superAgent.ts | 1,697 | The SuperAgent's rules: issues, asks, the decision log, routines, its prompts and the claim lifecycle helpers. Commands only, no edit tools. | Issue changes, the SuperAgent's turn prompts, the claim and review flow (called from the manager). | Sync: reads (superAgent.ts:108, 171), legacy rename (superAgent.ts:183), atomic write `mkdirSync` + `writeFileSync` + `renameSync` (superAgent.ts:1663-1665). Timer: superAgent.ts:1594. |
| server/dream.ts | 1,477 | Dreaming: after a session an agent reviews a digest and proposes memory and soul changes. Also the records and the rollback. | Per session end (the gate decides), not per turn. One model call per dream. | Sync throughout: `writeFileSync`, `readFileSync`, `rmSync`, `appendFileSync` on the agent's home (dream.ts:633-1166). Timer: dream.ts:1150. |
| server/work.ts | 1,026 | The Work view: branches, worktrees and commits per project, read through `readGit` (read-only git), plus an explicit cleanup. | Per `GET /api/work` request (cached), and per `/api/work/changes` and `/api/work/diff`. | git child processes (async). Sync: `lstat`/`readlink`/`exists`/`stat`/`readFile` on checkouts (work.ts:115-427); atomic cache write (work.ts:215-218). |
| server/workOwners.ts | 134 | Records who owns a branch and who made a commit (ACH-D34). | On commit and branch events from agents' turns. | Sync read (workOwners.ts:41); atomic write (workOwners.ts:110-113). |
| server/projectRefs.ts | 623 | Project notes and decisions: `projects/<CODE>/notes.md` and `decisions.md` with id counters (ACH-D7). | Per `note_add`, `decision_add`, `ref_get` and `ref_search` tool call; per Notes tab read; per prompt that lists decisions. | Sync reads (projectRefs.ts:258-448); atomic write `writeFileSync` + `renameSync` (projectRefs.ts:549-550). |
| server/notesApi.ts | 159 | The Notes tab's read API over projectRefs and refMentions. | Per `GET /api/refs*`. | None directly. |
| server/promptQueues.ts | 221 | Each agent's prompts waiting behind its turn, on disk so a restart keeps them (ACH-106). | Per user prompt sent or started. | Sync read (promptQueues.ts:75); atomic writes with `chmod` 0600 (promptQueues.ts:204-208). Async writes (promptQueues.ts:175-178). Timers: debounce (promptQueues.ts:162, 190, 218). |
| server/wakeups.ts | 110 | Wake-up rules: check-back caps, parsing `in`, which issue events a watch matches, the wake prompt. Pure. | Called by the manager's minute tick. | None. |
| server/walkthroughs.ts | 242 | Walkthroughs: `<home>/walkthroughs/<id>/` with `walkthrough.json`, `walkthrough.md` and images. | Per `create_walkthrough` call and per walkthrough read. | Sync throughout (walkthroughs.ts:51-220). |
| server/comms/channels.ts | 669 | Channels: posts, mentions, delivery to members, threads. | Per channel post, per mention delivery. Broadcasts `channel`, `channelRemoved` and `post` (channels.ts:174, 384, 612, 625, 659). | None directly: persists through `Store` (constructor, channels.ts:104). |
| server/comms/mailbox.ts | 1,025 | Durable agent-to-agent mail: one peer turn at a time per recipient, delegations and reports, side answers beside a running turn (mailbox.ts:62-68). | Per peer message: queue, deliver as a turn, retry and park, drain. | None directly: persists through `Store` (constructor, mailbox.ts:87). |
| server/comms/mcp.ts | 29 | The stdio MCP server each agent process starts. It forwards every tool call to `POST /api/comms` with the agent's bearer token (mcp.ts:15-26). | Per tool call; timeouts of 10 s, 50 s or 330 s by tool (mcp.ts:22). | HTTP to the server; stdio to the agent CLI. |
| server/comms/staleMail.ts | 89 | Drops repeated mail and replaces stale mail about the same issues (ACH-175). Pure. | Per queued peer message. | None. |
| server/comms/threads.ts | 54 | Thread resolution for channel posts. Pure. | Per channel read. | None. |
| server/comms/tools.ts | 731 | The MCP tool registry: zod input schemas and the tool name lists (comms, claim, wake, ref, browser, super, eyes). Runs inside each agent's MCP process. | Per tool call: validation in the agent's process. | None. |

## (b) HTTP API surface

How auth works:
- **Loopback guard (every request):** `localOnly` (app.ts:78) refuses a non-localhost `Host`. A
  non-GET request also needs a same-host or local `Origin`.
- **User key (every `/api` route):** `userOnly` (app.ts:67) checks `auth.allows(headers)`, a cookie
  or header (userAuth.ts).
- **Open routes:** `OPEN_ROUTES` (userAuth.ts:102) skip the user key: `POST /api/comms`,
  `POST /api/push-guard/redeem`, `POST /api/push-guard/check`, `GET /api/health` and `GET /login`.
- **Comms bearer token:** `POST /api/comms` instead needs an agent's bearer token, checked in
  `commsTool` (manager.ts:1736-1740).
- **Route table:** the routes are a table, `apiRoutes()` (app.ts:299), mounted by `mountRoute`
  (app.ts:284).
- **Remote listener:** a separate listener (remoteServer.ts, Tam's half) mounts only the routes in
  `REMOTE_ROUTES` (remoteRoutes.ts:15), behind a device token. `LOCAL_ONLY_ROUTES`
  (remoteRoutes.ts:106) are never remote.
- **Paired machines:** `machines.router()` (app.ts:244) passes namespaced ids to a paired machine
  before the local routes.

125 routes on the local listener:

| Method | Path | Defined | Handler | Auth |
|---|---|---|---|---|
| GET | `/api/health` | server/app.ts:179 | manager.snapshot(), queueCounts(), onlyAskingUser() | none: open route (userAuth.ts:102) |
| GET | `/login` | server/app.ts:199 | auth.redeemLoginCode(), newBrowserSession() | none (page; /login redeems a one-time code) |
| GET | `/browser-auth-sw.js` | server/app.ts:227 | sendFile public/browser-auth-sw.js | none (static asset) |
| POST | `/api/auth/socket-ticket` | server/app.ts:232 | auth.socketTicket() (userAuth.ts) | user key |
| GET | `/api/state` | server/app.ts:309 | view.snapshot() | user key |
| POST | `/api/push-guard/redeem` | server/app.ts:315 | redeemOverride() (pushGuard.ts) | none: open route (userAuth.ts:102) |
| POST | `/api/push-guard/check` | server/app.ts:319 | ensurePushGuard() (pushGuard.ts) | none: open route (userAuth.ts:102) |
| POST | `/api/comms` | server/app.ts:321 | manager.commsCall() -> commsTool() (manager.ts:4192, 1736) | comms bearer token (Authorization: Bearer, checked in commsTool, manager.ts:1739) |
| POST | `/api/agents` | server/app.ts:327 | manager.create() | user key |
| PATCH | `/api/agents/:id` | server/app.ts:330 | manager.update() | user key |
| DELETE | `/api/agents/:id` | server/app.ts:333 | manager.remove() | user key |
| GET | `/api/archive/agents` | server/app.ts:340 | manager.archivedAgents() | user key |
| POST | `/api/update/local` | server/app.ts:344 | manager.localUpdate() | user key |
| GET | `/api/update/local` | server/app.ts:347 | manager.localUpdateStatus() | user key |
| GET | `/api/agents/:id/entries` | server/app.ts:351 | manager.entriesFrom() | user key |
| POST | `/api/agents/:id/messages` | server/app.ts:356 | manager.send() | user key |
| POST | `/api/agents/:id/attachments` | server/app.ts:363 | manager.saveAttachment() | user key |
| GET | `/api/agents/:id/attachments/:file` | server/app.ts:366 | manager.attachmentFile() | user key |
| GET | `/api/agents/:id/browser-shots/:file` | server/app.ts:369 | manager.browserShot() | user key |
| GET | `/api/agents/:id/produced` | server/app.ts:373 | manager.produced() | user key |
| GET | `/api/agents/:id/walkthroughs` | server/app.ts:377 | manager.walkthroughs() | user key |
| GET | `/api/agents/:id/walkthroughs/:wid` | server/app.ts:380 | manager.walkthrough() | user key |
| GET | `/api/agents/:id/walkthroughs/:wid/markdown` | server/app.ts:383 | manager.walkthroughMarkdown() | user key |
| GET | `/api/agents/:id/walkthroughs/:wid/images/:file` | server/app.ts:386 | manager.walkthroughImage() | user key |
| DELETE | `/api/agents/:id/walkthroughs/:wid` | server/app.ts:389 | manager.deleteWalkthrough() | user key |
| POST | `/api/agents/:id/stop` | server/app.ts:393 | manager.stop() | user key |
| POST | `/api/agents/:id/seen` | server/app.ts:397 | manager.seen() | user key |
| POST | `/api/agents/:id/new-session` | server/app.ts:401 | manager.newSession() | user key |
| GET | `/api/agents/:id/memory` | server/app.ts:406 | manager.memory() | user key |
| PATCH | `/api/agents/:id/memory/:entryId` | server/app.ts:409 | manager.updateMemory() | user key |
| DELETE | `/api/agents/:id/memory/:entryId` | server/app.ts:412 | manager.forgetMemory() | user key |
| GET | `/api/agents/:id/dreams` | server/app.ts:417 | manager.dreams() | user key |
| POST | `/api/agents/:id/dream` | server/app.ts:420 | manager.dreamNow() | user key |
| POST | `/api/agents/:id/dreams/:dreamId/undo` | server/app.ts:425 | manager.undoDream() | user key |
| POST | `/api/agents/:id/soul-proposal` | server/app.ts:428 | manager.decideSoul() | user key |
| GET | `/api/profile` | server/app.ts:433 | manager.profileView() | user key |
| POST | `/api/profile` | server/app.ts:436 | manager.addProfile() | user key |
| PATCH | `/api/profile/:entryId` | server/app.ts:439 | manager.updateProfile() | user key |
| DELETE | `/api/profile/:entryId` | server/app.ts:442 | manager.forgetProfile() | user key |
| POST | `/api/profile/proposals/:proposalId` | server/app.ts:445 | manager.decideProfile() | user key |
| GET | `/api/super` | server/app.ts:449 | manager.superView() | user key |
| POST | `/api/super` | server/app.ts:452 | manager.createSuper() | user key |
| POST | `/api/super/asks/:askId` | server/app.ts:455 | manager.answerSuper() | user key |
| POST | `/api/super/issues` | server/app.ts:459 | manager.addIssue() | user key |
| PATCH | `/api/super/issues/:issueId` | server/app.ts:462 | manager.updateIssue() | user key |
| DELETE | `/api/super/issues/:issueId` | server/app.ts:465 | manager.removeIssue() | user key |
| POST | `/api/super/issues/:issueId/move` | server/app.ts:468 | manager.moveIssue() | user key |
| POST | `/api/super/issues/:issueId/${action}` | server/app.ts:473 | manager.issueAction() for retry, release, cancel | user key |
| GET | `/api/issues/:issueId/decisions` | server/app.ts:478 | manager.issueLinks.decisions() | user key |
| GET | `/api/refs/:id/issues` | server/app.ts:481 | manager.issueLinks.issuesForDecision() | user key |
| GET | `/api/notes/:id/issues` | server/app.ts:481 | manager.issueLinks.issuesForDecision() | user key |
| POST | `/api/super/goals` | server/app.ts:485 | manager.addIssue() (legacy name, ACH-D38) | user key |
| PATCH | `/api/super/goals/:issueId` | server/app.ts:486 | manager.updateIssue() (legacy) | user key |
| DELETE | `/api/super/goals/:issueId` | server/app.ts:487 | manager.removeIssue() (legacy) | user key |
| POST | `/api/super/goals/:issueId/move` | server/app.ts:488 | manager.moveIssue() (legacy) | user key |
| POST | `/api/super/routines` | server/app.ts:490 | manager.addRoutine() | user key |
| PATCH | `/api/super/routines/:routineId` | server/app.ts:493 | manager.updateRoutine() | user key |
| DELETE | `/api/super/routines/:routineId` | server/app.ts:496 | manager.removeRoutine() | user key |
| POST | `/api/super/log/:actionId/undo` | server/app.ts:499 | manager.undoSuper() | user key |
| GET | `/api/work` | server/app.ts:503 | manager.work.view() | user key |
| POST | `/api/work/cleanup` | server/app.ts:508 | manager.work.cleanup() | user key |
| GET | `/api/work/changes` | server/app.ts:519 | manager.work.changes() | user key |
| GET | `/api/work/diff` | server/app.ts:522 | manager.work.diff() | user key |
| GET | `/api/refs` | server/app.ts:526 | manager.notes.index() | user key |
| GET | `/api/refs/search` | server/app.ts:529 | manager.notes.search() | user key |
| GET | `/api/refs/:id` | server/app.ts:532 | manager.notes.get() | user key |
| GET | `/api/github/prs` | server/app.ts:536 | manager.prs.list() | user key |
| GET | `/api/github/prs/detail` | server/app.ts:540 | manager.prs.detail() | user key |
| GET | `/api/dream-stats` | server/app.ts:547 | manager.dreamStats() | user key |
| GET | `/api/agents/:id/commands` | server/app.ts:551 | manager.commands() | user key |
| POST | `/api/approvals/:id` | server/app.ts:555 | manager.resolveApproval() | user key |
| POST | `/api/conversations/:id/stop` | server/app.ts:560 | manager.stopConversation() | user key |
| POST | `/api/channels` | server/app.ts:564 | manager.createChannel() | user key |
| PATCH | `/api/channels/:id` | server/app.ts:567 | manager.updateChannel() | user key |
| DELETE | `/api/channels/:id` | server/app.ts:570 | manager.removeChannel() | user key |
| GET | `/api/channels/:id/posts` | server/app.ts:574 | manager.channelPosts() | user key |
| POST | `/api/channels/:id/posts` | server/app.ts:577 | manager.postToChannel() | user key |
| POST | `/api/channels/:id/attachments` | server/app.ts:581 | manager.saveChannelAttachment() | user key |
| GET | `/api/channels/:id/attachments/:file` | server/app.ts:584 | manager.channelAttachmentFile() | user key |
| POST | `/api/channels/:id/seen` | server/app.ts:587 | manager.channelSeen() | user key |
| POST | `/api/projects` | server/app.ts:592 | manager.addProject() | user key |
| PATCH | `/api/projects/:id` | server/app.ts:595 | manager.renameProject() | user key |
| PATCH | `/api/projects/:id/lead` | server/app.ts:600 | manager.setProjectLead() | user key |
| DELETE | `/api/projects/:id` | server/app.ts:603 | manager.removeProject() | user key |
| GET | `/api/browser/tabs` | server/app.ts:610 | remoteBrowserTabs(manager.browser.tabList()) | user key |
| GET | `/api/terminals` | server/app.ts:615 | view.terminals() | user key |
| POST | `/api/terminals` | server/app.ts:618 | terminals.create() | user key |
| GET | `/api/terminals/busy` | server/app.ts:623 | terminals.busy() | user key |
| DELETE | `/api/terminals/:id` | server/app.ts:626 | terminals.close() | user key |
| GET | `/api/files/tree` | server/app.ts:639 | listTree() (fileList.ts) | user key |
| GET | `/api/files/read` | server/app.ts:642 | readFile() (fileList.ts) | user key |
| GET | `/api/files/list` | server/app.ts:646 | listProjectFiles() | user key |
| GET | `/api/git/status` | server/app.ts:656 | gitStatus() (worktrees.ts / git) | user key |
| GET | `/api/git/diff` | server/app.ts:660 | gitDiff() | user key |
| GET | `/api/fs` | server/app.ts:665 | listDirs() | user key |
| POST | `/api/fs/mkdir` | server/app.ts:672 | fs.mkdirSync (sync) | user key |
| POST | `/api/models/refresh` | server/app.ts:683 | manager.refreshModels() | user key |
| GET | `/api/usage/:engine` | server/app.ts:693 | usage.usage() | user key |
| POST | `/api/usage/:engine/refresh` | server/app.ts:696 | usage.usage() | user key |
| PATCH | `/api/settings` | server/app.ts:699 | manager.updateSettings() | user key |
| GET | `/` | server/app.ts:733 | SPA index.html from dist | none (page) |
| GET | `/api/machines` | server/machines.ts:1111 | Machines.list() | user key; paired machines (ACH-88) |
| POST | `/api/machines` | server/machines.ts:1112 | Machines.add() | user key; paired machines (ACH-88) |
| PATCH | `/api/machines/:id` | server/machines.ts:1115 | Machines.rename() | user key; paired machines (ACH-88) |
| DELETE | `/api/machines/:id` | server/machines.ts:1118 | Machines.remove() | user key; paired machines (ACH-88) |
| POST | `/api/machines/:id/reconnect` | server/machines.ts:1121 | Machines.reconnect() | user key; paired machines (ACH-88) |
| GET | `/api/machines/:id/archive` | server/machines.ts:1125 | relayed to the paired machine (conn) | user key; paired machines (ACH-88) |
| GET | `/api/machines/:id/prs` | server/machines.ts:1150 | relayed to the paired machine (conn) | user key; paired machines (ACH-88) |
| GET | `/api/machines/:id/prs/detail` | server/machines.ts:1151 | relayed to the paired machine (conn) | user key; paired machines (ACH-88) |
| GET | `/api/machines/:id/usage/:engine` | server/machines.ts:1152 | relayed to the paired machine (conn) | user key; paired machines (ACH-88) |
| POST | `/api/machines/:id/usage/:engine/refresh` | server/machines.ts:1153 | relayed to the paired machine (conn) | user key; paired machines (ACH-88) |
| GET | `/api/machines/:id/folders` | server/machines.ts:1155 | relayed to the paired machine (conn) | user key; paired machines (ACH-88) |
| GET | `/api/remote` | server/remoteControl.ts:215 | RemoteControl (remote access settings, pairing, devices) | user key; local only (remoteRoutes.ts LOCAL_ONLY_ROUTES) |
| PATCH | `/api/remote` | server/remoteControl.ts:218 | RemoteControl (remote access settings, pairing, devices) | user key; local only (remoteRoutes.ts LOCAL_ONLY_ROUTES) |
| POST | `/api/remote/pairing` | server/remoteControl.ts:226 | RemoteControl (remote access settings, pairing, devices) | user key; local only (remoteRoutes.ts LOCAL_ONLY_ROUTES) |
| DELETE | `/api/remote/pairing` | server/remoteControl.ts:231 | RemoteControl (remote access settings, pairing, devices) | user key; local only (remoteRoutes.ts LOCAL_ONLY_ROUTES) |
| GET | `/api/remote/local-network` | server/remoteControl.ts:236 | RemoteControl (remote access settings, pairing, devices) | user key; local only (remoteRoutes.ts LOCAL_ONLY_ROUTES) |
| GET | `/api/remote/devices` | server/remoteControl.ts:239 | RemoteControl (remote access settings, pairing, devices) | user key; local only (remoteRoutes.ts LOCAL_ONLY_ROUTES) |
| DELETE | `/api/remote/devices/:id` | server/remoteControl.ts:242 | RemoteControl (remote access settings, pairing, devices) | user key; local only (remoteRoutes.ts LOCAL_ONLY_ROUTES) |
| GET | `/api/storage/cleanup/candidates` | server/storageCleanupRoutes.ts:18 | listStorageCleanupCandidates() | user key |
| POST | `/api/storage/cleanup` | server/storageCleanupRoutes.ts:21 | cleanupStorage() | user key |
| POST | `/api/storage/backups/empty` | server/storageCleanupRoutes.ts:29 | empty the cleanup backups | user key |
| GET | `/api/storage` | server/storageRoutes.ts:11 | StorageUsage.get() | user key |
| POST | `/api/storage/refresh` | server/storageRoutes.ts:12 | StorageUsage.get(true) | user key |
| POST | `/api/storage/reveal` | server/storageRoutes.ts:13 | openFolder() (reveal in Finder) | user key |

The remote listener (remoteServer.ts:301-479) re-mounts a subset with its own guards:
- the agent, project and terminal writes;
- `GET /api/state`;
- the dreams routes;
- `GET /api/github/prs/detail`;
- `POST /api/remote/messages/:id/collected` (`manager.peerCollected`);
- `GET /api/archive/agents`.

See Tam's half for that listener.

## (c) WebSocket protocol

There are four socket endpoints, all routed in one `upgrade` handler (app.ts:746).

| Path | Direction | Auth | Messages |
|---|---|---|---|
| `/ws` | Server to client only: no `message` handler (app.ts:790-797, hub.ts) | localhost `Host`, a same-host or local `Origin`, the user key (app.ts:775) | JSON `ServerEvent`s (shared/types.ts:1120-1160), below. On connect: `snapshot`, `terminals` and `build`, then any paired machines' `browserTabs` (app.ts:792-797). Ping every 30 s (app.ts:801). |
| `/ws/terminal/<id>` | Both ways | as `/ws` | Server to client: binary frames of PTY output; the kept output first (terminals.ts:285); `{type:'exit', exitCode, signal?}` as text, then close 1000 (terminals.ts:263-266). Client to server: binary frames of keystrokes into the PTY (terminals.ts:288-291); text `{type:'resize', cols, rows}` (shared/types.ts:1117, terminals.ts:298-308). Unknown id: close 4404. A paired machine's terminal is relayed (app.ts:783). |
| `/ws/browser/<id>` | Both ways | as `/ws`; only a paired machine's tab id | Relayed to the paired machine (machines.attachBrowser, app.ts:778). Tam's half. |
| `/browser-bridge` | Both ways | localhost, no `Origin`, the bridge token header (app.ts:748) | The desktop main process's browser bridge: JSON `browser:*` messages and binary screencast frames (app.ts:752-764, browserBridge.ts). Tam's half. |

The `ServerEvent` types (shared/types.ts:1120-1160), each with where it is sent:

| `type` | Payload | Sent from |
|---|---|---|
| `snapshot` | `data: Snapshot` | app.ts:793 (on connect), machines.ts:676, remoteServer.ts:548 |
| `build` | `id: string \| null`: the served dist's build id | app.ts:795 |
| `agent` | `agent: Agent` | manager.ts:892, 5358; machines.ts:530 |
| `agentRemoved` | `id` | manager.ts:1297; machines.ts:533 |
| `memory` | `agentId, entries: MemoryEntry[]` | manager.ts:2285, 5323; machines.ts:570 |
| `dream` | `agentId, dream: DreamRecord` | dream.ts:1186, 1272, 1303; machines.ts:572 |
| `soulProposal` | `agentId, proposal: SoulProposal \| null` | dream.ts:1185, 1208, 1297; machines.ts:574 |
| `profile` | `profile: UserProfile` | manager.ts:2259, 5317 |
| `super` | `super: SuperState` | manager.ts:2404 |
| `project` | `project: Project` | manager.ts:3982, 4000, 6121, 6137; machines.ts:536 |
| `projectRemoved` | `id` | manager.ts:6154; machines.ts:539 |
| `entry` | `entry: Entry`: one transcript entry | manager.ts:6093; machines.ts:541 |
| `refs` | (none): notes or decisions changed | manager.ts:806 |
| `message` | `message: PeerMessage` | manager.ts:2105; machines.ts:546 |
| `conversation` | `conversation: Conversation` | manager.ts:543; machines.ts:550 |
| `channel` | `channel: Channel` | comms/channels.ts:612 |
| `channelRemoved` | `id` | comms/channels.ts:174 |
| `post` | `post: ChannelPost` | comms/channels.ts:384, 625, 659 |
| `approval` | `approval: Approval` | manager.ts:5435; machines.ts:553; agents/orcacode.ts:431 |
| `approvalResolved` | `id, agentId` | manager.ts:5420, 5427; machines.ts:476, 556 |
| `settings` | `settings: Settings` | manager.ts:6205 |
| `models` | `models: Record<EngineKind, EngineModels>` | manager.ts:851 |
| `terminals` | `terminals: TerminalInfo[]` | app.ts:715, 794; machines.ts:680; remoteServer.ts:549 |
| `browserTabs` | `tabs: BrowserTabState[], opened?, machineId?` | machines.ts:469, 1096; remoteServer.ts:566 |
| `machines` | `machines: MachineView[]` | machines.ts:668 |

How the hub sends them:
- `broadcast(event, forLocal?)`: one `JSON.stringify` per event; a remote device's socket gets
  `view(event)` (hub.ts:29-41).
- `broadcastRemote` and `broadcastLocal` (hub.ts:44-56) limit the audience.
- The manager and the channels broadcast through a `broadcast` callback (manager.ts:501, 551), not
  through the hub directly.

@@PERSIST@@

## (e) /api/comms tool dispatch

How a tool call flows:
- Agent CLI → stdio MCP (comms/mcp.ts) → `POST /api/comms {tool, args}` with `Authorization: Bearer
  <token>` (mcp.ts:15-26) → `manager.commsCall` (manager.ts:4192) → `commsTool` (manager.ts:1736).
- `commsCall` may wrap the result as `{ podcodeMidTurnMail: string, result }` (tools.ts:69,
  manager.ts:4198), for urgent mail waiting for the caller's turn (ACH-149).

`commsTool` (manager.ts:1736-1886) runs in this order:
1. **Who is calling:** the token is looked up in `sideTokens`, then `tokens` (manager.ts:1738-1740);
   an unknown token is a 401.
2. **Legacy names:** old goal names are mapped by `canonicalTool` (tools.ts:52, manager.ts:1742).
3. **Known tools:** a tool outside `COMMS_TOOLS`, `SUPER_TOOLS` and `EYES_TOOLS` is a 400
   (manager.ts:1747). `set_project_lead` is always refused (manager.ts:1746).
4. **Side answers:** only `SUPER_SIDE_COMMS` (manager.ts:1749).
5. **Role checks:** SuperAgent-only tools (manager.ts:1753); the SuperAgent's browser tools are
   look-only (manager.ts:1754).
6. **`read_transcript`** (manager.ts:1757).
7. **Eyes tools** (manager.ts:1759, `eyesTool` manager.ts:5662).
8. **Reads and single tools:** the inline branches (manager.ts:1763-1880).
9. **Browser tools** (manager.ts:1881, `browserTool` manager.ts:5499).
10. **Claim tools** (manager.ts:1884, `claimTool` manager.ts:3707).
11. **Wake tools** (manager.ts:1885, `wakeTool` manager.ts:4617).
12. **SuperAgent commands** (manager.ts:1886, `superCommand` manager.ts:2883).
13. **Messages:** `send_message`, `reply`, `delegate_task` and `report_result` (manager.ts:1888 on).

| Tool | Family | Registered (MCP schema) | Handled |
|---|---|---|---|
| `list_agents` | comms | tools.ts:448 | manager.ts:1763 |
| `engine_usage` | comms | tools.ts:452 | manager.ts:1764 |
| `send_message` | comms | tools.ts:456 | manager.ts:1888, 1992 |
| `reply` | comms | tools.ts:460 | manager.ts:1888 (report form at 1791) |
| `read_messages` | comms | tools.ts:464 | manager.ts:1765 |
| `set_task_summary` | comms | tools.ts:468 | manager.ts:1796 |
| `remember` | comms | tools.ts:472 | manager.ts:1806 |
| `forget` | comms | tools.ts:476 | manager.ts:1829 |
| `delegate_task` | comms | tools.ts:496 | manager.ts:1888, 1902 |
| `list_delegations` | comms | tools.ts:500 | manager.ts:1766 |
| `report_result` | comms | tools.ts:504 | manager.ts:1791, 1978 |
| `list_channels` | comms | tools.ts:508 | manager.ts:1767 |
| `read_channel` | comms | tools.ts:512 | manager.ts:1782 |
| `post_to_channel` | comms | tools.ts:516 | manager.ts:1891 (comms/channels.ts) |
| `create_walkthrough` | comms | tools.ts:520 | manager.ts:1867 |
| `openui_guide` | comms | tools.ts:584 | manager.ts:1768 |
| `note_add` | ref | tools.ts:480 | manager.ts:1850 |
| `decision_add` | ref | tools.ts:484 | manager.ts:1850 |
| `ref_get` | ref | tools.ts:488 | manager.ts:1769 |
| `ref_search` | ref | tools.ts:492 | manager.ts:1776 |
| `list_ready_issues` | claim | tools.ts:528 | claimTool manager.ts:3714 |
| `claim_issue` | claim | tools.ts:532 | claimTool manager.ts:3763 |
| `release_issue` | claim | tools.ts:536 | claimTool manager.ts:3787 |
| `submit_issue` | claim | tools.ts:540 | manager.ts:1883 (then claimTool, manager.ts:3704) |
| `review_issue` | claim | tools.ts:544 | claimTool manager.ts:3753 |
| `post_progress` | claim | tools.ts:548 | claimTool manager.ts:3725 |
| `fail_issue` | claim | tools.ts:552 | claimTool manager.ts:3733-3741 |
| `cancel_issue` | claim | tools.ts:556 | claimTool manager.ts:3733 |
| `reopen_issue` | claim | tools.ts:560 | claimTool manager.ts:3745 |
| `create_issues` | claim | tools.ts:564 | claimTool manager.ts:3724 |
| `schedule_checkback` | wake | tools.ts:568 | wakeTool manager.ts:4623 |
| `cancel_checkback` | wake | tools.ts:572 | wakeTool manager.ts:4641 |
| `watch_issue` | wake | tools.ts:576 | wakeTool manager.ts:4651 |
| `unwatch_issue` | wake | tools.ts:580 | wakeTool, its last branch (returns at manager.ts:4681) |
| `gh_prs` | eyes (super, reviewer, tester) | tools.ts:606 | eyesTool manager.ts:5705 |
| `gh_pr` | eyes (super, reviewer, tester) | tools.ts:607 | eyesTool manager.ts:5724 |
| `gh_runs` | eyes (super, reviewer, tester) | tools.ts:608 | eyesTool manager.ts:5730 |
| `gh_run` | eyes (super, reviewer, tester) | tools.ts:609 | eyesTool manager.ts:5738 |
| `gh_issues` | eyes (super, reviewer, tester) | tools.ts:610 | eyesTool manager.ts:5705 |
| `app_screenshot` | eyes (super, reviewer, tester) | tools.ts:619 | eyesTool manager.ts:5665 (browser bridge) |
| `run_check` | eyes (super, reviewer, tester) | tools.ts:611 | eyesTool manager.ts:5666 |
| `review_sandbox` | eyes (super, reviewer, tester) | tools.ts:615 | eyesTool manager.ts:5664 (reviewSandbox.ts) |
| `create_agent` | super | tools.ts:627 | superCommand manager.ts:3028 (superAgent.ts:1147) |
| `update_agent` | super | tools.ts:631 | superCommand manager.ts:3054 |
| `new_session` | super | tools.ts:635 | superCommand manager.ts:3069-3078 |
| `stop_agent` | super | tools.ts:639 | superCommand manager.ts:3069 |
| `create_channel` | super | tools.ts:643 | superCommand manager.ts:3091 |
| `update_channel` | super | tools.ts:647 | superCommand manager.ts:3088-3113 |
| `ask_user` | super | tools.ts:651 | superCommand manager.ts:2885 |
| `read_transcript` | super | tools.ts:689 | manager.ts:1757 (readTranscript) |
| `list_issues` | super | tools.ts:655 | superCommand manager.ts:2945 |
| `add_issue` | super | tools.ts:659 | superCommand manager.ts:2959 |
| `update_issue` | super | tools.ts:663 | superCommand manager.ts:2978-2983 |
| `complete_issue` | super | tools.ts:667 | superCommand manager.ts:2997-3022 |
| `list_routines` | super | tools.ts:681 | superCommand manager.ts:2950 |
| `propose_routine` | super | tools.ts:685 | superCommand manager.ts:2951 |
| `take_action` | super | tools.ts:671 | superCommand manager.ts:3027 |
| `browser_open`, `browser_list`, `browser_close`, `browser_snapshot`, `browser_screenshot`, `browser_console` | browser (the SuperAgent may use these six) | tools.ts:590-592 (one loop) | browserTool manager.ts:5499 (browser bridge, Tam's half) |
| `browser_click`, `browser_type`, `browser_press`, `browser_eval` | browser (not the SuperAgent) | tools.ts:590-592 | browserTool manager.ts:5499 |
| `list_goals`, `add_goal`, `update_goal`, `complete_goal` | legacy names of the issue commands (ACH-D38) | tools.ts:677-680 | mapped by canonicalTool (tools.ts:52) to the issue commands |

@@COUPLING@@
