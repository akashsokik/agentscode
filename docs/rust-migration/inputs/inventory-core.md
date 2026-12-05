# ACH-252 part 1a: inventory of server/'s core (main dbd4cc5, holds for 862e11e)

Read-only, from a `git archive` of dbd4cc5 (`server/`, `shared/`). Every `file:line` is at that
commit. `git diff dbd4cc5 862e11e -- server shared` is empty, so they hold for 862e11e too.
Sections (d) and (f) and manager.ts's row were written from 862e11e by Hal. Line counts are from `wc -l`. The engines, processes, remote access and Electron are Tam's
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
| server/manager.ts | 6,399 | `AgentManager` (manager.ts:339): the whole runtime in one class. It owns agent lifecycle and engine switches, the runners and their hooks, `/api/comms` dispatch, mail and channels through Mailbox and Channels, the SuperAgent's commands, claims, leads, wake-ups, the restart slot, paired-machine mail, eyes (GitHub, checks, sandbox, merge), walkthroughs, whereabouts, projects and settings. It holds 41 in-memory Maps and Sets, declared as `private x = new Map|Set` between 343 and 5852. The region map and split seams are in (f). | Every streamed entry from an engine goes through `hooksFor().entry` (5344). That means `touchClaimsIn` regex, then `addEntry` (6090): a sync append plus an `entry` broadcast. `activity` (5353) and `context` (5401) broadcast the whole agent. `emitAgent` (890) is `store.save()` plus an `agent` broadcast. Each prompt's `preparePrompt` (2161) does sync reads of soul.md, memory.md, user.md and the notes and decisions of each project the agent sees (2226-2252, 717). Each tool call goes through `commsTool` (1736). `superTick` runs every 60 s (629, 5203): `issueLinks.refresh`, claim expiry, wake-ups, stuck checks, then `publishSuper`. | No file writes of its own: everything goes through Store, SuperStore, AgentHomes, ProjectRefs, PromptQueues and Work. Sync: `existsSync`, `realpathSync` and `statSync` on folders (151, 648, 1667, 2549, 2641, 5803-5937, 6103, 6289); `mkdirSync` for the browser and screen folders (5520, 5778). It calls `store.save()` at 27 sites, `this.hub.broadcast` at 24 and `this.superStore.*` at 101. Timers: `superTick` every 60 s (629); the restart poll (2754); per-agent idle close (6065, `IDLE_PROCESS_MS`); side-answer abort (5101); `setImmediate` drains (627, 2093, 4481, 5410, 5444, 6060, 6208). |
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
| server/comms/mcp.ts | 29 | The stdio MCP server each agent process starts. It forwards every tool call to `POST /api/comms` with the agent's bearer token (mcp.ts:15-26). | Per tool call; client timeouts by tool (mcp.ts:23): 330 s for `run_check`, 50 s for `browser_*`, `gh_*`, `app_screenshot` and `create_agent`, and **10 s for every other tool**, including `review_sandbox`, `take_action` and `review_issue`. | HTTP to the server; stdio to the agent CLI. |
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

127 routes on the local listener, in 125 rows: the `${action}` row is 3 routes (retry, release, cancel):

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
| GET | `/*` (any GET not matched above) | server/app.ts:726-731 | With a dist: `express.static(dist, {index:false})`, then a catch-all that sends index.html for client-side routes. Without a dist: `GET /` sends the text "PodCode API is running..." (app.ts:732-734). | none (page) |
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

