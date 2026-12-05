# Moving PodCode's backend to Rust: the plan (ACH-252)

Phase 1 of ACH-251. Decisions in force: ACH-D205 (incremental, every agent) and ACH-D206 (run until 100% parity and fully ported). Written by Dee from eight inputs. Each was written by one agent and checked once by another (ALL-D21). Copies are in [`inputs/`](inputs/); the checks win where they disagree with the input they check.

| Input | Author | Check |
| --- | --- | --- |
| [Core inventory](inputs/inventory-core.md): server core, 127 routes, WS, comms tools, persistence | Hal, complete with (d) persistence and (f) coupling | [Rhea](inputs/inventory-core-check.md) for (a)-(c) and (e); her sections 3 and 5 cover the same ground as (d) and (f), which Ivy checks once in the follow-up |
| [Edges inventory](inputs/inventory-edges.md): engines, processes, MCP, Electron | Tam | [Ivy](inputs/inventory-edges-check.md) |
| [Client map](inputs/clients.md): what the web UI, Electron, MCP and paired Macs call | Eli | [Kai](inputs/clients-check.md) |
| [Measurements](inputs/measurements.md): CPU, stalls, memory, benchmarks | Lux | none: the numbers come from raw files cited in it |
| [Architecture research](inputs/research.md) | Bo | [Kai](inputs/research-check.md) |
| [Test suite and contract harness](inputs/tests.md) | Pia | [Ivy](inputs/tests-check.md) |
| Spikes: ACH-253 sidecar (merged, 862e11e); ACH-254 driving the CLIs from Rust (merged, 00e1676; [findings](../../rust/spikes/engine-cli/FINDINGS.md)); ACH-255 MCP in Rust (open) | Ada (ACH-253, ACH-254), Eli (ACH-255) | Kai reviewed ACH-254 |

All file:line citations are at main dbd4cc5 unless marked. The raw data the inputs cite under `/tmp/ach252*` (profiles, bench output, scripts) was not committed and will not survive; the numbers quoted here and in the inputs are the record.

---

## 1. Summary

- **Where the server spends its effort.** At today's load the Node server is not CPU-bound.
  - It averages 1.2% of one core, and 6.6 to 7.3% with four agents working.
  - Its main thread is idle 94% of the time.
  - Live `/api/health` latency: p95 15.5 ms, p99 186 ms.
  - The only stalls over 1 s since the stall logger went live came right after a wake from hibernate on 1% battery ([measurements](inputs/measurements.md) (a), (b)).
- **What Rust buys:**
  - **Memory:** much lower peaks. A cold read of a 65 MB transcript raises RSS by 188 MB; the peak footprint was 799 MB against 135 MB at rest.
  - **Process supervision** off the request path.
  - **Robustness:** a typed core, crash isolation per process, and no garbage-collector churn.
  - It does not buy much raw CPU. The biggest per-operation CPU cost, issue claim and submit (about 15 ms and 20 file reads each), is a design problem that Node can fix today (slice R2).
- **Architecture:**
  - **Rust in front:** `podcode-core` (the ACH-253 sidecar) becomes the front door on the app's port. It serves the route families it owns and proxies everything else, HTTP and WebSocket, to the TypeScript server on an internal port.
  - **Engines:** all four are driven straight from Rust. ACH-254 showed Claude's CLI control protocol covers what the Agent SDK gave us. A small Node worker stays only as a fallback, if fast mode or `set_permission_mode` can't be matched.
  - **MCP:** the comms MCP server moves to Rust (rmcp).
  - **Electron, web UI and data:** the web UI and Electron stay. The user's `~/.podcode` stays byte-compatible, so there is no migration.
- **Order of work:**
  - A contract-test harness comes first (R0) and the front door second (R1).
  - Then the separable leaf families, in parallel: files and git, transcripts, work and usage, notes, terminals, MCP, the process tools, and engines.
  - Then the core state (store, mail, channels, issues, manager) switches over as one unit. It cannot be split across two processes (§2.5).
  - Paired Macs and the final Electron rewiring come last, and the TypeScript server is retired once every contract passes against Rust.
- **Rollback.** Every slice has a switch in `~/.podcode/rust.json` that sends its routes back to the TypeScript server after a restart. This is safe because both sides read and write the same files in the same formats (§4.5).

---

## 2. Inventory

### 2.1 Size

`server/` is 85 files and 32,144 lines of TypeScript. Appendix A gives every file its owning slice, so R14 deletes nothing unowned.

