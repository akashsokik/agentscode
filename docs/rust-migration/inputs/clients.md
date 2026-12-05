# PodCode backend client inventory (ACH-252 part 5)

Read-only inventory of commit `dbd4cc5379c2eb5e94c8e546789b09ea9df3e6de` (main). Route definitions were cross-checked against `server/app.ts`, its routers and `server/remoteServer.ts`; client references below are source callsites, not inferred from route names.

## 1. HTTP clients and routes

### Web renderer (`web/api.ts` is the shared HTTP client)

`web/api.ts:68-79` defines `request()` (JSON methods, optional body/signal, 204 handling, `ApiError`); `:100-110` defines binary image upload (`application/octet-stream`, filename header). The API wrapper inventory is exhaustive in `web/api.ts:122-279`; primary consumers include:

- **Bootstrap/live data and agent sessions:** `GET /api/state`, `GET /api/refs`, `GET /api/agents/:id/entries[?from=]`, `GET /api/agents/:id/commands`, `POST /api/agents/:id/messages`, `POST /api/agents/:id/attachments`, `GET /api/agents/:id/attachments/:file`, `POST /api/agents/:id/{stop,seen,new-session}`, `POST /api/agents`, `PATCH /api/agents/:id`, `DELETE /api/agents/:id?worktree=`. Wrappers: `web/api.ts:128-169`; request queue delivery: `web/sendQueue.ts:17-24`; initial state/reconnect/feed reducer: `web/store.ts:419-452`; transcript hydration/reconnect: `web/store.ts:114-156`; UI send/stop/seen: `web/panes/Composer.tsx:242,461,486`, `web/panes/AgentPane.tsx:43`. The send queue coalesces/retries sends and waits for matching WS entry (`web/sendQueue.ts:1-62`), so preserving idempotent `sendId` behavior matters.
- **Agent memory, profile, dreams:** `GET/PATCH/DELETE /api/agents/:id/memory[/... ]`, `GET /api/agents/:id/dreams`, `POST /api/agents/:id/{dream,dreams/:dreamId/undo,soul-proposal}`, `POST/PATCH/DELETE /api/profile[/... ]`, `POST /api/profile/proposals/:id`, `GET /api/dream-stats`. Wrappers: `web/api.ts:170-188,211`; consumers `web/dialogs/UserProfile.tsx:86,109,131`, `web/dreams.ts:...` (dream reads/actions), and `web/notes/NotesView.tsx` (refs).
- **SuperAgent / issue backlog:** `POST /api/super`, `POST /api/super/asks/:id`, `POST/PATCH/DELETE /api/super/issues[/...]`, `POST /api/super/issues/:id/{move,retry,release,cancel}`, routines CRUD and `/api/super/log/:id/undo`. Wrappers: `web/api.ts:190-205`; issue page writes include `web/issues/IssuesPage.tsx:172`, `web/issues/IssueBoard.tsx:87-88`, `web/issues/view/issueWrites.ts:28-29`; right-panel writes in `web/panes/SuperPanel.tsx` (issue/routine action handlers).
- **Channels and conversations:** channel CRUD, posts GET/POST, attachment POST/GET, seen POST, and `POST /api/conversations/:id/stop`. Wrappers: `web/api.ts:213-225`; send outbox `web/sendQueue.ts:17-24`; channel posting UI `web/panes/ChannelComposer.tsx`, read/seen `web/panes/ChannelPane.tsx:123`.
- **Projects, files, git and terminals:** project CRUD and lead PATCH; `/api/files/{tree,read,list}`, `/api/git/{status,diff}`, `/api/fs[ /mkdir]`; terminal list/create/busy/delete. Wrappers: `web/api.ts:228-251`; file pane `web/panes/FilePane.tsx:50,128`; mention-file picker `web/composer/catalog.ts:56,72`; terminal actions `web/terminal/actions.ts:164,188,280,290`.
- **Work, PRs, references, usage, settings:** `/api/work[/changes|diff|cleanup]`, `/api/github/prs[/detail]`, `/api/refs[/search|:id|:id/issues]`, `/api/usage/:engine[/refresh]`, machine PR/usage variants, model refresh, settings PATCH. Wrappers `web/api.ts:123-144,254-260`; polls `web/work/workData.ts:38-48`, `web/prs/prsData.ts:37-68`, `web/right/overviewData.ts:...`, `web/ui/UsageFooter.tsx:181`.
- **Storage, remote administration and paired devices:** storage GET/cleanup/reveal; remote GET/PATCH, pairing POST/DELETE, local-network GET, devices DELETE; machines GET/CRUD/reconnect and folder listing. Wrappers `web/api.ts:123-127,263-279`; settings consumers in `web/panes/StorageSettings.tsx`, `web/remote/RemoteAccessSettings.tsx`, `web/remote/MachinesSettings.tsx`.
- **Walkthroughs and browser shots:** `GET /api/agents/:id/walkthroughs[/id[/markdown|/images/:file]]`, `DELETE /api/agents/:id/walkthroughs/:id`, `GET /api/agents/:id/browser-shots/:file`. API URL helpers: `web/api.ts:82-96,207-209`; rendered in `web/panes/WalkthroughPane.tsx:39,163` and `web/panes/Transcript.tsx:343-344`.
- **Browser auth:** non-Electron browsers POST `/api/auth/socket-ticket` before opening `/ws`; Electron directly connects. `web/browserAuth.ts:3-13`.

