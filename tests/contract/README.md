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

These files are not part of `npm test`: its glob is `tests/*.test.ts`. They are typechecked with the server sources (`tsconfig.server.json` includes `tests/`).

`test:contract:now` passes `--test-force-exit`. Under `inproc`, a route that starts model discovery arms the Claude probe's 45 s timer (`models.ts` `withTimeout` never clears it), and that would hold a test file's process open long after its tests. A child server is simply killed.

## The harness: `target.ts`

`start(options?)` returns a `Target`:

| Member | What it is |
|---|---|
| `base`, `key`, `home`, `run` | The server's URL, the user key, its data folder, and the run folder |
| `http(method, route, body?, headers?)` | A request with the key. A write also carries the server's own Origin, as the app's page does. |
| `ws(route?)` | A socket opened as a browser page does: a one-time ticket (`POST /api/auth/socket-ticket`) as its subprotocol. It listens before the socket opens. |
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

**`inproc`** builds the same `createServer` the app runs, in this process, without Electron, paired machines or remote access.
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
- **`GET /__contract/idle[?timeoutMs=]`:** 200 once the server's own async work has settled. That is sends still being checked (ACH-228), prompt-queue writes and the state.json save (`AgentManager.idle`). It never waits for an agent's turn. On a timeout it answers 503 with what is still pending.
- **`POST /__contract/clock {advanceMs}`:** moves the clock that claim leases (`claimClock`), quiet hours and the SuperAgent's wake checks (`clock`) read. Only forward, at most a year per step. **Limit:** timers already set on real time (lease sweeps, debounces) are not fired by a move; a test that needs one must wait for it.
- **usage read from stand-ins only** (ACH-304): the Keychain through `PODCODE_CONTRACT_SECURITY`, and Claude's endpoint at `PODCODE_CONTRACT_CLAUDE_USAGE_URL`, which must be a loopback `http` URL. A stand-in that was not given makes that read refuse ("Claude usage is not read in contract runs."). The real `/usr/bin/security` and api.anthropic.com are never asked. `tests/usageContract.test.ts` covers this.

Both routes need the key; they sit outside `/api`, so they check it themselves. They are mounted by `createServer` only when it is given contract hooks, never by `apiRoutes`, so the `/api` route sweeps never see them.

## What a Rust target must honour (R1, ACH-258)

`target.ts` starts `PODCODE_RUST_BIN` exactly as it starts `node server/index.ts`. The binary must:

- **Read its settings from the environment:**
  - `PORT` (listen on 127.0.0.1 there);
  - `HOME`;
  - `PODCODE_HOME` (its data folder);
  - `PATH`, with the stand-ins first: find engines on `PATH` before any other folder, so a real CLI can never run.
- **Gate contract mode the same way.** Honour `PODCODE_CONTRACT=1` with `PODCODE_CONTRACT_KEY` (64 hex digits) only in a development build.
  - Take both out of its environment before starting any child.
  - Exit non-zero, naming "64 hex digits", when the key is malformed.
  - Ignore a key given without `PODCODE_CONTRACT=1`.
- **Show it is ready:** `GET /api/health` answers 200 without the key. The harness polls it for up to 60 s.
- **Report a taken port:** when the port is taken, print a line matching `is busy` or `EADDRINUSE` and exit non-zero. The harness then retries on another port.
- **Print sign-in codes:** with no desktop app, print each browser sign-in link to stdout as `…/login?code=<code>`, a new one after each use. `loginCode()` reads them from the output.
- **Serve the contract routes:** `GET /__contract/idle[?timeoutMs=]` (200 when settled, 503 with `{ pending }` when not) and `POST /__contract/clock {advanceMs}` (`{ now }`; 400 outside 0 to a year). Both refuse without the key (401).
- **Read usage only from the stand-ins** in contract mode, as the TypeScript server does:
  - `PODCODE_CONTRACT_SECURITY` and a loopback `PODCODE_CONTRACT_CLAUDE_USAGE_URL`, and no other source;
  - refuse a read whose stand-in is missing;
  - take the contract settings out of every reader's environment.

  podcode-core's usage family does this (`src/usage_read.rs`, ACH-304).
- **Stop on TERM:** shut down when the process group gets TERM, within 5 s, before KILL.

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