| Part | Files | Lines | Notes |
| --- | --- | --- | --- |
| `manager.ts` | 1 | 6,399 | 39% of the core. It is the orchestrator for agents, turns, comms dispatch, claims, wake-ups, browser and eyes tools, and settings. |
| Rest of the core (Hal's table) | 21 | 9,877 | Includes superAgent 1,697, dream 1,477, work 1,026, comms/mailbox 1,025, app 815, comms/tools 731, comms/channels 669, projectRefs 623, store 431 |
| Edges and other files the inventories name | 41 | 12,353 | Includes machines 1,480, the four engine runners 2,373, restartSlot 641, remoteServer 613, usage 569 |
| In neither inventory | 22 | 3,515 | agentHome, models, userProfile, refMentions, agentArchive, produced, issueLinks, skills and others (Appendix A) |

`electron/` is not counted here. It stays TypeScript (§6.2).

Sources: [core](inputs/inventory-core.md) (a); [edges](inputs/inventory-edges.md) 1. Rhea and Ivy confirmed every LOC count.

### 2.2 The API the clients depend on

**HTTP:** 127 routes in 125 table rows ([core](inputs/inventory-core.md) (b), corrected by [Rhea](inputs/inventory-core-check.md) R1-R4). Also part of the contract:

- **The SPA catch-all:** `express.static(dist, {index:false})` plus index.html for any other GET (app.ts:726-731).
- **`/demos/*`:** realpath containment; 403 outside the folder, 404 for a missing file.
- **The `/api` 404** `{error:'Not found.'}` and the `apiError` shape `{error}`.
- **The CSP header** `frame-ancestors 'self'`: static files and the SPA only.
- **Body limits:** JSON 2 MB, attachments 4 MB.

**Auth layers:**

| Layer | Where | What it does |
| --- | --- | --- |
| `localOnly` | app.ts:78 | Host must be localhost. A non-GET request also needs a local Origin. |
| `userOnly` | app.ts:67 | The user key, on `/api` only |
| `OPEN_ROUTES` | userAuth.ts:102 | Skip the user key: `POST /api/comms`, the two push-guard routes, `/api/health`, `/login` |
| Bearer agent token | manager.ts:1739 | Required on `POST /api/comms` |
| Remote listener | remoteRoutes.ts | Its own device-token routes |

**WebSocket:** four endpoints: `/ws`, `/ws/terminal/<id>`, `/ws/browser/<id>` and `/browser-bridge`. The `ServerEvent` union in shared/types.ts:1120-1160 has 25 types. Hal's table lists all 25, `build` and `machines` included. Rhea's check says 24, and Pia, Eli and Kai say 25. A grep of the union settles it at 25.

- `/ws` is server-to-client only.
- Terminals carry binary PTY frames and a text `resize` message.

**Agent tools:** 71 MCP tool registrations (tools.ts:448-689). All go through `POST /api/comms` to the manager's `commsTool` (manager.ts:1736). [Rhea](inputs/inventory-core-check.md) confirmed 71/71.

- The MCP client gives every tool 10 s, except `run_check` (330 s) and the browser, gh, `app_screenshot` and `create_agent` tools (50 s) (mcp.ts:23).
- A slower server means client timeouts while the server-side work still completes.

**What clients actually call** ([clients](inputs/clients.md), corrected by [Kai](inputs/clients-check.md)):

| Route or behaviour | Why it must be kept |
| --- | --- |
| `/browser-auth-sw.js` | Registered by the page (app.ts:216) |
| `POST /api/push-guard/redeem` and `/check` | Hot: every agent `git push` goes through them |
| `GET /api/archive/agents` | Used by paired Macs |
| The `refs` and `browserTabs` events | The UI consumes them outside its reducer |
| Fastest client poll | 3 s, local update status |

The `super/goals` and `notes` route aliases have no caller here. Keeping or dropping them is a version-policy decision (§7).

### 2.3 On disk (`~/.podcode`)

From [Hal's (d)](inputs/inventory-core.md) and [Rhea's section 3](inputs/inventory-core-check.md), checked by [Ivy](inputs/inventory-core-df-check.md). Transcripts are upsert logs: a later line with the same id is shallow-merged into the earlier entry (store.ts:53-62, 289), so a reader merges by id rather than keeping lines.

| Files | Format | Write |
| --- | --- | --- |
| `state.json` | compact JSON, no trailing newline (ACH-237) | atomic: `.tmp-async` (async) and `.tmp` (sync flush) |
| `transcripts/<agent>.jsonl`, `channels/<id>.jsonl` | compact JSONL | append only. The tail cache keeps byte offsets, and an id probe searches for the literal `"id":"<id>"` (store.ts:311) |
| `super.json`, `issues.json` | compact JSON plus `\n` | atomic; super.json first (superAgent.ts:212-213) |
| `queued-prompts.json` | compact JSON, mode 0600 | atomic |
| `owners.json`, `merges.json`, `issue-links/fast-forwards.json` | pretty, 2-space indent, no `\n` | atomic |
| `projects/<CODE>/{decisions,notes}.md`, `.ids.json`, `project.json`, `codes.json` | Markdown with a fixed heading layout; JSON counters | atomic |
| agent home: `soul.md`, `memory.md`, `.prompt.json`, `.handoff.json`, the dream files (`dreams.jsonl` and others, `.dream.lock` with `wx`) | Markdown, JSON plus `\n`, JSONL | memory.md atomic; the others in place |
| `user.md`, `user.proposals.json` | Markdown; compact JSON plus `\n` | atomic |
| `walkthroughs/<id>/walkthrough.json`, `.md`, `images/` | pretty JSON plus `\n` | in place |
| machines, remote access, restart-slot state | pretty, mode 0600 (restart slot also fsyncs) | atomic |

### 2.4 Child processes

From [Tam](inputs/inventory-edges.md) section 2, plus the 18 call sites [Ivy](inputs/inventory-edges-check.md) found missing.

| Process | Started from | Protocol |
| --- | --- | --- |
| **Claude Code CLI** | The Claude Agent SDK, which spawns its own bundled `claude` binary with `--output-format stream-json --verbose --input-format stream-json` over stdio pipes (sdk.mjs, Agent SDK 0.3.318; [Kai](inputs/research-check.md) 1) | stream-json |
| `codex exec --json` and `exec resume` | codex.ts:81-96 | prompt on stdin, JSONL out |
| `orcacode --json --prompt-file` | orcacode.ts:61-72 | JSONL; approvals over stdio in ask mode |
| `agy acp [--sandbox]` | antigravity.ts:339 | ACP JSON-RPC over stdio |
| Comms MCP server, one per engine session | NODE_RUNTIME: in the desktop app, the Electron binary run with `ELECTRON_RUN_AS_NODE=1` (config.ts:39-41) | MCP stdio JSON-RPC, then HTTP to `/api/comms` |
| Login-shell terminals | node-pty | PTY |
| `ps` every 2 s while turns run | processTracker.ts | text; also lsof and powershell |
| Usage readers | usage.ts | `security`, `codex app-server` (JSON-RPC), `agy usage --json` |
| git and npm checks, review sandbox, merge, restart-slot worker | checks, reviewSandbox, mergeIssue, restartSlot | detached process groups, TERM then KILL |
| Engine calls outside the runners | dream.ts (Claude SDK `query`, `codex exec`, `orcacode -p`), models.ts (Claude SDK, `codex debug models`, `agy models`, `orcacode --list-models`) | per engine |
| Helpers | `gh` (github.ts), git (work.ts, projects.ts), `git patch-id` (manager.ts); sync calls in agentArchive (git), xattr and `ps` | text |
| Opener, `route -n get default`, login-shell PATH (electron/main.ts), codesign (updater.ts) | various | text |

**The Claude SDK has three users,** not one: the runner, dreams and model listing.

The only native Node addon at runtime is `node-pty` 1.1.0.

### 2.5 Coupling: where the core can and cannot be cut

From [Hal's (f)](inputs/inventory-core.md) and [Rhea's section 5](inputs/inventory-core-check.md), checked by [Ivy](inputs/inventory-core-df-check.md).

- **C1: the Store is a set of public mutable fields** (agents, projects, settings, messages, conversations, channels, posts).
  - Outside code writes them directly: Mailbox 9 sites, Channels 5, the manager 31, plus 27 `store.save()` calls.
  - The message and conversation objects are mutated in place.
- **C2: every mutation site broadcasts its own event.** The store doesn't. Moving the store without its broadcasts leaves the UI stale.
- **C3: 41 in-memory Maps and Sets in the manager** (manager.ts:343-5852). Examples: runners, tokens, approvals, idle timers, tools in flight, merges and sandboxes running. They tie comms dispatch to the runner lifecycle.
- **C4: state-driving timers.** The SuperAgent tick (60 s), the store and prompt-queue debounces, wake, the dream timeout, idle timers and the WS ping. Each reads the maps in C1 and C3.
- **C5: the narrowest real seam is the host callbacks** that the manager passes to Mailbox and Channels (manager.ts:515-560). Mailbox, Channels and the Store form one "comms core".
- **C6: issue changes call back into the manager** to broadcast `super`.

**Consequence for the plan:**
- There is no cheap way to move part of the core state into Rust while the TypeScript manager keeps mutating it in place.
- The leaf families that own their own files can move early.
- The core state moves as one unit (R11), developed in parallel sub-slices and switched on together.
- R11's internal order follows Hal's (f):
  - the SuperStore first (R11b);
  - then the comms core (R11a), which first needs the Store to get a command API in place of direct field writes (C1);
  - then the manager loop.
- All of them are still switched on together by R11.

---

## 3. Measurements: where time and memory go

All numbers are from [measurements](inputs/measurements.md), which cites the raw file for each, with the load average.

### 3.1 Ranked

| # | Cost | Number | What fixes it | Slice |
| --- | --- | --- | --- | --- |
| 1 | **Memory peaks from cold JSONL reads** | One 65 MB transcript: +188 MB RSS transient, 2.4 MB retained. Peak footprint 798.6 MB, against 134.5 MB now. `readAllEntries` still uses `readFileSync` (store.ts:281). | A streaming parser in Rust that allocates nothing for lines it discards | **R4** |
| 2 | **Issue store re-reads** | `claim_issue`: 20 reads, 6.1 MB parsed, 14.9 ms. `submit_issue`: 18 reads, 14.4 ms. Grows linearly with the backlog; the live backlog is 1.5 times the bench. | An in-memory issue store with write-through. **Node can do this now.** | **R2** (Node), then R11 |
| 3 | **The whole SuperState broadcast on every issue change** | 673 KB per event: 0.46 ms (1 client) to 1.7 ms (10 clients), stringified twice (manager.ts:2393) | Per-issue diff events | R2, then R11 |
| 4 | **Mailbox.pending filters all 2,000 messages per call** | 9.2% of busy samples (mailbox.ts:229-230) | An index per recipient | R2, then R11 |
| 5 | **Process supervision on the event loop** | `spawn` is in every profile. `ps -axo` runs every 5 s per agent and failed repeatedly after the wake. | tokio process management | R10 |
| 6 | **Native time V8 cannot attribute, and GC** | "(program)" 33.5% and GC 5.8% of busy samples (stall-repro) | Unknown share. Not quoted until measured. | (all) |

### 3.2 Already fixed: little left to gain

| Fix | Before | After |
| --- | --- | --- |
| Reconnect (ACH-238) | 19.09 MB and 360 ms CPU | 0.66 MB and 17 ms |
| Warm transcript tail (ACH-231) | 146 ms | 0.11 ms (65 MB live file) |
| Reconnect fan-out over 12 transcripts | 498 ms | 0.40 ms |
| state.json saves (ACH-237) | stringify 4.2 ms, parse 6.1 ms at 5.1 MB | now debounced, async and single-flight |
| Turn start (ACH-236) | | no longer in any profile |

### 3.3 Not CPU-bound

- WebSocket fan-out costs about 10 µs per event per client.
- File appends and waiting on engine CLIs are I/O.

### 3.4 Measurement gaps

R2 closes these first, so every later slice has a before and an after:
- The stall logger's threshold is 1 s, so stalls from 200 ms to 1 s are never recorded.
- The stall profiler under Electron samples every ~140 ms instead of every 1 ms.
- Nothing logs memory.

---

## 4. Architecture

### 4.1 Choice: a Rust front door, a strangler behind it, and the engines driven from Rust

| Option | For | Against | Verdict |
| --- | --- | --- | --- |
| **Sidecar** (axum and tokio, a separate process behind the same HTTP and WS API) | Crash isolation. Its own memory and runtime, so it cleanly removes Node's GC peaks. The API stays the contract. ACH-253 already ships it signed and bundled on every platform. | Loopback IPC (tens of µs: noise next to Lux's 10 µs per WS event). Two processes during the transition. | **Chosen** |
| napi-rs modules inside Node | No extra process; fine-grained | Shares Node's heap and event loop, so the memory peaks and stalls stay. Native ABI builds per Electron version. A crash takes the server down. Never reaches "fully ported" (ACH-D206). | Rejected |
| Hybrid (napi now, sidecar later) | | Two migrations | Rejected |

