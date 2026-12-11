# Contract tests (ACH-256, Rust migration R0a)

These tests pin the server's behaviour through what any client sees: HTTP, the app's WebSocket, and files in its data folder. The same tests run against the TypeScript server and, slice by slice, the Rust one (docs/rust-migration/PLAN.md section 5; the design is in inputs/tests.md (c), with Ivy's corrections in inputs/tests-check.md).

## Running

```sh
npm run test:contract                                  # inproc, through scripts/heavy.mjs
PODCODE_CONTRACT_TARGET=ts npm run test:contract       # `node server/index.ts` as a child server
PODCODE_CONTRACT_TARGET=rust PODCODE_RUST_BIN=… npm run test:contract
PODCODE_CONTRACT_TARGET=rust PODCODE_RUST_BIN=… PODCODE_CONTRACT_FAMILIES=terminals npm run test:contract   # those families on Rust (rust.json)
PODCODE_CONTRACT_TARGET=url PODCODE_CONTRACT_URL=http://127.0.0.1:4320 PODCODE_CONTRACT_KEY=… npm run test:contract
```

`PODCODE_CONTRACT_KEEP=1` keeps each run folder (server log, stand-in log, data folder) for a look afterwards.

`npm run contract:record` re-records the goldens (below) from the TS server. Any other run compares with them.

These files are not part of `npm test`: its glob is `tests/*.test.ts`. They are typechecked with the server sources (`tsconfig.server.json` includes `tests/`).

`test:contract:now` passes `--test-force-exit`. Under `inproc`, a route that starts model discovery arms the Claude probe's 45 s timer (`models.ts` `withTimeout` never clears it), and that would hold a test file's process open long after its tests. A child server is simply killed.

## The harness: `target.ts`

`start(options?)` returns a `Target`:

| Member | What it is |
|---|---|
| `base`, `key`, `home`, `run` | The server's URL, the user key, its data folder, and the run folder |
| `http(method, route, body?, headers?)` | A request with the key. A write also carries the server's own Origin, as the app's page does. |
| `ws(route?)` | A socket opened as a browser page does: a one-time ticket (`POST /api/auth/socket-ticket`) as its subprotocol. It listens before the socket opens. `superView(match)` folds the SuperAgent's view as a window does: the snapshot, then `super` events and `superPatch` events (ACH-257) through the app's own reducer. |
| `api` | The manager's verbs as the routes that carry them (tests.md c.6): `addProject`, `createAgent`, `send`, `createChannel`, `addIssue`, `comms(token, tool, args)`, and the rest |
| `engines` | The run's stub engines (`engine/hub.ts`): `nextTurn({ engine, sessionId, token, text })` hands out each prompt that reaches an engine, as a turn to drive (`say`, `tool`, `ask`, `complete`...); `invocations()`, `turns`. Not on a url target. |
| `dir(name)` | A folder in the run, for test projects |
| `loginCode(after?)` | The browser sign-in code the server printed last |
| `idle()` | `GET /__contract/idle` |
| `advanceClock(ms)` | `POST /__contract/clock` |
| `restart()` | Same data folder; a child server gets a new port, so `base` changes |
| `stop()` | Stops the server and removes the run folder |

**Every started server gets its own run folder,** made with `mkdtemp` under the system temp folder (nothing lists that folder; ALL-N39). It holds:
- `home/`: the server's `HOME`, so nothing it reads or writes is the user's own;
- `podcode/`: its data folder (`PODCODE_HOME`);
- `bin/`: `claude`, `codex`, `orcacode`, `agy`, `gh` and `security`, first on `PATH`: links to the committed stand-ins in `engine/bin/` (ACH-259, ACH-301), and a `hub.env` they source, which gives them this run's engine hub, so turns reach `t.engines`. Links, not fresh copies: a loaded Mac takes seconds to start a freshly written executable.
  - **A test that needs its own stand-in** (say a `gh` answering a fixture) uses `replaceStandIn(run, name, script)` in its `seed`. That removes the link first; a plain write to `bin/<name>` would go through the link into the committed file.
  - The harness checks the committed stand-ins after each `seed` and on `stop()`. One that changed is put back and fails the run, naming the fix (ACH-313).

**The stand-ins.** `config.ts` `findBinary` searches `PATH` and then `~/.local/bin`, `/opt/homebrew/bin` and others. With all four engine names first on `PATH`, a real engine CLI can never run.
- This matters most for Claude: the Agent SDK falls back to its own bundled `claude` when it is given no path (`models.ts`, `agents/claude.ts`, `dream.ts`).
- The stand-ins answer the start-up probes: `--version`, `--help`, and the model listings.
- Turns run through the stub engines (`engine/README.md`): agy speaks ACP and claude the Agent SDK's stream-json, and each prompt waits in `t.engines.nextTurn()` for the test to drive. Usage reads, codex and orcacode turns, and a Claude dream end at once. `gh` is always refused, so no test reaches GitHub.
- `t.engines.invocations()` lists every call a stand-in got.
- **Usage reads** (ACH-304) go only to stand-ins. `t.engines.usage({...})` sets what they answer:
  - the `security` stand-in, for Claude's Keychain item;
  - `codex app-server`'s rate limits;
  - `agy usage --json`;
  - the hub's loopback stand-in for Claude's usage endpoint (`t.engines.claudeUsageRequests` records only whether a bearer token came).

  No real credentials are in any fixture.

**A child server** (`ts`, `rust`) gets:
- a port the harness picked free, with up to 5 retries when the server says it is busy (`PORT=0` is not used: the port is read at import in many places);
- `PODCODE_CONTRACT=1` and a fresh 64-hex `PODCODE_CONTRACT_KEY`;
- `PODCODE_CONTRACT_SECURITY` (the run's `security` stand-in) and `PODCODE_CONTRACT_CLAUDE_USAGE_URL` (the hub's loopback endpoint);
- none of this process's `PODCODE_`/`AGENTSCODE_` settings.

It runs in its own process group. `stop()` sends TERM and then KILL to the whole group.

**`inproc`** builds the same `createServer` the app runs, in this process, without Electron or remote access. Paired machines are wired as `server/index.ts` wires them, with none paired, so its `/api/state` (its `machines` list included) matches a child server's.
- It sets this process's `HOME`, `PODCODE_HOME` and `PATH` once, before any server module loads, because some read the data folder at import.
- It runs no model discovery: the Claude probe's 45 s timer would hold the process open.

## The server's contract mode (`server/contract.ts`)

It is on only when all of these hold:
- `PODCODE_CONTRACT=1`;
- the server runs from its `.ts` sources;
- it is not inside an app bundle;
- it is not in the desktop app (`PODCODE_NODE`).

These settings and the usage stand-ins (below) are removed from the environment when they are read, so agents, terminals and checks never inherit the key. A server asked for contract mode with a malformed key does not start. `tests/contractGate.test.ts` covers all of this.

It gives:
- **the fixed user key;**
- **`GET /__contract/idle[?timeoutMs=]`:** 200 once the server's own async work has settled. That is sends still being checked (ACH-228), prompt-queue writes and the state.json save (`AgentManager.idle`). It never waits for an agent's turn. On a timeout it answers 503 with what is still pending. Under `"core": "rust"` the core answers it (ACH-417): after every command the turn loop was given before it, it writes queued-prompts.json and state.json now, then answers.
- **`POST /__contract/clock {advanceMs}`:** moves the clock that claim leases (`claimClock`), quiet hours and the SuperAgent's wake checks (`clock`) read. Only forward, at most a year per step. Timers already set on real time are not fired by a move.
- **`POST /__contract/tick`:** runs one SuperAgent minute callback now: due check-backs, watch hits, claim maintenance and pending updates. It returns `{now}` from the contract clock, without advancing it or waiting for an engine turn. `wakeups.test.ts` moves the clock, ticks, then drives the resulting stub turn; use `/__contract/idle` separately to settle writes. Other timers, such as debounces, still use real time. The Rust front door forwards this control to TS; the Rust core must implement the same control when enabled (ACH-276).
- **usage read from stand-ins only** (ACH-304): the Keychain through `PODCODE_CONTRACT_SECURITY`, and Claude's endpoint at `PODCODE_CONTRACT_CLAUDE_USAGE_URL`, which must be a loopback `http` URL. A stand-in that was not given makes that read refuse ("Claude usage is not read in contract runs."). The real `/usr/bin/security` and api.anthropic.com are never asked. `tests/usageContract.test.ts` covers this.

All three routes need the key; they sit outside `/api`, so they check it themselves. They are mounted by `createServer` only when it is given contract hooks, never by `apiRoutes`, so the `/api` route sweeps never see them.

## Golden traces and recorded homes (ACH-260, R0c)

A test can pin what the server answered, as well as assert what is right. Design: tests.md c.2 and c.4.

**Traces (`golden.ts`).** `traced(name, scenario, options?)` starts a target and gives the scenario a `Trace`:
- `trace.http(method, route, body?, headers?)` makes the request and records it with its status, the contract headers (content type, caching, auth challenge, security headers, location) and its body;
- `trace.note(label, value)` and `trace.frames(label, frames)` record anything else, such as state after a step or socket frames.

At the end, the trace is compared with `golden/<name>.json`. On a difference, the test fails and lists JSON paths. With `PODCODE_CONTRACT_RECORD=1`, the trace is written there instead. That is allowed only from `PODCODE_CONTRACT_TARGET=ts`, which is the reference. Review a re-recorded golden's diff like code.

**The normaliser (`normalise.ts`)** makes two runs of the same behaviour compare equal. Its header lists the rules:
- ids become `<id:N>`, in order of first appearance, and the same label marks the id wherever it appears later, routes included;
- times become `<ts>`; builds and versions become `<build>`; the SuperAgent view's version (`a1b2c3d4:17`) becomes `<version>`; 64-hex secrets become `<secret>`;
- the run's folders become `$DATA`, `$FILES`, `$HOME`, `$RUN` and `$REPO`, and the port becomes `$PORT`;
- keys are sorted, and lists the server keeps in no order (agents, projects, channels, machines, terminals) are sorted;
- `models`, `platform` and `avatar` become markers. A trace can keep `avatar`, as the homes do, because their looks are stored.

`tests/contractNormalise.test.ts` checks it as part of `npm test`.

**API goldens (`goldenApi.test.ts`, `golden/api/`, `golden/ws/`)** cover projects, agents, settings, issues, channels, the profile and routines, refusals (no key, a wrong key, another origin, an unknown route), and the socket on connect. No scenario starts a turn.

**Recorded homes (`homes/`, `homes.test.ts`, `golden/homes/`).** There is one data folder per schema era, all synthetic. Each test boots one and compares `/api/state`, every agent's entries and every channel's posts with its golden. The checks beside each golden name what that era's migration must do.

| Era | Written as | What its reader must migrate |
|---|---|---|
| `2026-12-05` | recorded (`homes/generate.ts`) | Nothing. Cy was mid-turn, so the start cuts that turn and says so (all eras). |
| `2026-12-01` | the newest, by 2e6b851^'s writer | An hourly wake cap of 0 meant no wake-ups (ACH-153), so `superWake` becomes false. |
| `2026-11-12` | by c62e80c's writer | The backlog in super.json's `issues`, in the old record: keys are given, issues.json is made. |
| `2026-11-09` | by e6ca59c^'s writer | One `projectId` per agent; looks under the first shape names; the backlog as `goals` with a `goal` undo in the log; a reply that names only its parent (`inReplyTo`). |

How the homes are made:
- `generate.ts` scripts a `ts` child server through its routes.
- It writes what has no route (history, peer mail, a running turn) with the server's own `Store`.
- It leaves out logs, tokens, remote access, paired machines, the push guard and agent caches.
- It writes paths as `$DATA` and `$FILES`. `homes.ts` `seedHome(era)` puts a run's own paths back.
- It derives each older era by a transform that follows that build's writer, using `shared/issues.ts` `legacyIssue` for the old backlog.
- No home has an issue ready to offer (each open one has its agent), and its routine is off, so a boot starts no turn. The test checks this: no new turn markers, and no agent left working.

Breaking each legacy reader fails the matching era: projectId, first-set looks, the wake cap, `goals`, the old `issues`, reply chains, the `goal` undo, and the cut turn (all eras).

Found while recording, and pinned as it is today: a home from before project codes (2026-11-09) gets ALL- keys for its project issues. Its issues are migrated before the start gives its projects their codes.

## The Rust target: podcode-core as the launcher (R1, ACH-258)

`PODCODE_CONTRACT_TARGET=rust` starts `PODCODE_RUST_BIN` exactly as `ts` starts `node server/index.ts`: the same environment, with `PORT` set and no arguments.

- **Build it first:** `(cd rust && cargo build --release -p podcode-core)`, then point `PODCODE_RUST_BIN` at `rust/target/release/podcode-core`.
- **A path that is not an executable file fails the run** and says how to build it. It is never skipped.

In that mode podcode-core is the server:
- **The front door on `PORT`.** It runs `node server/index.ts` behind it, from the checkout, on a free loopback port with `PODCODE_PUBLIC_PORT=PORT`. So every URL the TS server builds (MCP tools, push-guard hooks, sign-in links) names the front door.
- **What it proxies.** Every request and upgrade that no Rust family owns goes through byte for byte. The families in the run's `rust.json` are answered in Rust: `PODCODE_CONTRACT_FAMILIES=terminals[,…]` writes that file for a run, unless a test seeded its own.
- **The environment passes through.** The TS server gets the contract key and mode from it. podcode-core takes the same key as its own user key (ACH-N198, only in this mode, only with `PODCODE_CONTRACT=1`), so families serve exactly what the TS server would.
- **The TS server's output passes through,** so `loginCode()` reads sign-in codes as it does under `ts`.
- **A taken port** prints `Port N is busy (…; EADDRINUSE)` and exits 1. The harness then retries on another port.
- **TERM stops both;** the TS server gets 4 s before KILL. If the TS server ends, the core ends with its code.

### The remote family (R12d, ACH-373)

`tests/contract/remote.test.ts` seeds rust.json with `families.remote` on Rust and starts the server
with `start({ seed, env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: '100.64.0.7' } })`. `StartOptions.env`
passes `PODCODE_CONTRACT_*` settings, and only those, to a child server. With that setting, in a
contract run only (an accepted contract key), podcode-core's LAN listener takes the given Tailscale or
LAN address as the machine's only one and binds 127.0.0.1 in its place. A test turns remote access on
with `PATCH /api/remote { enabled: true, port: await freePort() }` and reaches the listener at
`127.0.0.1:<port>` with `Host: 100.64.0.7:<port>`, as a device would. Outside a contract run the
setting is ignored and loopback is never bound; no test binds a real address (ALL-D20).

### Core=rust (R11, ACH-340)

`PODCODE_CONTRACT_CORE=rust`, with `PODCODE_CONTRACT_TARGET=rust`, switches the core to Rust for a run (ACH-276):
- **rust.json** gets `"front": "rust"` and `"core": "rust"`, merged into whatever the test seeded, so its families stay as it wrote them.
- **The Rust core must say so.** Every answer of its own carries `x-podcode-core: rust` (ACH-339). If `/api/health` lacks it after start, the run fails with `core not active`. It never counts as a pass measured against TypeScript.
- **An unported core route** answers 503 `{"error":"core route not ported"}`. With `PODCODE_CONTRACT_CORE_LOG` set, the harness's requests and socket upgrades write each one there. Direct `fetch` calls in a test are not counted, but the report still notes the text in that file's output.
- **The report:** `PODCODE_RUST_BIN=… node scripts/contract-core-report.mjs [--json out.json] [--strict] [files…]`. It runs each contract file on its own, with a time limit, and continues after a failure. Per file it gives pass, fail, skip, timeout, error or core not active, with the unported routes it met by `routes.json` template. CI's contract job runs it on Linux and macOS and never fails the workflow, until ACH-350 makes it required.

### No TypeScript server (R13 gate, ACH-446)

`PODCODE_CONTRACT_TS_SERVER=none`, with `PODCODE_CONTRACT_TARGET=rust` and `PODCODE_CONTRACT_CORE=rust`, starts podcode-core with no TypeScript server behind it, as Electron will once R13c lands:
- **The core is started as always** (the server mode, the contract key), told `PODCODE_CONTRACT_UPSTREAM`, so it starts no `node server/index.ts`. The core takes that setting only in a contract run (`PODCODE_CONTRACT=1`).
- **A stand-in listens on that port.** Every request and socket upgrade that reaches it is something still forwarded to TypeScript: a route the core passes through, a bridge, or one of the core's own calls (the machines mirror, for example). It answers 503 `{"error":"no TypeScript server behind podcode-core","route":"…"}`, and writes `{method, route, needs: "typescript"}` to the run's `typescript-needed.jsonl` and to `PODCODE_CONTRACT_CORE_LOG`.
- **The report:** `node scripts/contract-core-report.mjs --core rust --no-ts-server [--json out.json] [files…]` runs every file that way and lists what still needs TypeScript, per file, with its owner from `typescript-owners.json` (a route, or a prefix ending in `*`). R13c, Electron without the TypeScript server, waits until that list is empty.

Everything else a Rust server must honour is what `ts` already does, and the suite checks it the same way:
- `GET /api/health` answers 200 without the key;
- the contract routes `/__contract/idle` and `/__contract/clock` need the key;
- usage is read only from the run's stand-ins (`PODCODE_CONTRACT_SECURITY`, a loopback `PODCODE_CONTRACT_CLAUDE_USAGE_URL`), as podcode-core's usage family does too (`src/usage_read.rs`, ACH-304);
- engines are found on `PATH`, with the stand-ins first.

## What was ported

The candidates are the black-box and seed-only tests in tests.md a.2, as corrected by tests-check section 2. The originals stay where they are.

| Original | Contract file | Notes |
|---|---|---|
| `http.test.ts`: foreign hosts and cross-origin writes; comms token; file API | `http.test.ts` | Black-box. The project is added over HTTP. |
| `http.test.ts`: agent images; channel images | `http.test.ts` | Seed-only. Agents and channels are made over HTTP. |
| `userAuth.test.ts`: every /api route needs the key | `userAuth.test.ts` | Routes come from `routes.json`, the app's own list, kept equal by `tests/contractRoutes.test.ts` |
| `userAuth.test.ts`: browser sign-in; a used code prints the next | `userAuth.test.ts` | Codes are read as the server prints them (`loginCode`) |
| `userAuth.test.ts`: sockets need the key | `userAuth.test.ts` | |
| `websocket.test.ts`: snapshot then live events; other origins refused | `websocket.test.ts` | The build id may be a string: a child server serves the checkout's `dist/` |
| `terminals.test.ts`: all 7 server tests | `terminals.test.ts` | Sockets carry the key and a local Origin |
| `userProfile.test.ts`: the profile over HTTP | `userProfile.test.ts` | Without the check on a fake runner's next prompt |
| `routines.test.ts`: routines over HTTP | `routines.test.ts` | |
| `superIssues.test.ts`: issues over HTTP | `superIssues.test.ts` | The `super` broadcast is read from the socket, not `h.events` |
| `notesTab.test.ts`: the notes routes never change notes | `notes.test.ts` | Notes are seeded as files before start |
| `work.test.ts`: cleanup refuses a cross-origin write | `work.test.ts` | |
| `prRepoPattern.test.ts`: a dotted repo is 400 before gh | `github.test.ts` | Only the dotted half: the well-formed half needs a gh that answers |
| `transcriptResume.test.ts`: `entries?from=` | `transcriptResume.test.ts` | History is appended to the agent's transcript file |

**25 ported, plus 5 checks of the harness itself (`harness.test.ts`).**

## Not ported, and why

Owners are as Dee set them (ACH-256), so none gets lost.

| Original | Why | Owner |
|---|---|---|
| `prPage.test.ts` | Needs a gh that answers (a fake service today) | R0d (ACH-261): the Level-2 stub and an agent token |
| `issueClaimHardening.test.ts`: the Board | Claims are made through an agent's tool calls, which need its comms token | R0d (ACH-261) |
| `userAuth.test.ts`: Chromium sign-in | Launches Chromium against the server | R0d (ACH-261), a later pass, headless only |
| `machines.test.ts` (3), `remoteBrowserStream.test.ts`, `remoteBrowserTabs.test.ts` | A second machine through in-process stand-ins (`remoteBrowserHelpers.ts`) | R12 (ACH-277): two servers or a paired device |
| `remoteServer.test.ts` (3), `remoteCreate.test.ts` | The remote listener and a paired device's stand-ins | R12 (ACH-277) |
| `storage.test.ts` (2) | Their own Express app over a fixture source, and the real Reveal opens Finder (ALL-D20) | R5 (ACH-264): a stub opener on PATH instead of Finder |
| `staleBuild.test.ts`; `websocket.test.ts`: the built app served for client routes; `userAuth.test.ts`: ACH-129 dot directories | They need a `dist/` the test controls. A child server serves the checkout's own (`config.ts` `DIST_DIR`). | R3 (ACH-262): the Rust static serving owns them; seed a `dist/` fixture in the home |
| `stallLog.test.ts` (2); `transcriptResume.test.ts`: the pure resume test; `userAuth.test.ts`: an API made without a key | Not the server, or `createApp`'s default auth, with no external equivalent | Stay unit tests: not contracts |
| `usage.test.ts` (2) | Its fake fetchers are unit tests of the tracker | Stay unit tests. `contract/usage.test.ts` (ACH-304) covers usage end to end with the stand-ins |