The individually declared generic route wrappers (method/path/body) are the most reliable migration checklist: `web/api.ts:122-279`. Dynamic path IDs are URL-encoded inconsistently in older wrappers (e.g. agent IDs at `:147-169`); preserve current behavior or deliberately normalize with compatibility tests.

### Electron main process

- `GET /api/health`, with `GET /api/state` fallback for older servers, checks readiness before showing the window: `electron/main.ts:97-107`.
- Renderer-error reporting is sent through the preload/IPC bridge and exposed by health; it is not a separate Electron HTTP client (`electron/main.ts:53,461`; `electron/rendererErrors.ts:...`).
- In dev, Electron's `electron/bridge.ts:165-195` opens `ws://127.0.0.1:<port>/browser-bridge` with `x-podcode-bridge`; JSON browser bridge events and binary frames are sent at `:167-174`.

### Agents' MCP stdio client

Every agent starts `server/comms/mcp.ts:15-27`, which POSTs `{tool,args}` to `http://127.0.0.1:<PORT>/api/comms` with `Authorization: Bearer <token>` and a per-tool timeout. Launch config (command/args/token env) is `server/comms/tools.ts:696-710`; `server/config.ts:20-41` defines `COMMS_MCP_ENTRY`, `COMMS_SERVER`, `NODE_RUNTIME`. Tool names/schemas live in `server/comms/tools.ts`:

- Shared agent tools: `list_agents`, `engine_usage`, `send_message`, `reply`, `read_messages`, `set_task_summary`, `remember`, `forget`, `delegate_task`, `list_delegations`, `report_result`, channels, notes/decisions, issue claiming, wake-up and browser tools. `COMMS_TOOLS` array: `server/comms/tools.ts:31-43`; tool registration starts `:435`; key registrations `list_agents :448`, `send_message :456`, `list_issues :655` (SuperAgent command, not shared tool). The actual callable set is role-dependent and enforced by manager (`server/manager.ts` comms dispatch), not by a second HTTP route per tool.
- SuperAgent-only commands (`create_agent`, issue CRUD, actions, routines, etc.) are registered by the same MCP server only in executive mode; registry: `server/comms/tools.ts:38-43,49-55,448-...`; remote `/api/comms` still authenticates token and the manager verifies role.

### Paired machines

The web UI calls the local machine's ordinary `/api/...` routes with namespaced IDs; it does not fetch the peer directly (`shared/machines.ts:1-7`). Local `server/machines.ts` forwards eligible operations to the paired server, including PR/usage/folder routes (`server/machines.ts:1111-1155`). The paired listener `server/remoteServer.ts` has its own bearer-token-protected API:

- Pairing and handshake: `POST PAIR_PATH`, `GET HELLO_PATH`, `POST PROVE_PATH` (`server/remoteServer.ts:267-298`).
- Agent/project/terminal surface: `PATCH /api/agents/:id`, `PATCH /api/projects/:id`, `POST /api/terminals` wrappers `:301-345`; `GET /api/state`, agent create/message/delete, project create, folders, dreams/undo, PR detail, remote-message collection and archive `:347-480`.
- Remote client bridge calls `/api/remote/hello`, `/api/remote/prove`, `/api/remote/messages`, `/api/remote/pending`, `/api/remote/messages/:id/collected`; callsites `server/machines.ts` (search `HELLO_PATH`, `PROVE_PATH`, `REMOTE_MESSAGES_PATH`, `REMOTE_PENDING_PATH`) and remote client helpers `server/remote*.ts`.
- Local admin routes (not peer listener): remote status/update, create/cancel pairing, local-network check, list/revoke devices: `server/remoteControl.ts:213-245`; UI callers `web/remote/RemoteAccessSettings.tsx`, `MachinesSettings.tsx`.

## 2. WebSocket protocols

### Main event feed `/ws`