Sources: [research](inputs/research.md) 1; [Kai](inputs/research-check.md) agrees the recommendation stands.

**The front door (R1).**
- Electron starts the TypeScript server on an internal loopback port (`PORT`, as today, not 4320), then starts `podcode-core` on 4320 (`127.0.0.1`).
- `podcode-core` proxies every request and upgrade it does not own, byte for byte. It preserves `Host`, `Origin` and the user-key header, so the TypeScript guards keep working unchanged.
- **Every internal client must use the front door's port, not the TypeScript server's listen port.** Today they all build their URL from `PORT`:
  - the agents' MCP tool URL `PODCODE_TOOLS_URL` (comms/tools.ts:704);
  - the git push-guard hooks, which get their URL at install time (manager.ts:444);
  - the restart slot's origin (manager.ts:2625, restartSlot.ts:525);
  - the printed `/login?code=` link (index.ts:135);
  - the Electron window's origin and auth-header hosts (electron/main.ts:38, 144);
  - the browser bridge (electron/bridge.ts:165).

  R1 splits the two: `PORT` stays the TypeScript server's listen port, and a new `PODCODE_PUBLIC_PORT`, the front door's port, is the one every URL is built from. Otherwise MCP tool calls and `git push` checks go straight to TypeScript, and R6 and R9's routing by tool name never sees them.
- Each later slice moves a route family into Rust, behind the switch in §4.6.

