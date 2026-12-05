# ACH-252 cross-check of inventory-edges.md (Tam), against main dbd4cc5

Reviewer: Ivy. Read-only, on a `git archive dbd4cc5` export (/tmp/ivy-x-dbd4cc5). Tam's file and the repo are unchanged.
Verdict: **mostly right, with corrections**. All the LOC counts are right, and so are most citations. But the
child-process list misses 18 call sites, including two whole engine-CLI users (dream.ts, models.ts).
The Electron section has one claim that is wrong for a Rust migration (keeping the parentPort IPC
contract), and the MCP runtime is not "plain Node".

## 1. LOC and citations

LOC: all 42 counts in the §1 table match `wc -l` on dbd4cc5 (server/agents/*, processTracker 370, terminals 377,
machines 1480, restartSlot 641, comms/tools 731, electron/main 583, browser 788, and the rest). **Right.**

| # | Citation in Tam's file | Code at dbd4cc5 | Mark |
|---|---|---|---|
| 1 | claude.ts:32-45 spawn adapter | `spawnClaudeCodeProcess` spawns `options.command/args` with 3 pipes, reports pid | right |
| 2 | claude.ts:513-526 `.return()` closes the CLI | `shutdown()`: `q.close()`, `q.return()` waits for subprocess exit | right |
| 3 | claude.ts:543-568 options, `pathToClaudeCodeExecutable` | 565 `pathToClaudeCodeExecutable`, 568 `spawnClaudeCodeProcess`, 562 `mcpServers` | right |
| 4 | codex.ts:81-96 `exec --json` / `exec resume ... -` | `codexArgs`: `['exec', ...]` or `['exec','resume',...,sessionId,'-']`, MCP via `-c` | right |
| 5 | codex.ts:210-225 stdin prompt, JSONL stdout; SIGINT then SIGKILL 4s, dispose TERM then KILL 4s | 210 spawn, `stdin.end(prompt)`, readline; 138-141 and 163-164 | right |
| 6 | orcacode.ts:61-72 `--json --prompt-file --max-steps [--mcp-config] [--resume]` | exactly that; approvals `--approvals stdio` only in ask mode (line 34) | right |
| 7 | orcacode.ts:265-285 0600 temp prompt/MCP files, stdin only when asking | 269-270 mode 0o600; 282 `stdio: [asks ? 'pipe' : 'ignore', ...]` | right |
| 8 | antigravity.ts:16-18, 101-104, 339-353 `agy acp [--sandbox]`, ACP over stdio | right; MCP in `session/new` / `session/resume` (393-410); cancel, TERM, KILL after 4s (284-293) | right |
| 9 | config.ts:30 `COMMS_MCP_ENTRY`; config.ts:19-20 PORT 4320, HOST 127.0.0.1 | lines 30, 19, 20 | right |
| 10 | config.ts:17-41 NODE_RUNTIME "launch plain Node for the comms MCP child" (§2 and §4) | in the desktop app it is `{command: PODCODE_NODE, env: {ELECTRON_RUN_AS_NODE: '1'}}`, the **Electron binary run as Node** (config.ts:39-41), not a separate Node | **wrong (description)** |
| 11 | mcp.ts:15-24 POST with `Authorization: Bearer` | the endpoint is `PODCODE_TOOLS_URL` set to `http://127.0.0.1:${PORT}/api/comms` (tools.ts:704); per-tool timeouts | right |
| 12 | tools.ts:438 `createCommsMcpServer`; 695-714 launch config | 438 right; `commsMcpConfig` 699-708, `codexCommsConfig` 710-717 | right |
| 13 | tools.ts "Tool list: lines 448-719" | tools are 448-693 (common 448-587, browser loop 590-598, eyes 601-623, SuperAgent 625-693, 62 `registerTool`); 695-717 are launch configs | wrong (range) |
| 14 | app.ts:321 `/api/comms`; userAuth.ts:102 open route | 321 route; 102 `OPEN_ROUTES` includes `POST /api/comms` | right |
| 15 | terminals.ts:241-261 `node-pty` login shell `-l`; 351-370 SIGHUP then SIGKILL; 40-63 lazy load | 246, 358/365, 40-63 | right |
| 16 | processTracker.ts:173 TERM to descendants | line 173 `send(pid, 'SIGTERM')` | right |
| 17 | usage.ts:250 `security`; 335-345 `codex app-server` | 250 and 338 | right |
| 18 | usage.ts:400-415 "Codex binary `usage --json`" | `fetchAntigravityUsage`: the **agy** binary, `usage --json`. Codex has no `usage --json` here | **wrong** |
| 19 | electron/main.ts:134-141 `utilityProcess.fork`; 96-110 health; 171-185 500 ms poll; 204-221 stopServer | 135-141, 96-110, 171-183, ~206-222 | right |
| 20 | main.ts:382-405, 511-524 IPC "and adjacent super/quick handlers" | main.ts has browser:call 384, viewer 511, updates 515-523, system 517. **super:* and quick:* live in electron/superTray.ts:71-86**, not in main.ts | wrong (location) |
| 21 | package.json:124 node-pty | `"node-pty": "^1.1.0"`, lock 1.1.0; only native addon among runtime deps | right |
| 22 | remoteServer.ts:572-575 30 s heartbeat | `setInterval(... ws.ping(), 30_000)` | right |
| 23 | storageRoutes.ts:38 opener; localNetwork.ts:64 route 2s | both right | right |
| 24 | index.ts:141-151 ordered shutdown on SIGINT/SIGTERM | watchdog, machines, remote, remoteAccess.flush, terminals, manager.shutdown, exit | right |

Score: 20 right, 4 wrong (#10, #13, #18, #20).

## 2. Child-process call sites not in Tam's file

From grepping server/ and electron/ for `spawn`, `spawnSync`, `execFile`, `execFileSync`, `fork`, `utilityProcess` and `pty.spawn`
(including `promisify(execFile)` and renamed imports). There is no `exec(`, `worker_threads` or `new Worker`.

| Call site | What | Why it matters |
|---|---|---|
| server/dream.ts:1363 | Claude SDK `query` (maxTurns 1, no tools) through the Claude CLI | a **second SDK user**: memory "dream" consolidation |
| server/dream.ts:1400 | `codex exec --json --skip-git-repo-check -c sandbox_mode="read-only" ... -`, stdin prompt | engine CLI outside the agent runners |
| server/dream.ts:1433 | `orcacode -p - --json --read-only --no-session --effort low` | same |
| server/models.ts:52 | Claude SDK `query` with an idle prompt stream; asks the CLI for models over control requests | a **third SDK user** |
| server/models.ts:108 | `codex debug models` (execFile, 30 s) | model catalog |
| server/models.ts:216 (called at 264) | `agy models` with no stdin (spawn) | model catalog, runs at every start |
| server/models.ts:195 (called at 337) | `orcacode --provider X --list-models --json` | model catalog |
| server/config.ts:72, :95 | `<engine> --version`, `<engine> --help` (15 s) | engine detection at start |
| server/github.ts:35 | `gh` CLI with an allowlist (`READ_ONLY`, `ghAllowed`) | gh_* tools |
| server/work.ts:93 (`readGit`, 127) | git, 15 s | Work view, `workspace.ts` gitStatus/gitDiff, manager |
| server/projects.ts:54 (`gitRun`) | git, 30 s | the helper behind worktrees.ts (Tam names worktrees, not the helper) |
| server/manager.ts:6324 | `git patch-id --stable`, diff piped on stdin, SIGKILL after 15 s | merged-detection |
| server/agentArchive.ts:34 | `execFileSync('git', ...)` | **synchronous**, blocks the event loop |
| server/storageAppProtection.ts:64 | `execFileSync /usr/bin/xattr -p com.podcode.build-root`, 1 s | **synchronous** |
| server/restartSlot.ts:174 | `spawnSync ps -o lstart= -p PID` | **synchronous** |
| server/processTracker.ts:336, :355 | `lsof -a -p PID -d 1 -Fn`; Windows `powershell.exe Get-CimInstance Win32_Process` | Tam lists only `ps` (362) |
| electron/main.ts:84 | `execFileSync($SHELL, ['-ilc', 'printf ... $PATH'])` | sets the login PATH that the server and every agent inherit |
| electron/updater.ts:79 | `codesign -dv --verbose=2 <bundle>` | update check |

Listed in Tam's §1 table but missing from §2: pushGuard.ts:366 git, storageCleanup.ts:53 git. Add them to §2 for completeness.

## 3. Engine runners: the claims hold

- **Claude**: right. A Node SDK (`@anthropic-ai/claude-agent-sdk` 0.3.318) spawns the detected `claude` binary via
  `spawnClaudeCodeProcess`. The SDK owns the CLI args and its stream-json protocol, including control requests for
  `canUseTool` and hooks. The CLI lives across turns (streaming input, `IDLE_PROCESS_MS` 2 min).
  Add: dream.ts and models.ts also call the SDK `query`.
- **Codex**: right. `codex exec --json ... -` / `codex exec resume ... <id> -`, prompt on stdin, JSONL stdout, comms MCP via `-c mcp_servers.<name>=...`.
- **OrcaCode**: right. `orcacode --json --prompt-file <0600 file> --max-steps N [--mcp-config file] [--resume id]`. Approvals are JSON lines on stdin, only with `--approvals stdio` (ask mode).
- **Antigravity**: right. `agy acp [--sandbox]`, JSON-RPC over stdio. MCP is passed in `session/new`/`session/resume`, so the token never goes in argv.

## 4. Electron to server

- Start: right. `utilityProcess.fork(server/index.js, [], {serviceName: 'PodCode Server', stdio: 'pipe', env: {..., PODCODE_NODE: process.execPath}})` (main.ts:135-141), not child_process.
- Readiness: right. Main matches `READY_LINE` in the forwarded stdout, and also polls `/api/health` every 500 ms (falling back to `/api/state` on a 404) until `START_TIMEOUT_MS`.
- Shutdown: right. `stopServer()` calls `server.kill()` (SIGTERM on POSIX) and waits for exit or `SHUTDOWN_GRACE_MS`. The server's SIGTERM handler runs the ordered `shutdown()`.
- parentPort directions: partly wrong.
  - **Server to main**: user key, LAN relay requests, secret seal/unseal requests (`parentPortSealer`, index.ts:90), browser bridge.
  - **Main to server**: user-key query, LAN replies, secret replies, renderer errors, browser bridge.
  - Tam lists "secret sealing requests" as main to server; the requests go the other way.
- Missing: **attached mode**. When a server already answers on PORT (for example `npm run dev`), main does not fork. It watches that server (`watchAttachedServer`) and forks its own only after 3 missed health checks.
  - Without parentPort the server falls back on its own: the user key via a one-time sign-in link, LAN in-process, secrets in a 0600 file (`plainSealer`), the browser bridge over the authenticated local WebSocket.
  - This is a ready-made seam for running a Rust server beside the app.
- Renderer IPC: right, except the super:status, super:focus and quick:fit/hide/open handlers are in electron/superTray.ts:71-86.

## 5. MCP server: right, with one addition

- Location: server/comms/mcp.ts (29 lines) plus tools.ts (62 tools). Started per engine session as `NODE_RUNTIME.command COMMS_MCP_ENTRY`.
- Transport: MCP SDK `StdioServerTransport` (JSON-RPC on stdin/stdout).
- Auth: `Authorization: Bearer <per-session token>`, 2x `randomUUID()` minted by the manager (manager.ts:2152, 5095) and checked in `commsCall` and `commsTool`. `/api/comms` is an open route only for the user key (userAuth.ts:102).
- Add: the `/api/comms` response may wrap the result with mid-turn mail (`MID_TURN_MAIL_KEY`, manager.ts:4192-4199), and side-answer tokens are excluded. That is part of the contract a Rust `/api/comms` must keep.
- Correct: in the desktop app the MCP child runs on the Electron binary with `ELECTRON_RUN_AS_NODE=1`, not on a separate Node.

## 6. "Must stay in Node" vs "could move"

- **Wrong: "preserve the same HTTP/WS and parentPort IPC contract; Electron main, preload and renderer can remain unchanged" (§7).**
  parentPort exists only for a JS module started with `utilityProcess.fork`, so a Rust server cannot use it. main.ts `startServer` must change to a `child_process.spawn` of the binary, and `bridge.useUtility` must change too. The five parentPort message kinds need another channel (stdio JSON lines or a local socket), or the existing no-parentPort fallbacks.
  Preload and renderer can stay as they are.
- **The MCP runtime will need a Node binary from somewhere.** If the server becomes Rust, Electron main must still pass its `process.execPath` (and the server must set `ELECTRON_RUN_AS_NODE=1`), or ship Node, or the 29-line stdio-to-HTTP proxy moves to Rust (for example the `rmcp` crate). The 62 zod tool schemas would then be ported or generated.
  Keeping it in Node first is fine, but it is not a must.
- **Terminals could move to Rust** (for example `portable-pty`), which would remove the only native addon and its Electron-ABI rebuild. §7 calls node-pty a Node-only edge; it is more a candidate to move than a reason to stay.
- **Claude SDK: right that it is Node-bound.** Its users are claude.ts, dream.ts and models.ts. The options are a Node sidecar for all three, or speaking the Claude CLI's stream-json control protocol directly, which means owning `canUseTool`, hooks and session control.
- **LAN relay stays in Electron main**: right. macOS Local Network permission belongs to the app, not the helper. A Rust child would likely need the relay too.
- **Synchronous child calls** (agentArchive git, xattr, spawnSync ps) block the Node event loop today. Mark them for async or for Rust.

## Corrections Dee must apply

1. §2 and §4: the desktop MCP runtime is the Electron binary with `ELECTRON_RUN_AS_NODE=1` (config.ts:39-41), not "plain Node".
2. §1 usage row and §2 usage row: `usage --json` is Antigravity's (`agy usage --json`, usage.ts:400-403), not Codex's.
3. §2: add the 18 call sites in section 2 above, at least dream.ts (Claude SDK, codex exec, orcacode -p), models.ts (Claude SDK, `codex debug models`, `agy models`, `orcacode --list-models`), config.ts `--version`/`--help`, github.ts `gh`, work.ts/projects.ts git helpers, manager.ts `git patch-id`, the three synchronous calls, processTracker `lsof`/powershell, electron/main.ts login-shell PATH and updater.ts `codesign`. Also add pushGuard and storageCleanup git to §2.
4. §2 engine boundary and §7: the Claude SDK has three users (claude.ts, dream.ts, models.ts), not one.
5. §3: the tool registrations are tools.ts:448-693; 695-717 are launch configs. Add the `/api/comms` mid-turn mail wrapper (manager.ts:4192-4199).
6. §4: fix the parentPort directions (secret requests go server to main), and add attached mode (watchAttachedServer) with its no-parentPort fallbacks.
7. §4: the super:* and quick:* IPC handlers are in electron/superTray.ts:71-86.
8. §7: delete "preserve the parentPort IPC contract; Electron main can remain unchanged". Replace it with: main.ts startServer and bridge.ts change for a Rust binary; the parentPort messages move to stdio or a socket, or use the fallbacks; preload and renderer stay.
9. §7: list terminals (portable-pty) and the MCP proxy as could-move, not Node-bound. Note that a Rust server must still hand the MCP child a Node runtime while that proxy stays in Node.