Also part of the contract, though not rows above (from Rhea's R3, checked):
- **`/demos/*`:** `app.use('/demos', demosRoute(DEMOS_DIR))` (app.ts:197), with realpath containment
  (app.ts:111-118). A path outside the folder gets 403; a missing file gets 404.
- **The `/api` 404:** `{error:'Not found.'}` (app.ts:259-261).
- **Errors:** `apiError` (app.ts:269-275) always sends `{error}`.
  - An `HttpError` keeps its own status.
  - A JSON parse failure is 400.
  - A body over the limit says "That upload is too large.".
  - A status of 500 or above is logged.
- **Body limits:** `express.json` at 2 MB (app.ts:168); `express.raw` at 4 MB on the two attachment
  POSTs (app.ts:363, 581).
- **CSP:** `frame-ancestors 'self'` (app.ts:720-723). It is added after every route is mounted, so only
  the static dist, the SPA catch-all and the dev `GET /` carry it.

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
- `broadcast(event, forLocal?)`: one `JSON.stringify` per event, a second for `forLocal` (hub.ts:31), and
  one more per remote-device socket whose `view(event)` changes the event (hub.ts:38-39) (hub.ts:29-41).
- `broadcastRemote` and `broadcastLocal` (hub.ts:44-56) limit the audience.
- The manager calls `this.hub.broadcast` directly at 24 sites. Dreamer and Channels get a `broadcast`
  callback from it (manager.ts:501, 551). The Store never broadcasts (see (f)).

## (d) Persistence formats under ~/.podcode

Paths are relative to the data folder (`DATA_DIR`, config.ts; `~/.podcode`).
- **Atomic** means write `<file>.tmp`, then rename it in the same folder.
- **Sizes** were measured on this machine on 2026-12-05 at about 16:53, with `du`, `ls` and `wc -c`.
- **Format notes** (compact or pretty, trailing newline) are from the writer's code, so they can be
  checked byte for byte.

### Core files (this half)

| File | Format | Write pattern | Size today | Writer | Reader |
|---|---|---|---|---|---|
| `state.json` | Compact JSON with no trailing newline: `{version, agents, projects, settings, messages, conversations, superPending, channels}` (store.ts:201-212). `messages` is capped at 2,000 (store.ts:28), which also drops conversations with no mail left (store.ts:193-200). | **Async, debounced 150 ms, single-flight** (store.ts:138-150, 170-186): the async write goes to `state.json.tmp-async`. A generation check then renames it synchronously. A change made during a write is saved after it. **Sync `flush()`** writes `state.json.tmp` and renames at once (store.ts:153-163, called at manager.ts:878 on shutdown). Load is sync and removes a stale `.tmp-async` (store.ts:104). A file that won't parse is copied to `state.json.corrupt-<ts>` (store.ts:126-127). | **5.1 MB.** `messages` is 5.02 MB of it (98%), against 27 KB for `agents`. Stringify measured at 4.6 ms per save. | Store, through `save()`: the manager (27 sites), Mailbox (3 `save` + 4 `flush`), Channels (2) and SuperWatcher's `pendingChanged` (manager.ts:479). | Store at start only (store.ts:100-129). restartSlot.ts:535 and 636 read it from outside, for restart mail evidence (Tam's half). |
| `transcripts/<agentId>.jsonl` | One compact `JSON.stringify(entry)` plus `\n` per line. **An upsert log:** a later line with the same `id` is shallow-merged over the earlier one (`{...prev, ...entry}`, store.ts:289; `upsertRecent`, store.ts:53, for the tail cache). | **Sync `appendFileSync` per entry** (store.ts:221), from `addEntry` (manager.ts:6092) for every streamed engine entry, tool update and system note. Never rewritten. It is deleted only by `deleteTranscript` (store.ts:317-320) or moved by the agent archive (manager.ts:1268). | **205 MB in 18 files; the largest is 25 MB** (Dee). Dee's file has 10,248 lines for 5,661 ids, about 1.8 lines per entry, because tool entries are re-appended as they progress. | Store (manager only). | Incremental tail cache by byte offset, inode and last byte (store.ts:246-278, ACH-231). Reads over 500 entries are a full read (store.ts:281-296). The retry probe searches the last 1 MB for the substring `"id":"<uuid>"` (store.ts:303-315). RefMentions scans transcripts too (refMentions.ts:99). |
| `channels/<channelId>.jsonl` | Compact JSONL, an upsert log like transcripts. Memory keeps the newest 1,000 posts with their thread roots (store.ts:25, 327-335). | Sync `appendFileSync` per post or post update (store.ts:334). A one-time migration append (store.ts:363). | 272 KB, 1 channel. | Channels through `store.savePost` (4 sites). | Read whole at start (store.ts:337-360). |
| `super.json` | Compact JSON plus `\n` (`writeJson`, superAgent.ts:1662-1666): `asks` (open plus some closed), `log` (latest `LOG_KEPT`), `wakes` (last 100), `autoSpend`, `briefDay`, **`issues` and `goals`** (the same issues twice, in the legacy shape, for a downgrade), `issueKeys`, `issuesWrite` and `routines` (superAgent.ts:191-215). | **Sync read-modify-write on every change, with no in-memory cache.** Every SuperStore call (`issues()`, `issue()`, `view()`, `issueByRef()` and every mutation) runs `read()`, which re-reads and parses **both** super.json and issues.json (superAgent.ts:99-122, 289-301). Each mutation writes super.json and then issues.json, both atomic and in that order (superAgent.ts:212-213). The issues.json write also hashes the legacy list (`legacyStamp`, sha256 of its JSON, superAgent.ts:77). | **527 KB** (asks 50, log 200, wakes 100, issues 63 written twice, routines 1). Read plus parse of both files measured at **1.6 ms per `read()`**. That is before the legacy-stamp hash and the reconcile check. | SuperStore. The manager calls it at **101 sites (44 methods)**; SuperWatcher and IssueLinks also call it. | SuperStore only. An unreadable issues.json is moved aside to `issues.json.unreadable-<ts>` (superAgent.ts:183). |
| `issues.json` | Compact JSON plus `\n`: `{issues, issueKeys, legacy, write}` (superAgent.ts:213). | As super.json, second in the pair. | **349 KB** (63 issues). | SuperStore. | SuperStore, on every call (as above). |
| `queued-prompts.json` | Compact JSON, **mode 0600**. | **Async, debounced 250 ms, single-flight** (promptQueues.ts:64, 158-194). A sync `flush()` at shutdown (promptQueues.ts:196-210). An unreadable file is moved aside (promptQueues.ts:89). | 25 B (empty today). | PromptQueues (`manager.queues`): on send, start, end and cancel (9 manager sites). | Once at `init` (manager.ts:563, promptQueues.ts:75). |
| `projects/<CODE>/notes.md`, `decisions.md` | Markdown. Each entry starts with the heading `## <CODE>-<D\|N><n> <title>` (projectRefs.ts:66) and has `- field: value` lines. | Sync, atomic (`writeAtomic`, projectRefs.ts:547-551), per `note_add`, `decision_add` and status change. | ACH: notes 156 KB, decisions 136 KB. ALL: 33 KB and 14 KB. 468 KB in all, for 6 codes. | ProjectRefs (`addNote`, `addDecision`, `seed`). | ProjectRefs, **re-read and re-parsed on every call; a grep for a cache, mtime check or stat found none**. Calls come from each prompt (`refsText`, manager.ts:717: the SuperAgent reads every code's index, up to `ALL_INDEXES_LIMIT` 12,000 chars), each `ref_get`, `ref_search`, `note_add` and `decision_add`, and each `/api/refs*` read. |
| `projects/<CODE>/.ids.json`, `project.json`; `projects/codes.json`, `.seeded.json`, `seed.json` | JSON: the id counters, the project's name, the user-chosen codes, which seed entries were added, and the seed list. | Sync, atomic, with the notes. `seed.json` is user-written and only read. | Under 6 KB each. | ProjectRefs. | ProjectRefs. |
| `agents/<id>/soul.md` | Markdown. | **Sync, in place, not atomic** (agentHome.ts:223, 248). | Under 1 KB each. | AgentHomes (on create and edit); Dreamer's soul accept. | **Read on every prompt** (`promptContext`, manager.ts:2228). A change on disk is broadcast as an `agent` event. |
| `agents/<id>/memory.md` | Markdown. Each entry starts with the heading `## <8 hex> (<date>)[ [dream <id>]]` (agentHome.ts:52) and has `why` lines. | Sync, atomic (agentHome.ts:277-278, 420-421), per `remember`, `forget`, an app edit or a dream apply. | 6 files, 22.6 KB in all. | AgentHomes; Dreamer. | **Read and parsed on every prompt** (`readMemory`, manager.ts:2280; no cache found). The JSON is compared with the last version sent, to broadcast `memory`. |
| `agents/<id>/.prompt.json` | Compact JSON plus `\n`: the hash of each context section the session has seen. | Sync, in place (agentHome.ts:293), on a prompt whose sections changed and on `instructions()`. | About 200 B. | AgentHomes (`setSeen`). | Every prompt (`homes.seen`, manager.ts:2167). |
| `agents/<id>/.handoff.json` | Compact JSON plus `\n`. | Sync, in place (agentHome.ts:315), on an engine switch. | None present today. | AgentHomes. | The first prompt after the switch (`withHandoff`). |
| `user.md`; `user.proposals.json` | Markdown, with the same heading shape as memory plus `[agent ...]`/`[dream ...]` tags (userProfile.ts:26). The proposals file is compact JSON plus `\n`. | Sync, atomic (userProfile.ts:228-229, 307-308). | user.md 5.8 KB. No proposals file today. | ProfileStore (the `/api/profile*` routes, `remember` with scope user, dream promotions). | **Every prompt** (`readProfile`, manager.ts:2254; no cache found). |
| Dream files in the agent home: `dreams.jsonl`, `dream-reverts.jsonl`, `dreaming.jsonl`, `dreams.md`, `.dream.json`, `.dream.lock`, `soul.proposed.md`, `soul.proposed.json`, `history/memory-<dreamId>.md` | JSONL (compact); Markdown; compact JSON plus `\n`. The lock is created with `flag:'wx'`. | Sync appends and in-place writes, not atomic (dream.ts:634, 791-792, 865, 1072, 1129, 1165, 1216, 1264, 1302, 1334). Writes happen per dream (session end or idle), not per turn. | `dreams.jsonl` across all agents: 171 KB. The SuperAgent's `dreams.md` is 51 KB. | Dreamer. | Dreamer (`readJsonl`, dream.ts:842-861); `/api/agents/:id/dreams`. |
| `agents/<id>/walkthroughs/<wid>/walkthrough.json`, `walkthrough.md`, `images/*` | **Pretty JSON (2 spaces) plus `\n`**; Markdown; image bytes. | Sync, **in place, not atomic** (walkthroughs.ts:108, 176-177), per `create_walkthrough`. | The SuperAgent's folder is 158 MB; the others are under 20 MB each. | walkthroughs.ts (from the manager). | The walkthrough routes. |
| `agents/<id>/browser/*.png`, `agents/<id>/screens/*.png` | PNG. | **The server only runs `mkdirSync` and picks the path** (manager.ts:5519-5521, 5777-5779). The desktop process writes the file through the browser bridge. | The SuperAgent's screens folder is 28 MB. | Desktop main process (Tam's half). | `/api/agents/:id/browser-shots/:file`. |
| `attachments/<agentId>/<id>`, `channel-attachments/<channelId>/<id>` | Image bytes. | Sync, create-only (`flag:'wx'`, attachments.ts:61); `copyFileSync` with `COPYFILE_EXCL` when a channel image is adopted (attachments.ts:97). | 13 MB. `channel-attachments/` does not exist yet. | Attachments (the upload routes). | Attachment routes; prompt image paths. |
| `work/owners.json` | **Pretty JSON (2 spaces), no trailing newline.** | Sync, atomic, only when dirty (workOwners.ts:107-115), on branch and commit notes from the Work refresh. | 128 KB. | WorkOwners, through WorkService (work.ts:377, 398, 820, 901). | WorkOwners, once (workOwners.ts:41). |
| `work/merges.json`, `issue-links/fast-forwards.json` | Pretty JSON (2 spaces), no trailing newline. | Sync, atomic, only when a merge record is new or filled in (`MergeRecords`, work.ts:180-219). | 67 KB and 116 KB. | MergeRecords (WorkService; IssueLinks' `localMerges`). | MergeRecords. |
| `logs/server.log`, `logs/stalls.log`, `logs/updater.log` | Text. They rotate to `.1` at 2 MB for server.log, the configured max for stalls.log, and 512 KB for updater.log (`RotatingFile`, stallLog.ts:90-113, 188, 317; updaterLog.ts:10). | **Sync `appendFileSync` per line.** server.log takes every console line from the server (`keepServerOutput`, index.ts:29). | 98 KB, 1.5 KB and 1.7 KB. | stallLog.ts, updaterLog.ts. | People; `/api/health` reads none of them. |
| `logs/profiles/stall-<ts>.cpuprofile` | JSON CPU profile. | Async `fs.promises.writeFile` per long stall (stallLog.ts:253-260). | 1 file. | StallWatchdog. | People. |
| `git-hooks/*` | Shell scripts, including `pre-push`, the force-push guard. | Sync, rewritten only if the content changed (pushGuard.ts:271), at manager start (manager.ts:444). | 348 KB. | pushGuard.ts. | git, through `core.hooksPath` in agents' environments. |
| `browser-bridge.token` | Text, mode 0600. | Sync, at start (browserBridge.ts:271-273, index.ts:47). | 64 B. | index.ts. | The desktop main process. |

### Under ~/.podcode, but outside this half (Tam's) or not written by the server

| Path | Owner | Notes |
|---|---|---|
| `machines.json`, `remote.json` | machineStore.ts:106-108, remoteAccess.ts:188-190 | Pretty JSON, mode 0600, atomic; 447 B and 100 B. |
| `restart-slot/` | restartSlot.ts:64-76, 191-205, 609 | Pretty JSON plus `\n` with fsync. A worker script and a log per slot: **3.0 GB**. |
| `archive/agents/` | agentArchive.ts:124-255, agentHome.ts:404 | Removed agents' homes, worktrees and transcripts, moved or copied there: **9.0 GB**. |
| `backups/` | storageCleanup.ts:323, 424 | Storage-cleanup backups with `manifest.json`: **2.6 GB**. |
| `worktrees/` | worktrees.ts through the manager (manager.ts:435) | Git worktrees: 254 MB. |
| `agents/<id>/workspace/` | Agents themselves | The working folder of an agent with no project: up to 3.3 GB each, and most of `agents/`'s 10 GB. |
| `agents/<id>/history/` | dream.ts:632 | Memory backups before a dream. |
| `heavy/` (empty), `state.json.pre-multi-project` (2.0 MB, 2026-11-10) | **No writer at 862e11e** (grep for both names found none) | Left over from older builds. |
| `.DS_Store` | Finder | Not PodCode's. |

Outside the data folder: `mergeIssue.ts` writes its lock in the repo's git common dir (`podcode-merge.lock`,
mergeIssue.ts:44) and its log in `os.tmpdir()` (mergeIssue.ts:131). reviewSandbox.ts writes its logs in a `mkdtemp`
folder (reviewSandbox.ts:182-183).

### What this means for Rust

- **The hot synchronous I/O is in four places:**
  - the transcript append per streamed entry;
  - the server.log append per console line;
  - SuperStore's two-file re-read on every call, and its two-file write on every change;
  - the per-prompt re-reads of soul.md, memory.md, user.md and the notes and decisions.

  The state.json write is already async and debounced. Its cost is the 4.6 ms stringify of a file that is
  98% mail history.
- **SuperStore is the easiest store to move.** It keeps no in-memory state, so the files are the source of
  truth and every call returns fresh copies. A Rust owner of `super.json` and `issues.json`, behind the same
  44-method API, changes no aliasing. Node must then stop reading those files directly.
- **Byte compatibility per file** (Rhea's P1-P8, inventory-core-check.md section 3, agree with the table
  above). These would break a reader if Rust wrote the files differently:
  - compact versus pretty, and the trailing newline, per file;
  - JS number formatting: `10`, not serde_json's `10.0`;
  - lone UTF-16 surrogates in old transcripts;
  - key order, and dropping undefined fields;
  - mode 0600 on the tmp file before the rename;
  - super.json written before issues.json.
- **Transcripts and channels are upsert logs with a shallow merge.** A Rust reader must merge each line
  over the last (`{...prev, ...entry}`), not keep only the last line. The id probe needs compact
  `"id":"<uuid>"` with no space after the colon.
- **One owner per file during the strangler phase.** The state.json generation guard and the
  SuperStore read-modify-write are both in-process only. Two writers would lose updates. Only `.dream.lock`
  (`wx`) and the merge lock are safe across processes.

## (e) /api/comms tool dispatch

How a tool call flows:
- Agent CLI → stdio MCP (comms/mcp.ts) → `POST /api/comms {tool, args}` with `Authorization: Bearer
  <token>` (mcp.ts:15-26) → `manager.commsCall` (manager.ts:4192) → `commsTool` (manager.ts:1736).
- `commsCall` may wrap the result as `{ podcodeMidTurnMail: string, result }` (tools.ts:70,
  manager.ts:4198), for urgent mail waiting for the caller's turn (ACH-149).

`commsTool` (manager.ts:1736-1886) runs in this order:
1. **Who is calling:** the token is looked up in `sideTokens`, then `tokens` (manager.ts:1738-1740);
   an unknown token is a 401.
2. **Legacy names:** old goal names are mapped by `canonicalTool` (tools.ts:49, manager.ts:1742).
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
| `list_goals`, `add_goal`, `update_goal`, `complete_goal` | legacy names of the issue commands (ACH-D38) | tools.ts:677-680 | mapped by canonicalTool (tools.ts:49) to the issue commands |

## (f) Coupling notes and strangler seams

Every count below comes from a grep over the 862e11e tree, and each one names its pattern so it can
be rerun.
- `this.store.<x>`: occurrences of `this\.store\.[a-zA-Z]*`, so method calls are included.
- Rhea's lower figures (Mailbox 64, Channels 38) counted differently, which explains the gap.

### Import graph (server-internal; `shared/` left out)

| Module | Imports (server) | Imported by (core) |
|---|---|---|
| manager.ts | 51 modules (`from './...'`, unique): every core file plus the engines, worktrees, github, checks, sandbox, merge, restart slot, browser bridge and machines' paired mail | app.ts, index.ts only |
| app.ts | manager, hub, machines, remoteControl, terminals, usage, userAuth, stallLog, storage routes, fileList, projects and 7 more | index.ts |
| store.ts | comms/threads, config, superAgent (**type only**: `SuperEvent`, store.ts:3) | manager, Mailbox, Channels, RefMentions, index.ts |
| superAgent.ts | errors | manager, store (type) |
| comms/mailbox.ts | errors, staleMail, store | manager; Channels (type) |
| comms/channels.ts | mailbox (type), store, threads, errors, agents/describe, agents/runner (types) | manager |
| projectRefs.ts | agentHome (`looksSecret` only) | manager, notesApi, issueLinks, staleMail, comms/tools |
| dream.ts | agentHome, userProfile (**type only**), errors | manager, userProfile |
| userProfile.ts | agentHome, dream (`distinctive`), errors | manager; dream (type) |
| work.ts | workOwners, projects, dataDir, envHygiene, workspace, errors | manager, issueLinks |
| hub.ts, workOwners.ts, promptQueues.ts, comms/threads.ts | **none** | |
| wakeups.ts | errors | manager |
| comms/staleMail.ts | projectRefs (pure helpers) | mailbox |

What the graph says:
- **The graph is a star.** Only manager.ts (and app.ts and index.ts above it) imports the whole tree.
  Nothing below the manager imports it back.
- **There are no runtime cycles.** dream and userProfile point at each other, but dream's side is type only.
- **The leaves are cheap first ports**, because each ports with its own tests and nothing else moves with it:
  - hub, workOwners, promptQueues and threads have no server imports;
  - wakeups and superAgent import only `errors`;
  - staleMail imports only projectRefs' pure helpers.

### manager.ts regions (from its `// ----` dividers)

| Lines | Region | What it touches |
|---|---|---|
| 1-338 | Module helpers; the restart slot's decision entry (210-338) | restartSlot |
| 339-881 | 41 fields; the constructor wires every collaborator (431-558); `init` (560-638); project codes and the refs prompt text (656-812); `snapshot`, models, `shutdown` | everything |
| 882-1704 | Agents: create, update, remove, engine switch (1183-1241), the send pipeline (1318-1386), attachments, tool tracking (1421-1445), stop, `newSession`, entries, commands, approvals | Store.agents, runners, queues, homes |
| 1705-1732 | Channels wrappers | Channels |
| 1733-2107 | `commsTool` dispatch (1736) and the message tools, lessons, `publishMessage` | everything, by tool |
| 2108-2302 | Runners: `runnerFor` (2110), `execution` (the comms token, `preparePrompt`, 2140-2193), `promptContext`, profile and memory reads | runners, tokens, homes, refs, profile, Mailbox |
| 2303-2362 | Memory and dreaming wrappers | homes, Dreamer |
| 2363-2618 | SuperAgent view, `publishSuper` (2393), `take_action` and its approval gates | SuperStore, watcher, hub |
| 2619-3194 | Restart slot, local update, `superCommand` (2883-3116), `wakeSuper`, `addIssue`, `listAgents` | restartSlot, SuperStore, Store |
| 3195-3365 | Mail with paired Macs and devices (ACH-112) | Mailbox, machines (Tam's half) |
| 3366-4497 (no divider; inferred) | Claims and review: `settleClaims`, lapse warnings, `claimTool` (3707), `createIssues`, `issueFeed`, leads (3944-4080), mid-turn mail (4109-4191), `commsCall` (4192), claim touches and claim prompts (4271-4497) | SuperStore (most of its 101 sites), Mailbox, runners |
| 4498-4609 | Engine limits (ACH-204) | usage |
| 4610-5241 | Wake-ups (`wakeTool` 4617, `idleTick` 4688, `deliverWakes`), review reservations, issue and routine CRUD, asks, undo, side answers, `superTick` (5203) | SuperStore, watcher, Mailbox |
| 5242-5495 | User profile; **`hooksFor` (5326-5466)**, the runner-to-state bridge; approvals | Store.agents, hub, Channels, Mailbox, claims |
| 5496-5794 | Browser tools; eyes (gh, `run_check`, review sandbox, merge, app screenshot) | browserBridge, github, checks, reviewSandbox, mergeIssue |
| 5795-5848 | Walkthroughs | walkthroughs.ts |
| 5849-6095 | Whereabouts, **`onTurnEnd` (5944)**, idle close, `addEntry` (6090) | runners, Store, claims, Dreamer |
| 6096-6211 | Projects and settings | Store, hub |

Where the manager could split, each piece keeping its own fields:
- the runtime (agents, runners, hooks and turn end);
- comms dispatch (commsTool, messages and side answers);
- the SuperAgent and claims (claims, leads, wake-ups and superCommand);
- eyes (gh, checks, sandbox and merge), which are mostly async child processes already, behind a narrow interface;
- the restart slot and update.

The claims block is the most entangled. It reads runner state (`busy`, `podcodeTurns`, `toolsInFlight`) and
Mailbox state (`pending`, `stopped`) synchronously.

### Shared in-memory state

1. **Store's public fields** (store.ts:69-77): agents, projects, settings, messages, conversations,
   superPending, channels and posts. There is no accessor API, so callers mutate the fields and the
   objects in them directly.
   - Each module's `this.store.<x>` count (occurrences, method calls included):
     - **manager 261**: agents 121, projects 45, save 27, settings 25, messages 20, conversations 6,
       readEntries 4, dataDir 4, channels 3, superPending 2, flush 1, entryNearEnd 1, deleteTranscript 1,
       appendEntry 1;
     - **Mailbox 77**: messages 40, conversations 16, settings 6, agents 5, flush 4, save 3, projects 3;
     - **Channels 41**: posts 11, agents 11, channels 9, savePost 4, save 2, projects 2, messages 1,
       deletePosts 1;
     - **RefMentions 5**.
   - Closures capture the Store too: WorkService (`agents`, `messages`, manager.ts:445-453), PullRequests,
     NotesApi, IssueLinks, Dreamer (`agent`, `entries`, manager.ts:494-510) and SuperWatcher.
   - `Agent` objects are mutated in place, for status, activity, currentTask, context and queued (for
     example `hooksFor`, 5353-5400). They are then broadcast whole.
2. **The manager's 41 Maps and Sets**, none persisted, grouped by role:
   - runner lifecycle: `runners`, `idleTimers`, `tokens`, `sideTokens`, `engineSwitching`, `switchWaiters`,
     `processCost`, `toolsInFlight`, `sendLines`, `sendsUnderWay`, `sendsTaken`;
   - approvals: `approvals`;
   - claims and review: `claimRenewedAt`, `claimPromptedFor`, `claimSuggested`, `claimTurns`, `claimTouches`,
     `claimToolWork`, `lapseWarnTurns`, `lapseWarned`, `lapseWarnedProgress`, `resumePending`, `splitNoticed`,
     `reviewReservations`, `turnActivityAt`, `folderBranches`, `reservedAsks`;
   - turn kind: `podcodeTurns`, `userWakesSent`, `pairedTurn`, `midTurnHints`;
   - caches and running jobs: `memoryVersions`, `branches`, `feedSeen`, `stuckNoted`, `sandboxPending`,
     `checksRunning`, `sandboxesRunning`, `mergesRunning`, `atLimitRereads`, `atLimitAskedAt`.

   These are the reason comms dispatch cannot leave the process that owns the runners:
   - `commsTool` resolves the caller through `tokens` and `sideTokens` (1738-1740; the lookup is a linear
     scan, see Rhea's T4);
   - `midTurnMail` reads the runner and Mailbox state;
   - the claim tools read `podcodeTurns` and `toolsInFlight`.
3. **Broadcasts come from the mutator, never from the Store.**
   - The manager calls `this.hub.broadcast` directly at **24 sites**.
   - Dreamer and Channels broadcast through callbacks the manager hands them (manager.ts:501, 551).
   - store.ts has no hub reference.
   - A slice that takes over a piece of state must also emit its events, or the UI goes stale.
4. **Timers that drive state:**
   - `superTick` every 60 s (manager.ts:629);
   - the restart poll (2754);
   - per-agent idle close (6065);
   - the Store save debounce of 150 ms (store.ts:141);
   - the PromptQueues debounce of 250 ms (promptQueues.ts:190);
   - SuperWatcher's debounce (superAgent.ts:1594);
   - the dream timeout (dream.ts:1150);
   - the WS ping every 30 s (app.ts:801).

   Mailbox has no timers. It is drained by `ready` hooks, `closed` hooks, `superTick` and `setImmediate`
   calls in the manager.

### The interfaces at each cut, and how wide they are

| Candidate slice | Interface today | Width | Sync calls that would have to become async |
|---|---|---|---|
| **Transcripts** (`transcripts/*.jsonl`: append, tail cache, full read, probe) | Store's transcript methods | **7 manager sites**: `appendEntry` 1, `entryNearEnd` 1 and `deleteTranscript` 1, plus `readEntries` 4 (Dreamer's `entries` callback 495, the engine-switch handoff 1207, the entries route 1601 and `read_transcript` 2859). Outside the Store, RefMentions scans the files (refMentions.ts:99) and the agent archive copies one on remove (agentArchive.ts:236, from manager.ts:1268). | Only `readEntries`: the route, `read_transcript` and Dreamer could await it, but the handoff at 1207 is inside a sync builder. The append is fire-and-forget. **This is the narrowest cut.** It also removes the per-entry `appendFileSync` from the event loop. |
| **Project notes and decisions** (ProjectRefs plus NotesApi) | ProjectRefs methods | 16 manager sites (12 methods); NotesApi (4 routes); IssueLinks; staleMail's pure helpers; comms/tools (`looksSecret`, ids) | `refsText` in `preparePrompt` (sync today), and the ref tools (already in async `commsTool`). Disk-backed with no in-memory state. |
| **SuperStore** (`super.json`, `issues.json`) | 44 methods | **101 manager sites**; SuperWatcher; IssueLinks | Many: `claimTool` (3707) and `settleClaims`, `warnLapsing` and `issueFeed` are synchronous and call it in loops. Self-contained and disk-backed (see (d)). The width is the cost, not the coupling. |
| **Hub / `/ws` fan-out** | `broadcast(event, forLocal?)`, `broadcastRemote`, `broadcastLocal` (hub.ts:29-56) | One-way, fire-and-forget: 24 manager sites, plus 5 in Channels and 6 in Dreamer through their callbacks | None. Remote-device `view()` filtering (hub.ts:17) comes along (Tam's half). |
| **Comms core** (Store messages and conversations, Mailbox, Channels) | Mailbox: `Delivery`, **13 callbacks** (mailbox.ts:11-25, wired at manager.ts:515-548), plus 37 Mailbox methods at 70 manager sites. Channels: `ChannelHost`, 3 callbacks (channels.ts:25-32), plus 23 methods at 28 sites. | About 100 calls in, 16 callbacks out, plus shared Store fields (Mailbox 77, Channels 41, manager's `messages` and `conversations` 26) | `mailbox.pending` (11 sites) and `mailbox.stopped` (10) are read synchronously inside `hooksFor` and the claim and mid-turn code. `Delivery.ready`, `hold` and `urgent` call back into runner state synchronously. **Not a first cut.** The Store fields need a command API first (Rhea's C1), and the sync queries need to become pushed state or async. |
| **Runtime** (runners, `hooksFor`, `onTurnEnd`, claims) | The rest of the manager | Everything | Last. It holds the 41 maps. |
| **HTTP front** | `apiRoutes()` table (app.ts:299), **89 distinct manager members used by app.ts** | 127 routes (see (b)) | None. A Rust front can serve the routes it owns and proxy the rest to Node, route by route, with no change to the manager. |

**Recommended cut order, by coupling.** It agrees with Rhea's C1-C6 on the comms core.
1. Pure leaves as a Rust crate with differential tests: wakeups, staleMail, threads, mentions and the
   heading parsers.
2. The HTTP and WS front as the strangler, proxying unported routes to Node.
3. Transcripts.
4. ProjectRefs and NotesApi.
5. SuperStore.
6. The comms core, after Store gets a command interface.
7. The runtime.

Rule for steps 3-5: **one owner per file** (see (d)). Node must stop reading and writing a file in the
same change that hands it to Rust.