**Events from two processes.**
- `/ws` is server-to-client only, so the front door can merge its own events into the TypeScript stream.
- It also patches the owned fields of the first `snapshot` frame. For example, `terminals` once R7 owns terminals.
- The client sees one stream (R1, tested by the event-stream contract in R0).

### 4.2 Engines

From [Kai's check](inputs/research-check.md) 1 against node_modules and server/agents:

| Engine | Today | Rust plan |
| --- | --- | --- |
| Codex | `codex exec --json` and `exec resume` (JSONL); `codex app-server` (JSON-RPC) for usage | Spawn from Rust |
| OrcaCode | `orcacode --json --prompt-file` (JSONL); approvals over stdio | Spawn from Rust |
| Antigravity | `agy acp` (JSON-RPC over stdio) | Spawn from Rust |
| Claude | The Agent SDK. It spawns its bundled `claude` binary with stream-json, and handles permission callbacks, hooks and MCP config in Node. | **Driven from Rust over the CLI's stream-json control protocol** (SuperAgent's call after ACH-254). The Node worker is a fallback only, kept if fast mode or `set_permission_mode` can't be matched. |

**What ACH-254 proved** ([findings](../../rust/spikes/engine-cli/FINDINGS.md); claude 2.1.321, codex-cli 0.167.0):
- The Agent SDK is only a client of the `claude` CLI's control protocol (`-p --input-format stream-json --output-format stream-json --verbose`, with stdin kept open). Rust drove it directly:
  - tool permission prompts: `--permission-prompt-tool stdio`, then `can_use_tool`;
  - PreToolUse hooks: `initialize` with `hookCallbackIds`, then `hook_callback`;
  - `interrupt`, `--resume`, the commands list from `initialize`, `--mcp-config` with `--strict-mcp-config`, and usage and cost.
- **Still open before Claude switches over:**
  - the fast-mode opt-in (`system/init` reports `fast_mode_disabled_reason: "sdk_opt_in_required"`);
  - `set_permission_mode` (the live autonomy change);
  - images in a user message, and `--fork-session` for side questions;
  - where the `claude` binary comes from: the user's install (what `ctx.binPath` prefers) or a bundled copy.
- **The protocol is not a documented stable API.** R10 must:
  - pin the supported CLI version range and check `claude --version` at start;
  - parse leniently (unknown types become `Other`);
  - run a protocol-drift contract test (the spike's scenarios) per pinned version, locally or in CI with a token login.
- **Codex is a straight port.** codex.ts already spawns the CLI. Its MCP servers need `-c mcp_servers.<name>.default_tools_approval_mode="approve"` under `approval_policy="never"`, or the CLI refuses the calls.
- `codex app-server` (JSON-RPC: interrupts, deltas) is worth evaluating in R10. It was not tested.

**One runner protocol for all four, from R10.**
- In the end state, the Rust core talks to every engine through a single runner protocol: JSON lines carrying `RunnerHooks` and `Runner` (runner.ts:70, :125).
  - It is defined in R10 and spoken by the Rust adapters, including Claude's.
  - Dreams (`query`) and model listing, the SDK's other two users, go through the same Claude adapter. The Node claude-worker exists only if the fallback is needed.
- **Tests use a different stub until R10.** The TypeScript server spawns real engine CLIs and has no external runner protocol, so the R0 test stub must speak a protocol it already understands. Per [Ivy](inputs/tests-check.md) 7:
  - The Level-2 stub engine is ACP, extending the existing `tests/fixtures/antigravity/fake-agy.mjs`, plus a control socket for the test.
  - Tests that depend on one engine's behaviour (mid-turn mail, the Claude session's lifetime) get that engine's protocol fake.

**No Rust crates for the engines.** codexwire is toy-sized (43 downloads); codex-codes is real but optional. We own the adapters ([Kai](inputs/research-check.md) 2).

### 4.3 MCP in Rust

- The comms MCP server is a 29-line proxy (comms/mcp.ts) to `POST /api/comms`.
- **The crate:** rmcp is the official modelcontextprotocol/rust-sdk, at 3.12.1, with stdio and streamable-HTTP server transports ([Kai](inputs/research-check.md) 3).
- **What moving it buys:** a small static binary per engine session, replacing one Electron-as-Node process per session. After R8, the MCP side no longer needs NODE_RUNTIME.
- **What the tool list must keep:**
  - the same 71 names and schemas, compared against tools.ts by a test;
  - the mid-turn mail wrapper `{podcodeMidTurnMail, result}`;
  - the per-tool timeouts.
- Spike: ACH-255 (Eli).

### 4.4 Packaging and signing

ACH-253 already bundles and signs `podcode-core` on every platform: `extraResources`, `electron/coreSidecar.ts` and the release workflow. Rules for every later binary (the MCP server, the engine host), from [Kai](inputs/research-check.md) 4:

- Ship from `extraResources` with `to: "."`, as ACH-253 does (package.json build.extraResources), so the binary lands in `Contents/Resources`. `to: Resources/bin` nests it twice.
- macOS: electron-builder signs every Mach-O inside the app with hardened runtime, as ACH-253's `podcode-core` shows. `mac.binaries` is only for a binary it would miss. Notarization rejects unsigned nested code, so `scripts/release/verify-package.mjs` lists each new binary, as it does `podcode-core`.
  - The `network.client` entitlement is App Sandbox only, so it is not needed.
- Build natively on each release runner: macos-15 (arm64), macos-15-intel, windows-latest and ubuntu-latest. Same release profile as ACH-253: lto thin, strip, panic abort.
- Windows: `.exe`, unsigned today, like the rest of the Windows build. Linux: inside the AppImage.
- Local builds: signed "PodCode Dev" (ACH-D139), no secure timestamp (ACH-247).

### 4.5 Data compatibility: no migration of the user's files