`web/store.ts:425-452` opens the authenticated socket (`web/browserAuth.ts:3-13`), parses each JSON frame as `ServerEvent` at `web/store.ts:439-444`, calls `onServerEvent` subscribers (`:305-311`) and reduces the event into state (`:263-302,313-417`). Types are defined at `shared/types.ts:1120-1160`:
`snapshot`, `build`, `agent`, `agentRemoved`, `memory`, `dream`, `soulProposal`, `profile`, `super`, `project`, `projectRemoved`, `entry`, `refs`, `message`, `conversation`, `channel`, `channelRemoved`, `post`, `approval`, `approvalResolved`, `settings`, `models`, `terminals`, `browserTabs`, `machines`.

The browser sends no application-level frames on `/ws`; it only performs the authenticated WebSocket handshake and receives events. Main feed consumers register with `onServerEvent` (e.g. `web/sendQueue.ts:55-63`, `web/remoteBrowser.ts:88`, plus cached/poller modules); event reduction explicitly ignores event types not requiring snapshot mutation, while subscribers may still consume them.

### Terminal `/ws/terminal/:id`

The page sends JSON `{type:'resize', cols, rows}` at `web/terminal/TerminalView.tsx:80`; binary frames are keystrokes at `:178`. Server sends binary output and JSON `{type:'exit', exitCode, signal?}` per `shared/types.ts:1113-1118`. Socket attachment is `TerminalView.tsx` (see file around socket setup); terminal creation/deletion metadata uses HTTP `POST /api/terminals`, `GET /api/terminals`, `GET /api/terminals/busy`, `DELETE /api/terminals/:id` (`web/api.ts:248-251`).

### Paired browser stream `/ws/browser/:tabId`

Remote viewer sends JSON `{t:'size',w,h,dpr}`, browser input variants, `{t:'take-over'}`, `{t:'hand-back'}` (`web/remoteBrowser.ts:104-112,160-182`). It receives JSON `state` and `notice`, plus binary JPEG frames (`:114-131`). Server-to-Electron bridge `/browser-bridge` is a separate protocol, documented and typed in `electron/bridge.ts:1-18,33-46`; socket sends JSON `Outbound` and binary packed frames `:165-194`.

## 3. Server routes without a normal web call

Compared `server/app.ts` routes and mounted routers against `web/api.ts`, direct `fetch()` sites, Electron and scripts. These are not evidence of “dead”; several are control-plane, server-to-server, diagnostic or test/CLI endpoints and must be classified rather than blindly ported as UI routes:

- **Server-to-server/agent:** `POST /api/comms` (`server/app.ts:321-325`; used by `server/comms/mcp.ts:15-27` and `scripts/dream-eval/fake.ts:45`); `POST /api/push-guard/{redeem,check}` (`app.ts:315-319`; git hook shim); `/browser-bridge` WS (Electron dev bridge).
- **Electron/maintenance:** `/api/health` (`app.ts:179`, `electron/main.ts:97-107`, restart scripts), `/api/update/local` GET/POST (`app.ts:344-348`, UI in `web/api.ts:152-153` and update component), `/browser-auth-sw.js` (`app.ts:227`, service worker registration; confirm registration references before retiring).
- **Potentially test/CLI-only or specialist:** `GET /api/archive/agents` (`app.ts:340`; grep finds Settings archive UI or tests), `GET /api/agents/:id/browser-shots/:file` (transcript image), `GET /api/dream-stats` (Dream settings), all storage routes, files/git/fs, routes mounted from `server/*Routes.ts`. These have UI wrapper(s), so are not dead.
- **Legacy aliases:** `/api/super/goals...` retained for old clients; prefer preserve until version policy permits removal (`server/app.ts:485-488`). `/api/notes/:id/issues` aliases `/api/refs/:id/issues` (`app.ts:481`).
- **Remote-only listener endpoints:** pair/hello/prove and remote message queue endpoints in `server/remoteServer.ts:267-298,437-476`; not the same app listener, but required by paired machines.

A route should be considered unreferenced only after checking scripts, desktop main, browser bridge, service worker, MCP and remote listener. The inventory in `web/api.ts:122-279`, direct web fetches (e.g. `web/issues/view/issueLinks.ts:82`, `web/right/branchCommits.ts:18`, `web/right/overviewData.ts:33`, `web/panes/WalkthroughPane.tsx:39`), and server route declarations (`server/app.ts:179-699`; remote admin/listener above) are the migration crosswalk.

## 4. Minimum payload fields the renderer actually reads

These are practical minimums for the current web UI, not permission to remove fields: many are used by commands, forms, issue actions, accessibility labels, sorting, or remote forwarding. Derive from `shared/types.ts` plus consumers such as `web/store.ts`, `web/agentActivity.ts`, `web/issues/*`, `web/panes/Transcript.tsx`, `web/panes/CommsPane.tsx`, `web/sidebar/*`.

