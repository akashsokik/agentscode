# ACH-252 cross-check of /tmp/ach252/clients.md (Kai, one pass, read-only)

Checked against a detached worktree of main dbd4cc5, since removed. Verdicts: RIGHT, WRONG or PARTLY.

## 1. Call sites (method and path at file:line)

| # | Eli's claim | Verdict | What the line holds |
|---|---|---|---|
| 1 | web/api.ts:68-79 `request()` JSON with 204 handling | RIGHT | `request(method, path, body, signal)`: fetch with a JSON body, 204 gives undefined, ApiError on !ok. |
| 2 | web/api.ts:100-110 binary upload | RIGHT | `upload()` POSTs `application/octet-stream` with `X-File-Name`. |
| 3 | `GET /api/state` wrapper | RIGHT | web/api.ts:128 `state: () => request('GET','/api/state')`. |
| 4 | `GET /api/refs` | RIGHT | web/api.ts:129. |
| 5 | `GET /api/github/prs[?refresh=1]` and the detail route | RIGHT | web/api.ts:131-132. |
| 6 | Composer.tsx:242 new session | RIGHT | `api.newSession(agent.id)`. |
| 7 | Composer.tsx:461 "send" | WRONG line | :461 is the New session MenuRow; the send is elsewhere (sendQueue). |
| 8 | Composer.tsx:486 stop | RIGHT | `onStop={() => ... api.stop(agent.id)}`. |
| 9 | AgentPane.tsx:43 seen | RIGHT | `api.seen(agentId)` when unread and focused. |
| 10 | sendQueue.ts:17-24 delivery | RIGHT | `deliver()`, which ends `taken: post?.id === send.id`. |
| 11 | UserProfile.tsx:86 profile POST/PATCH | RIGHT | `api.updateProfile` or `api.addProfile`. |
| 12 | IssuesPage.tsx:172 issue create | RIGHT | `api.addIssue({text, projectId, status})`. |
| 13 | IssueBoard.tsx:87 issue PATCH | RIGHT | `api.updateIssue(id, {status})`. |
| 14 | issueWrites.ts:28 | RIGHT | `writeIssue(id, patch)`, the shared issue PATCH path. |
| 15 | ChannelPane.tsx:123 channel seen | RIGHT | `api.channelSeen(channelId)`. |
| 16 | FilePane.tsx:50 and :128, files read and git diff | RIGHT | `api.readFile(root, path)` and `api.gitDiff(root, path)`. |
| 17 | catalog.ts:56 and :72 file list | RIGHT | `api.projectFiles({agent})` and `api.projectFiles({project})`. |
| 18 | terminal/actions.ts:164, :188 and :280 | RIGHT | `createTerminal(projectId, size)`, `createTerminal(..., from.id)` and `closeTerminal(id)`. |
| 19 | UsageFooter.tsx:181 usage | RIGHT | `usage`, `refreshUsage`, `machineUsage` and `refreshMachineUsage`. |
| 20 | browserAuth.ts:3-13 socket ticket | RIGHT | :5 `fetch('/api/auth/socket-ticket', ...)`. |
| 21 | electron/main.ts:97-107 `/api/health` | RIGHT | :100 `fetch(${ORIGIN}/api/health)`. |
| 22 | Direct fetches: issueLinks.ts:82, branchCommits.ts:18, overviewData.ts:33, WalkthroughPane.tsx:39 | RIGHT | `/api/issues/:id/decisions`, `/api/agents/:id/produced` (twice, the second with `?fresh=1`), and the walkthrough markdown URL. |
| 23 | MCP client: mcp.ts POSTs to `/api/comms` | RIGHT, but the path isn't in mcp.ts | mcp.ts fetches `endpoint`. The URL is `PODCODE_TOOLS_URL = http://127.0.0.1:${PORT}/api/comms`, set in server/comms/tools.ts:704. A port must keep that env var or change both. |

Score: 22 right, 1 wrong line.

## 2. "Server routes without a normal web call" (section 3): who actually calls each

Grepped at dbd4cc5 across web, electron, scripts, server/comms, server/pushGuard.ts, server/machines.ts and server/remoteServer.ts.