Rust reads and writes `~/.podcode` exactly as TypeScript does, so switching back and forth is safe. The rules come from [Rhea's P1-P8](inputs/inventory-core-check.md):

1. **One owner per file at any time.** A file family is written by exactly one process, as decided by the switches.
   - state.json's generation guard is in-process only, so two writers would race (P8).
   - The owner takes a lock file in the data dir on start, and the other side refuses to write that family.
2. **Byte-compatible serialisation:**
   - compact or pretty, and the trailing newline, per file (P2);
   - integers stay integers, with no `10.0` (P3);
   - key order matches the JS object literal order (struct order, or serde_json `preserve_order`);
   - absent stays absent (`skip_serializing_if`) (P5);
   - JSONL lines are compact, with JSON.stringify's escaping, because the transcript id probe searches for the substring `"id":"<id>"` (P1).
3. **Unknown fields survive a round trip.** Every Rust type keeps a `#[serde(flatten)] extra` map. A rollback to an older build, or the other side, then never loses fields that only the newer code writes.
   - That protects Rust from TypeScript, not the reverse. TypeScript builds state.json from a fixed set of top-level keys (store.ts:190-212), and super.json and issues.json the same way. A rollback would silently drop anything new that Rust wrote.
   - So **until R14 retires TypeScript, Rust adds no new top-level keys and no new files to any format TypeScript owns or reads.** New Rust-only state goes in its own file, named so TypeScript never touches it.
   - Rollback is safe within that rule only. A slice that needs a new field adds it to TypeScript first, in a TypeScript-side change.
4. **Lone UTF-16 surrogates in old data:** read lossily, and never rewrite a JSONL line just because of one (P4).
5. **Atomic writes:** the same tmp names, 0600 modes, write order (super.json before issues.json, P7) and append-only transcripts.
6. **Pinned by recorded homes:** one `~/.podcode` per schema era, booted by both servers and compared (R0, [tests](inputs/tests.md) c.2).

### 4.6 Rollback switches

`~/.podcode/rust.json` is read by `podcode-core` on start. TypeScript reads it too, to know which families it must not write. A missing file means the defaults shipped with the build.

```json
{ "front": "rust", "families": { "files": "rust", "transcripts": "rust", "refs": "ts" },
  "engines": { "codex": "rust", "orcacode": "rust", "antigravity": "rust", "claude": "node-worker" },
  "core": "ts" }
```

- **A slice ships off.** It is turned on by default in a release only when its contract files pass against Rust on Linux and macOS (R0's CI job).
- **Rolling back is a flip and a restart.** Use the restart slot, or a later Settings > Advanced row.
- **`"front": "ts"` is the escape hatch.** Electron then starts the TypeScript server on 4320 exactly as today, with no proxy.

### 4.7 Electron in the end state (R13)

Today the server is a `utilityProcess` with a `parentPort` ([Ivy](inputs/inventory-edges-check.md) 4, 6). A Rust binary has no `parentPort`, so main.ts and bridge.ts change.

**These channels move to a loopback or stdio protocol between main and `podcode-core`:**
- the user key;
- LAN relay requests;
- secret sealing (Electron safeStorage stays in main);
- renderer errors;
- the browser bridge.

The browser bridge already has a WebSocket mode with a token, `/browser-bridge`.

**These stay in Electron:**
- browser.ts (offscreen BrowserWindows and CDP);
- lanRelay.ts (the macOS Local Network permission belongs to the app);
- the preload and IPC to the renderer.

---

## 5. Slice plan

Sizes, in agent-time:

| Size | Agent-time |
| --- | --- |
| S | up to 1 day |
| M | 2 to 4 days |
| L | 1 to 2 weeks |
| XL | several weeks, split into sub-slices |

**Rules for every slice:**
- **Parity tests:** the existing TypeScript suite stays green, and the slice's contract files pass with `PODCODE_CONTRACT_TARGET=rust` on Linux and macOS.
- **Rollback switch:** its family in `rust.json`.
- **Branch and merge:** a branch per slice, one review, commit only, and the merge gate as today.
- **Lanes:** Claude agents (Ada, Hal, Lux, Pia, Bo for research) and OrcaCode agents (Tam, Eli). Spread them by engine room (ACH-D185).

| # | Slice | Owns | Parity tests (beyond the existing suite) | Size | Needs | Lane |
| --- | --- | --- | --- | --- | --- | --- |
| **R0** | **Contract harness** ([tests](inputs/tests.md) c) | `tests/contract/`: `target.ts` (inproc, ts, rust, url), the contract key and `PORT=0`, `/__contract/idle` and `/__contract/clock`, the façade (manager verbs as routes), the Level-2 stub engine and runner protocol, normalised goldens, recorded homes, and a CI job (Linux and macOS × ts and rust) | Ports the 33 black-box and 14 seed-only tests. Adds contract files for the six uncovered areas, in this order: the turn loop over the wire; `/api/comms` tools; the WS event stream; approvals and asks; settings and data dirs; push guard and local update ([tests](inputs/tests.md) d). | L, split R0a-R0d | none | Pia + Hal (R0a, R0b); everyone on the R0d areas |
| R0a | Targets, contract key, a free port, idle and clock, façade; the ready tests. Corrections from [Ivy](inputs/tests-check.md):<br>- about 25-27 tests are black-box now, not 33;<br>- the harness picks a free port and retries if it's busy (no `PORT=0`);<br>- a temp `HOME`, and all four stub engines first on `PATH` (or `EXTRA_BIN_DIRS` skipped), so a real CLI can never run;<br>- usage reads off;<br>- the start-up probes answered: `--version`, `--help`, model listing;<br>- `PODCODE_CONTRACT_KEY` only with `PODCODE_CONTRACT=1`, never in packaged builds. | `tests/contract/target.ts`, two small TS server hooks behind `PODCODE_CONTRACT=1` | the ready tests under inproc and ts | M | none | Pia |
| R0b | The Level-2 stub engine: ACP on `fake-agy` plus a control socket (`turn.complete`, `ask`, `activity`); a protocol fake per engine where tests depend on one engine's behaviour | `tests/contract/engine/` | the stub drives a TS turn end to end, unchanged TS | M | R0a | Hal |
| R0c | Goldens (record mode from ts), normaliser, recorded homes per schema era | `tests/contract/golden/`, `homes/` | each home: `/api/state`, entries and posts match | M | R0a | Lux |
| R0d | Contract files for the six gap areas | `tests/contract/*.test.ts` | each runs green under ts | L | R0a, R0b | all, in parallel |
| **R1** | **Front door**:<br>- `podcode-core` on 4320 proxies all HTTP and WS (binary frames too) to TS on an internal port;<br>- `PODCODE_PUBLIC_PORT` for every URL internal clients build (MCP tools URL, push-guard hooks, restart slot, login link, Electron origin, browser bridge; §4.1);<br>- the `/ws` event merge and snapshot patch hooks;<br>- `rust.json` reading and the lock file | `rust/podcode-core` (proxy, switches), `electron/coreSidecar.ts`, the startup in `electron/main.ts` | The whole contract suite with `target=rust` and every family on ts must pass 100%: a pure proxy, so this pins the proxy itself | M | R0a | Ada |
| **R2** | **Instrumentation and the Node quick wins** (TS, now) | stallLog.ts (a 200 ms histogram, 1 ms profiler sampling, hourly RSS and heap); an in-memory issue store with write-through, which stays synchronous so claims stay atomic (superAgent.ts:305-306: read, check and write in one call, so of two claims on one issue exactly one wins): SuperStore has no cache, and re-reads about 0.9 MB, growing with the issue count, at 101 manager call sites, and super.json holds the issues twice ([Hal](inputs/inventory-core.md) (d), (f)); per-issue `super` diffs; a per-recipient mailbox index; a cache with mtime check for the per-prompt reads of soul.md, memory.md, user.md and notes and decisions | existing suite; before and after numbers with stall-repro and super-reads | M | none | Lux |
| R3 | **Stateless reads and static files** in Rust: files tree, read and list; fs list and mkdir; git status and diff; `/browser-auth-sw.js`, `/demos/*`, the SPA catch-all with CSP. The front door takes over the `localOnly` and `userOnly` guards for the families it owns. | `rust/podcode-core/src/{files,git,statics,auth}.rs` | contract files for these routes, including 403 and 404 and the guards | M | R1 | Tam |
| R4 | **Transcript reads**: `GET /api/agents/:id/entries` (with `from=` and resume), a streaming JSONL parse that shallow-merges lines by id (upsert log, store.ts:53-62), the tail cache; TS stays the single appender | `src/transcripts.rs` | the entries and resume contract; recorded homes; the memory bench must show no 188 MB transient | M | R1, R0c | Lux |
| R5 | **Work view, PRs, usage, storage report**: git, `gh` and the engine usage readers spawned from tokio; their caches (merges.json, fast-forwards.json pretty) | `src/{work,prs,usage,storage}.rs` | contract files with stub `git`, `gh`, `codex app-server` and `agy` on PATH | L | R1 | Eli |
| R6 | **Notes and decisions**: `/api/refs*`, plus the `note_add`, `decision_add`, `ref_get` and `ref_search` tools. The front door routes `/api/comms` by tool name and asks TS for the caller of a token over an internal route. TS reads the files directly for prompts. | `src/refs.rs`, projects/<CODE>/* | the refs routes and the four tools over `/api/comms`; byte-identical notes.md and decisions.md | M | R1, R0d (comms) | Hal |
| R7 | **Terminals** with portable-pty: routes, `/ws/terminal/<id>` binary frames, resize and exit, SIGHUP then KILL; the `terminals` event through the merge; drops node-pty | `src/terminals.rs` | terminals.test.ts black-box (7) on Linux and macOS | M | R1 | Ada |
| R8 | **MCP server in Rust** (rmcp): the same 71 tools and schemas, the mid-turn wrapper, the timeouts. Engines get the Rust binary as their MCP command. | `rust/podcode-mcp` | a schema-equality test against tools.ts; an MCP round trip per engine | S-M | ACH-255 | Eli |
| R9 | **Process tools**: push guard (redeem, check, hook install), restart slot, review sandbox, merge_issue, run_check; the eyes tools by name over `/api/comms` | `src/{pushguard,restart,sandbox,merge,checks}.rs` | push-guard and restart-slot contracts; reviewSandbox and mergeIssue tests against the Rust target | L | R1, R6's tool routing | Pia |
| R10 | **Engine layer** (Claude from Rust, per ACH-254; Node worker only as a fallback): pin the claude CLI version range plus a protocol-drift contract test; settle the fast-mode opt-in, `set_permission_mode`, images, `--fork-session` and the binary's source. Defines the runner protocol (JSON lines of RunnerHooks and Runner, `docs/rust-migration/runner-protocol.md`) and its host in Rust; the Codex, OrcaCode and Antigravity adapters; the process tracker on tokio; a Claude adapter in Rust over the CLI control protocol (runner, dream `query`, model listing), with the Node `claude-worker` built only as the fallback. The TS manager switches to external runners through the same protocol first. | `rust/podcode-engines`, `engines/claude-worker/` | Level-1 protocol fakes per engine, replaying recorded ndjson (fake-agy.mjs is the template); the turn-loop contract with each engine | L | R0b, ACH-254 | Tam (Codex, OrcaCode, Antigravity), Lux (Claude worker) |
| **R11** | **Core switch-over**: one switch, `"core": "rust"`. Developed in parallel sub-slices in `rust/podcode-core`, each with Rust unit tests from shared table fixtures and its contract files: | all remaining state and routes | the whole contract suite under rust, on recorded homes and live-shaped data | XL | R4, R6, R9, R10, R0d | all |
| R11a | Store and comms core: state.json, Mailbox and Channels behind the host-callback seam (C5) | | mail, delegation and channel contracts | L | | Hal |
| R11b | Issues, claims, reviews, SuperAgent commands, the decision log (super.json and issues.json, with R2's design). Each claim, review and release is one command inside the store, never a read then a write across IPC (superAgent.ts:305-306). Built first among R11's sub-slices (§2.5). | | claim and review contracts | L | | Pia |
| R11c | Manager turn loop: send, queue (queued-prompts.json 0600), stop, new session, approvals, asks, mid-turn mail, idle | | the turn-loop contract | L | | Ada |
| R11d | Wake-ups, check-backs, watches; the SuperAgent tick and its timers (C4) | | the clock-controlled contracts | M | | Lux |
| R11e | Dreams, memory, soul, profile, walkthroughs, attachments, produced files | | the dream and memory contracts | M | | Tam |
| R11f | Settings, models, `/api/state` snapshot, every remaining route and event | | the 127-route sweep and the 25 events | M | | Eli |
| R12 | **Paired Macs and remote access**: the remote listener, machines, remoteAccess, browser streams, paired mail (the Electron LAN relay stays) | `src/remote/*` | the machines and remote* tests (two servers) under rust | L | R11 | Tam + Eli |
| R13 | **Electron end state**: main starts only `podcode-core` (plus the claude-worker only if R10 needed the fallback); `parentPort` replaced (§4.7); the TS server left out of the bundle | electron/main.ts, bridge.ts, packaging | the restart-slot run on all four platforms; the release workflow; the bundle guard | M | R11, R12 | Ada |
| R14 | **Retire the TS server**: delete server/ (keeping the claude-worker only if R10 needed the fallback; Appendix A: nothing left unowned); the contract CI requires rust | | 100% contract parity (ACH-D206) | S | R13 | Hal |

### 5.1 What runs in parallel

```mermaid
flowchart LR
  R0a --> R0b --> R0d
  R0a --> R0c
  R0a --> R1
  R2
  R1 --> R3 & R4 & R5 & R6 & R7 & R9
  R0c --> R4
  ACH255[ACH-255 spike] --> R8
  R0b --> R10
  ACH254[ACH-254 spike] --> R10
  R6 --> R9
  R4 & R6 & R9 & R10 & R0d --> R11
  R11 --> R12 --> R13 --> R14
```

- **At the start:** R0a, R2 and the two spikes run together.
- **After R0a and R1:** R3 to R9 are independent, because each owns separate files and routes. That is up to seven agents at once.
- **R11's sub-slices run in parallel** inside one crate and are switched on together.
- **The critical path is R0a → R1 → R4, R6, R9 and R10 → R11 → R12 → R13 → R14.**

### 5.2 Which slices buy the most

| Priority | Slices | What they buy |
| --- | --- | --- |
| Efficiency now | R2 | The issue store, super diffs and mailbox index, in Node |
| Memory | R4 | Transcript reads |
| Robustness | R10 | Process supervision |
| Removes a Node process per session | R8 | MCP |
| Mostly about reaching "fully ported", not speed | R3, R5, R6, R7, R9 | |
| Where the remaining risk and the remaining Node CPU and GC go | R11 | |

---

## 6. Risks, and what we would not port

### 6.1 Risks

1. **Behaviour drift in the 6,399-line manager.** The core switch-over is large, and the event order will differ in Rust.
   - Mitigation: R0d's contract files first, matching per entity rather than global order ([tests](inputs/tests.md) c.4).
   - Recorded homes, and a long run of the Rust core on a copy of a real-shaped home, never the live one, before the default flips.
2. **Two writers on one file.** Mitigation: one owner per family, enforced by the lock file and by the switches (§4.5 rule 1).
3. **Byte drift in the data files:** floats, key order, newlines, surrogates (P1-P5). Mitigation: serialisation tests per file against TS output, and recorded homes.
4. **The Claude CLI's control protocol is undocumented and may change** (ACH-254). Mitigation: a pinned version range checked at start, lenient parsing, and a protocol-drift contract test per pinned version. The Node worker remains as a fallback.
5. **The MCP tool timeouts are the client's** (10 s by default). If the Rust core is slower on a tool, the agent sees a timeout while the work completes. Mitigation: a tool-latency budget in the contract files.
6. **Cross-platform PTY and process groups.** ConPTY on Windows (portable-pty); process groups with process-wrap 11, which replaces the deprecated command-group ([Kai](inputs/research-check.md) 2). Mitigation: the terminals and process-tool contracts on all three OSes in CI.
7. **More processes during the transition:** Electron, the TS server, `podcode-core`, and the claude-worker if the fallback is needed. Baseline memory rises a little until R13. The ACH-253 sidecar's RSS will be measured in R1.
8. **Cost and calendar.** The work is weeks of agent-time across seven agents and is bounded by engine room (ACH-D185). Not a release blocker: main stays releasable, with every slice off by default until proven.
9. **Rust in a TypeScript team.** Reviews need someone fluent. Mitigation: small slices; `cargo clippy -D warnings` and `cargo test` in CI from R1.

### 6.2 What we would not port

- **The web UI and Electron main, preload, browser.ts and lanRelay** (ACH-D94 keeps Electron).
- **The Claude Agent SDK.** It is not ported: Rust speaks the CLI's protocol directly (ACH-254). The SDK survives only in the fallback worker, if fast mode or `set_permission_mode` can't be matched.
- **Scripts:** release, heavy.mjs, capture kit and stall-repro.
- **Web and shared tests:** the 553 web and 72 shared tests stay TypeScript.
- **One-time migrations:** the `~/.agentscode` move (boot.ts, dataDir.ts). TypeScript keeps running it until R14; Rust never carries it (§7).
- **Route aliases with no caller:** `super/goals` and the `notes/:id/issues` alias. They are ported in their slices and dropped at R14 (§7).

---

## 7. Open questions

| Question | Who answers | Blocks |
| --- | --- | --- |
| ~~ACH-254~~ **Done:** Rust drives `claude` and `codex` directly. The remaining Claude items (fast mode, `set_permission_mode`, images, fork, the binary's source) are in R10. | | |
| ACH-255: rmcp with the 71 tools and the mid-turn wrapper; binary size and start time | Eli, spike | R8 |
| ~~Hal's coupling section~~ **Done:** inventory-core.md (f) recommends pure leaves, the HTTP/WS front, transcripts (7 manager call sites, the narrowest cut), ProjectRefs, the SuperStore, the comms core after Store gets a command API, and the runtime last. The plan follows that order, including the SuperStore before the comms core inside R11 (§2.5). | | |
| ~~Version policy~~ **Decided by the SuperAgent (2026-12-05):** keep the `super/goals` and `notes` aliases, port them in their slices and drop them only at R14. Rust does not carry the `~/.agentscode` migration: TypeScript keeps running it until R14. | | |
| ~~Windows code signing~~ **Decided by the SuperAgent:** sign the new binaries the same way release.yml signs the Electron app today. No new certificate or account (outside accounts are ask-first). | | |

---

## Appendix A: every server file and its owning slice

85 files, 32,144 lines at 862e11e.

| File | LOC | Role | Owning slice |
| --- | ---: | --- | --- |
| `server/agentArchive.ts` | 276 | archives a removed agent's home | R11e |
| `server/agentHome.ts` | 440 | agent homes: soul, memory, prompt files | R11e |
| `server/agents/antigravity.ts` | 605 | Antigravity runner (agy acp) | R10 |
| `server/agents/claude.ts` | 902 | Claude Agent SDK runner | R10 (Rust CLI driver; Node worker only as fallback) |
| `server/agents/codex.ts` | 408 | Codex runner (exec --json) | R10 |
| `server/agents/describe.ts` | 229 | tool calls to short human text | R10 |
| `server/agents/orcacode.ts` | 458 | OrcaCode runner (--json) | R10 |
| `server/agents/runner.ts` | 311 | runner interfaces; the runner protocol is defined from these | R10 |
| `server/agents/scoped.ts` | 258 | scope and credential expiry for engine processes | R10 |
| `server/app.ts` | 815 | Express app, guards, route table, WS upgrades | R1, R3, R11f |
| `server/attachments.ts` | 113 | pasted and attached images | R11e |
| `server/boot.ts` | 17 | first import: data-folder move, env hygiene | R11f |
| `server/browserBridge.ts` | 345 | server side of the Electron browser bridge | R13 |
| `server/browserStreams.ts` | 493 | agent browser tabs streamed to paired devices | R12 |
| `server/buildStamp.ts` | 29 | served build id (build.json) | R3 |
| `server/checks.ts` | 190 | run_check allow-listed commands | R9 |
| `server/cksum.ts` | 28 | POSIX cksum | R9 |
| `server/comms/channels.ts` | 669 | channels, posts, mentions | R11a |
| `server/comms/mailbox.ts` | 1,025 | durable agent-to-agent mail | R11a |
| `server/comms/mcp.ts` | 29 | stdio MCP proxy to /api/comms | R8 |
| `server/comms/staleMail.ts` | 89 | repeated and stale mail | R11a |
| `server/comms/threads.ts` | 54 | thread resolution | R11a |
| `server/comms/tools.ts` | 731 | MCP tool registry | R8 (schemas), R11a (dispatch) |
| `server/config.ts` | 119 | ports, data dir, runtimes, engine detection | R1, R13 |
| `server/dataDir.ts` | 207 | ~/.agentscode to ~/.podcode move | not ported (§7); TS runs it until R14 |
| `server/dream.ts` | 1,477 | dreaming | R11e (model calls via R10) |
| `server/engineSwitch.ts` | 85 | switching an agent's engine | R11c |
| `server/engineUsage.ts` | 183 | usage windows across engines and paired Macs | R5 |
| `server/envHygiene.ts` | 50 | env never passed to child processes | R10 |
| `server/errors.ts` | 8 | HttpError | R1 |
| `server/fileList.ts` | 63 | file listing for the @ picker | R3 |
| `server/github.ts` | 138 | read-only GitHub for the eyes tools | R9 |
| `server/githubPrs.ts` | 138 | Pull requests page data | R5 |
| `server/hub.ts` | 58 | WS fan-out | R1 (merge), R11f |
| `server/index.ts` | 151 | process entry and shutdown | R13 |
| `server/issueLinks.ts` | 232 | issue and PR links over githubPrs | R5 |
| `server/lanClient.ts` | 81 | LAN connections through Electron main | R12 |
| `server/lanProtocol.ts` | 39 | LAN protocol with Electron main | R12 |
| `server/localNetwork.ts` | 147 | Local Network permission status | R12 |
| `server/machineSecrets.ts` | 56 | sealing tokens with Electron safeStorage | R12, R13 |
| `server/machineStore.ts` | 174 | paired machines store | R12 |
| `server/machineView.ts` | 69 | namespaced ids of a machine's objects | R12 |
| `server/machines.ts` | 1,480 | paired-machine client side and relays | R12 |
| `server/manager.ts` | 6,399 | the orchestrator | R11 (all sub-slices) |
| `server/mergeIssue.ts` | 147 | exact-SHA locked merge | R9 |
| `server/models.ts` | 377 | model lists from each engine CLI | R10 |
| `server/notesApi.ts` | 159 | Notes tab read API | R6 |
| `server/openuiGuide.ts` | 51 | openui_guide tool text | R11f |
| `server/pairedMail.ts` | 42 | mail with a paired Mac's agents | R12 |
| `server/processTracker.ts` | 370 | per-turn process tree cleanup | R10 |
| `server/produced.ts` | 246 | what an agent produced, for the Overview | R11e |
| `server/projectRefs.ts` | 623 | project notes and decisions | R6 |
| `server/projects.ts` | 86 | folder picker for adding a project | R3 |
| `server/promptQueues.ts` | 221 | queued prompts on disk | R11c |
| `server/pushGuard.ts` | 461 | force-push guard, hooks and shim | R9 |
| `server/refMentions.ts` | 292 | where each note and decision is cited | R6 |
| `server/remoteAccess.ts` | 316 | remote access secrets and settings | R12 |
| `server/remoteAddress.ts` | 104 | remote listener bind addresses | R12 |
| `server/remoteControl.ts` | 246 | remote listener on and off | R12 |
| `server/remoteFolders.ts` | 116 | folders a paired device may name | R12 |
| `server/remoteRoutes.ts` | 257 | what a paired device may reach | R12 |
| `server/remoteServer.ts` | 613 | the remote listener | R12 |
| `server/restartSlot.ts` | 641 | restart slot | R9 |
| `server/reviewSandbox.ts` | 251 | review_sandbox | R9 |
| `server/skills.ts` | 220 | skills and commands for the / picker | R11f |
| `server/stallLog.ts` | 336 | stall logger | R2 (TS), R1 (Rust equivalent) |
| `server/storage.ts` | 127 | storage scan | R5 |
| `server/storageAppProtection.ts` | 86 | protects the installed app from cleanup | R5 |
| `server/storageCleanup.ts` | 443 | storage cleanup | R5 |
| `server/storageCleanupRoutes.ts` | 37 | storage cleanup routes | R5 |
| `server/storageRoutes.ts` | 42 | storage routes | R5 |
| `server/store.ts` | 431 | state.json, transcripts, channels | R4 (transcript reads), R11a |
| `server/superAgent.ts` | 1,697 | issues, asks, decision log, routines | R11b |
| `server/terminals.ts` | 377 | PTY terminals | R7 |
| `server/updaterLog.ts` | 14 | local update and restart log | R9 |
| `server/usage.ts` | 569 | engine subscription usage | R5 |
| `server/userAuth.ts` | 114 | user key, sessions, socket tickets | R3 |
| `server/userProfile.ts` | 352 | the shared user profile | R11e |
| `server/wakeups.ts` | 110 | check-backs and watches | R11d |
| `server/walkthroughs.ts` | 242 | walkthroughs | R11e |
| `server/whereabouts.ts` | 62 | which codebase an agent is working in | R11c |
| `server/work.ts` | 1,026 | Work view (read-only git) | R5 |
| `server/workOwners.ts` | 134 | branch and commit owners | R5 |
| `server/workspace.ts` | 167 | path resolution inside a root | R3 |
| `server/worktrees.ts` | 71 | agent worktrees | R11c |