- **Snapshot** (`shared/types.ts:1076-1094`): `agents`, `projects`, `approvals`, `messages`, `conversations`, `channels`, `settings`, `engines`, `models`, `home`, `platform`, `profile`, `super`, optional `machines`. Store reads these in `web/store.ts:263-302,320-348`; sidebar, palette, settings, Comms and Issues consume them across `web/App.tsx`, `web/sidebar/Sidebar.tsx`, `web/ui/CommandPalette.tsx`, `web/issues/IssuesPage.tsx`.
- **Agent** (`shared/types.ts:64-...`): identity/name/engine/role/avatar/projectIds/worktree/home; status/activity/currentTask/sessionId/lastActiveAt/turnStartedAt/unread; costUsd/tokens/turns/queued/lastSummary/error; autonomy/model/effort/serviceTier/dreaming/instructions; optional waiting/usage/context/workingIn and issue/wake metadata. UI uses identity/engine/project/role to route and render; status/activity/task/lastActiveAt for list, title, palette and activity marks; sessionId/turns/usage/context for composer/status; cost/tokens/errors for transcripts and overview. Do not rely on nullable/optional fields being omitted uniformly.
- **Entry** (`shared/types.ts:872-892`): `id,agentId,ts,kind,text`, plus optional `tool`, `peer`, `turn`, `meta`, `channel`, `sessionStart`, `engineSwitch`, `images`, `mentions`. Transcript rendering uses all these discriminators (`web/panes/Transcript.tsx`, `web/activity.ts`); resume merges by id and preserves original timestamp (`web/store.ts:111-156,245-250`).
- **PeerMessage** (`shared/types.ts:733-767`): `id,conversationId,fromAgentId/fromName,toAgentId/toName,text,expectsReply,ts,status`; optional `replyTo,error,delegation,report,channelId,postId,redelivered,side,remote,midTurn,stop`. Comms/threads/outbox depend on status and ids; stop/mid-turn/side/remotes alter user-visible behavior (`web/panes/CommsPane.tsx`, `web/panes/ChannelPosts.tsx`, `web/sendQueue.ts`).
- **Issue** (`shared/types.ts:426-...`): `id,key,title,text,projectId,status,priority,labels,relations,order,createdAt,updatedAt,by`; optional `dueDate,parentId,branch,agentId,delegationId,claim,review,failed,batch,forUser,activity,notes`. Issue list/cards, board, detail, actions and selectors use these fields (`web/issues/IssuesPage.tsx`, `IssueInbox.tsx`, `IssueBoard.tsx`, `view/*`, `boardOverview.ts`).

## 5. Call frequency classes

- **Per keystroke/input/frame:** terminal binary input and occasional JSON resize; remote-browser input and JPEG frames; no REST request per ordinary keypress in chat typing.
- **Per message/turn:** agent send, channel post, image upload, approval resolution, stop/new-session, MCP tool call (`POST /api/comms` per tool invocation), terminal create/close, issue/agent/project mutations.
- **Per poll / invalidation:** main WS reconnect handshake/snapshot; Work poll (`web/work/workData.ts`, 60 s after ACH-238, refresh on invalidation); PR poll (`web/prs/prsData.ts`, page/count cadence); git status poll (`web/git.ts`, 5 s while visible); stale-build poll (`web/staleBuild.ts`, 30 s); right overview/produced reads (`web/right/overviewData.ts`); usage footer cadence (`web/ui/UsageFooter.tsx`); local update status poll (`web/sidebar/SidebarUpdate.tsx:133-138`). Hidden/idle/backoff behavior varies by poller; each has its own explicit cadence/visibility rules.
- **Per page open / focus / selection:** snapshot `/api/state` on initial bootstrap/reconnect; transcript entries once on opening and resume-window fetch after reconnect; channel posts on open/reconnect; memory/dream/ref/issue details on view or selection; tree/list/git reads when file views and mention pickers open.
- **Rare / user-triggered:** settings writes, pairing/revocation, cleanup, export/reveal, forced refresh of models/usage/PRs, routine/dream controls, walkthrough deletion, work cleanup and project/agent lifecycle actions.

## Caveats

- This file records inventory, not a claim that any endpoint is safe to remove. “No obvious web call” may still mean Electron, paired remote, maintenance, agent MCP, tests or scripts call it.
- The route wrappers cite endpoint definitions; for an exhaustive per-screen caller list, use `rg -n 'api\\.<method>\\(' web` at this commit and group results by route family.
- No source files were modified and no builds/tests were run for this read-only task.