| Route | Eli | Actual callers | Verdict |
|---|---|---|---|
| `POST /api/comms` | MCP and scripts | tools.ts:704 (the MCP env), scripts/dream-eval/{fake,comms}.ts, scripts/stall-repro/run.ts | RIGHT; add stall-repro. |
| `POST /api/push-guard/{redeem,check}` | the git hook shim | server/pushGuard.ts writes the hook that calls them | RIGHT. Called from every agent's git push, so it must be ported. |
| `/api/health` | Electron and restart scripts | electron/main.ts, electron/rendererErrors.ts, scripts/restart-desktop.sh, scripts/stall-repro/run.ts | RIGHT. |
| `/browser-auth-sw.js` | "confirm registration before retiring" | The inline page script in server/app.ts:216: `navigator.serviceWorker.register('/browser-auth-sw.js')` | IS USED. Any non-Electron browser registers it, so it must be ported. |
| `GET /api/archive/agents` | "Settings archive UI or tests" | server/machines.ts and server/remoteServer.ts: the paired-machine path. No web caller. | WRONG reason. It's a peer-to-peer route; dropping it breaks paired Macs. |
| `/api/update/local` GET/POST | the update UI | web/api.ts; SidebarUpdate.tsx polls it | RIGHT. |
| `/api/super/goals...` aliases | legacy, keep | No caller in this repo | RIGHT that nothing here calls them. Keep only if old paired builds or old clients matter (a version-policy call). |
| `/api/notes/:id/issues` alias | legacy | No caller in this repo | Same as above. |
| `/browser-bridge` WS | Electron dev bridge | electron/bridge.ts and server/remoteServer.ts | RIGHT; it's also referenced by the remote listener. |
| `/api/dream-stats`, browser-shots | have UI | web/dreams.ts, web/dialogs/Dreaming.tsx; web/panes/Transcript.tsx | RIGHT. |

## 3. WebSocket message types (`/ws`)

| Claim | Verdict | Evidence |
|---|---|---|
| The 25 ServerEvent types listed | RIGHT | The union in shared/types.ts (~1120-1160) has exactly those 25. `exit` belongs to the terminal socket (TerminalServerMessage, :1118). |
| The store reduces them (web/store.ts) | PARTLY | web/store.ts handles 23 types. `refs` is consumed by web/notes/refsState.ts, and `browserTabs` by web/remoteBrowser.ts and web/work/graphRows.ts through onServerEvent. A port must still emit both. |
| The browser sends no application frames on `/ws` | RIGHT | web/store.ts has no `.send(` on the main socket. |
| Terminal socket: JSON resize out, JSON exit in, binary both ways | RIGHT | TerminalView.tsx:80 sends `{type:'resize',cols,rows}`; shared/types.ts:1117-1118. |

## 4. Minimum payload fields: 5 spot checks

| Claim | Verdict | Evidence |
|---|---|---|
| Snapshot fields at shared/types.ts:1076-1094 | RIGHT | Line 1076 is `export interface Snapshot`. Its fields are agents, projects, approvals, messages, conversations, channels, settings, engines, models, home, platform, plus optional profile, super and machines. Note that profile and super are optional in the type but read without guards in places. |
| Entry fields at :872-892 | RIGHT | id, agentId, ts, kind, text, then optional tool, peer, turn, meta, channel, sessionStart, engineSwitch, images, mentions. |
| PeerMessage at :733 | RIGHT | Line 733 is `export interface PeerMessage`. |
| Issue at :426 | RIGHT (name) | Line 426 is `export interface SuperIssue` (not `Issue`). |
| Agent at :64 | RIGHT | Line 64 is `export interface Agent`. |

## 5. Frequency ranking

It's plausible, with one correction. The poll intervals in code:
- web/git.ts:16 POLL_MS = 5000 (createVisiblePoll, visible only);
- web/staleBuild.ts:64 every 30 s;
- web/work/workData.ts:87 WORK_POLL_MS = 60 s;
- web/ui/UsageFooter.tsx:27 POLL_MS = 60 s;
- web/prs/prsData.ts:85 pollInterval(pages, counts), falling back to COUNT_POLL_MS = 30 min (shared/prs.ts:244);
- web/sidebar/SidebarUpdate.tsx:138, LOCAL_UPDATE_POLL_MS = **3 s** (shared/updates.ts:204).

The fastest HTTP poller is the local update status at 3 s, not git's 5 s. It belongs at the top of the per-poll class. Check when that interval is active before porting, since the Rust route must be cheap.

## Corrections Dee must apply

1. Composer.tsx:461 is the New session menu, not send; send goes through web/sendQueue.ts.
2. `/api/comms`'s URL comes from `PODCODE_TOOLS_URL`, set at server/comms/tools.ts:704, not a literal in mcp.ts.
3. `/browser-auth-sw.js` is in use: it's registered by the inline page script at server/app.ts:216. Port it.
4. `GET /api/archive/agents` is a paired-machine route (server/machines.ts and server/remoteServer.ts), not a Settings or test route. Port it with the remote surface.
5. `/api/push-guard/{redeem,check}` is hit on every agent git push through the hook. Treat it as hot-path control plane.
6. `refs` and `browserTabs` events are consumed outside the store reducer (refsState.ts, remoteBrowser.ts, graphRows.ts). Keep emitting them.
7. The fastest poll is SidebarUpdate's 3 s local update status, not git's 5 s.
8. Name the type SuperIssue, not Issue.
9. The `/api/super/goals` and `/api/notes/:id/issues` aliases have no caller in this repo. Dropping them depends only on old paired builds; decide that in the version policy.
