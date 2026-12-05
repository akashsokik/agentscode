# ACH-252 part 4: the test suite, and a contract-test harness for the Rust port

Author: Pia. Read-only analysis of `agent-comms-harness` at **main dbd4cc5** (pinned worktree `/tmp/ach252-wt`; the repo was not edited).
Scope: how `tests/` reaches the server today, and a harness that runs the same behaviour against either the TypeScript server or a Rust binary, so each slice of the port (ACH-251, ACH-D205) is pinned before it is moved.

## 0. Method and raw data

- **Exact per-file counts** from one full run with Node's junit reporter: `node scripts/heavy.mjs suite -- node --import ./tests/isolate.ts --test --test-reporter=junit ... tests/*.test.ts`, run with no git identity. Result: **2142 tests passed** (2141 test cases plus one `describe` suite in `pushGuard.test.ts`), across **244 files**. Raw output: `/tmp/ach252/junit-dbd4cc5.xml`.
- **File category** comes from each file's imports and named imports:
  - `createApp` from `server/app.ts`;
  - anything from `server/remoteServer.ts`;
  - `harness` from `tests/helpers.ts`;
  - `AgentManager` with `new AgentManager(`;
  - `ws`, `fetch`, `.listen(`;
  - `node:fs`, `child_process`.
  The script is `/tmp/ach252-work/classify.mjs`.
- **Test category** comes from splitting each file at its `test(` blocks and classifying each block by what it does: an HTTP call (`fetch` or a local helper that wraps it), a WebSocket, `h.manager`/`h.store`/`h.runner`, `fs`/child processes, or none. Blocks registered in a loop are scaled so each file sums to its junit count, which makes the per-test numbers estimates within a few tests. The script is `/tmp/ach252-work/pertest.mjs`.
- **Route coverage was measured, not grepped.** A preload (`/tmp/ach252-work/record.mjs`, passed as `--import`) wraps `http.Server`/`https.Server` `emit` and records, for every request a test makes against any in-process server: the method, the matched Express route (`req.route.path`), the URL path and the status. It also records WebSocket upgrades. It ran across the whole suite: 2141 of 2142 passed, and the one failure, a timing-sensitive `engineSwitch.test.ts` case, passed 17/17 three times on rerun. The route inventory is every `app.<method>('/…')` in `server/*.ts` (136 static declarations) plus 12 routes built from variables that the recorder saw: **148 routes** in all. Scripts: `routes-static.tsv`, `coverage.mjs`, `routes-level.json`.

---

## (a) How the 2142 tests reach the server

### a.1 By file: the furthest each file reaches

| Category | Files | Tests | What it means | Examples |
|---|---:|---:|---|---|
| **HTTP / WebSocket** (`createApp`, `createRemoteServer`, or a listening server) | 44 | 519 | The file starts a real listener for at least one test | `work.test.ts` (41), `dreaming.test.ts` (34), `channels.test.ts` (27), `issueLinks.test.ts` (24), `prPage.test.ts` (22), `machines.test.ts` (21), `userAuth.test.ts` (8), `websocket.test.ts` (3) |
| **AgentManager harness, in process** (`harness()` or `new AgentManager`) | 50 | 521 | Drives the real manager and store, with fake runners | `antigravity.test.ts` (28), `orcacode.test.ts` (27), `sideAnswers.test.ts` (24), `midTurnMail.test.ts` (23), `claimFollowups.test.ts` (21), `issueClaims.test.ts` (18) |
| **Server module with fs** (imports `server/*` and uses temp dirs, files or child processes, without the manager) | 30 | 290 | One module against a real temp folder | `storageCleanup.test.ts` (35), `restartSlot.test.ts` (29), `processTracker.test.ts` (19), `issueModel.test.ts` (17), `mailbox.test.ts` (17) |
| **Server pure functions** (imports `server/*`, no fs) | 12 | 59 | Functions in, values out | `browserStreams.test.ts`, `cksum.test.ts`, `engines.test.ts`, `localNetwork.test.ts` |
| *Server-facing subtotal* | **136** | **1389** | **Imports server internals, directly or through `tests/helpers.ts`** | |
| Shared pure (`shared/*` only) | 11 | 72 | Logic the server also uses (mentions, ids, avatars) | `agentName.test.ts`, `avatarBots.test.ts`, `brandMark.test.ts` |
| Web UI logic (`web/*`, no server) | 77 | 553 | Stays in TypeScript whatever the backend is | `issuesPage.test.ts` (26), `tabContent.test.ts` (19), `settingsPage.test.ts` (18), `outbox.test.ts` (17) |
| Scripts, packaging, Electron, source-text checks | 20 | 127 | `restart-desktop.sh`, `install.sh`, `heavy.mjs`, release, signing, CI file | `restartDesktop.test.ts` (23), `devSigning.test.ts` (19), `heavyQueue.test.ts`, `ciWorkflow.test.ts` |
| *Not server-facing subtotal* | **108** | **752** | | |
| **Total** | **244** | **2141** | | |

### a.2 By test: what each test actually does

A file in the HTTP group usually has only one or two tests on the wire. For example, `dreaming.test.ts` has 34 tests and starts a listener in one of them (`tests/dreaming.test.ts:951`).

| What the test does | Tests (estimated) |
|---|---:|
| Over **HTTP** | 42 |
| Over a **WebSocket** | 25 |
| **AgentManager in process** (no wire) | 445 |
| Server module with fs or processes | 296 |
| Pure: server-facing files | 582 |
| Pure: shared | 76 |
| Pure: web | 574 |
| Pure: other (scripts, static checks) | 101 |
| **Total** | **2141** |

**How many could run against an external server URL today.** Of the 67 HTTP and WebSocket tests:

| Readiness | Tests | What changes |
|---|---:|---|
| **Black-box now**: no server internals before or after the first request | **33** | Only how the server is started. Examples: `http.test.ts` (local-only guard, comms token, file API), `userAuth.test.ts` (7: key on every route, sockets, browser sign-in), `terminals.test.ts` (7), `websocket.test.ts` (3), `superIssues.test.ts` "manages issues over HTTP", `userProfile.test.ts`, `routines.test.ts`, `storage.test.ts` (2), `stallLog.test.ts` (2), `transcriptResume.test.ts`, plus 5 `machines`/`remoteBrowser*` tests that need two servers |
| **Seed-only**: internals used only to set up state before the first request | **14** | Needs seeding through HTTP or a data-dir fixture. Examples: `http.test.ts` image uploads, `notesTab.test.ts`, `prPage.test.ts`, `usage.test.ts` (2), `remoteServer.test.ts` (3), `staleBuild.test.ts` |
| **White-box**: asserts on or drives internals after requests | **20** | Must be rewritten against the façade in (c). Examples: `channels.test.ts` "the channel API creates, posts, lists and deletes" (drives a FakeRunner), `sendId.test.ts` "the routes take sendId", `dreaming.test.ts` routes, `projectLeads.test.ts` (3), `heldMailHealth.test.ts` (2), `superAgent.test.ts` |

**Totals for the port:**
- **33 tests (1.5%)** could run against a URL unchanged except for how the server starts.
- **47** could, given data-dir seeding.
- **2074** import server internals or test code that isn't the server. Of these, **1389** are in server-facing files.

**Can the manager tests be converted?**
- 237 of the 445 in-process manager tests use only the manager's public methods, the fake runners and the captured events. A façade with the same verbs over HTTP could serve them.
- 208 reach private state: `as unknown as {…}`, `h.store.*`, private fields.
- 199 drive a `FakeRunner`. 12 control a clock: `claimClock` in 10 files, `mock.timers` in 7.
- Of the calls to the 40 manager methods tests use most, **1426 of 1687 already have an HTTP route** (table in c.6). `commsTool` (164 calls) is `POST /api/comms` with a Bearer token. `shutdown` and `syncRestart` are process restarts.

---

## (b) The in-process harness today: helpers and what they stub

**`tests/isolate.ts`**
- Preloaded for every file (`package.json` `test:now`: `node --import ./tests/isolate.ts --test`).
- Deletes `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and `GIT_COMMON_DIR`, so no test can act on a real repository.
- Re-exports `gitEnv` and `withoutGitRepoEnv` (`server/envHygiene.ts`).

**`tests/helpers.ts`**, the core:

| Helper | Line | What it provides or stubs |
|---|---|---|
| `harness(engines?, { idleProcessMs?, claimClock? })` | :143 | A temp data dir (`tempDir('state')` + `.podcode`), a real `Store` (`server/store.ts`) and a real `AgentManager` (`server/manager.ts`). Stubs: broadcast goes into an `events: ServerEvent[]` array instead of the Hub; every engine reports available at `/usr/bin/false`; `createRunner` returns a `FakeRunner` per agent (kept in `runners`); `dreamEngine` is a `FakeDreamEngine`; worktrees go under the temp dir; `idleProcessMs` and `claimClock` are injectable. Calls `manager.init()`. |
| `FakeRunner` | :81 | Stands in for the provider (`server/agents/runner.ts:125` `Runner`). `send()` records the prompt and fires `hooks.turnStart`. `complete(ok, summary)` fires `turnEnd` then `ready`. `interrupt()` ends the turn as stopped. `setAutonomy`, `setModel` and `setEffort` do nothing. |
| `FakeDreamEngine` | :118 | Answers dream requests from a queue, records prompts, and reports fixed tokens and cost |
| `tempDir`, `projectDir` | :14, end | Real folders under `os.tmpdir()`; ALL-N39: never list TMPDIR |
| `settle(rounds=6)`, `tick` | :61 | Waits a few `setImmediate` rounds: "the manager is idle". There is no wire equivalent today (see c.3). |
| `waitFor(check, what, timeoutMs=20s)` | :70 | Polls with a ceiling; never a fixed sleep (ACH-108) |
| `scriptEnv()` | :55 | Environment without `PODCODE_*`/`AGENTSCODE_*`, for script tests |
| `devtoolsTab()` | :24 | Opens a Chrome tab for browser tests |

**Other helpers and fixtures**
- `tests/fakeElectron.ts`: a minimal Electron (windows, views, session) for `electron/browser.ts`, loaded through a resolve hook in `browserQuit.test.ts`.
- `tests/remoteBrowserHelpers.ts`: a stand-in desktop main process on the browser bridge, and a "Mac mini" remote listener plus a "laptop" `Machines` in one process (`MINI = 100.64.0.7:4330`). No Electron, no real network.
- `tests/fixtures/antigravity/fake-agy.mjs`: **already a real stdio engine fake**. It speaks ACP (JSON-RPC over stdio) and replays `> `/`< ` ndjson recordings, including permission requests, cancels and hangs (`FAKE_AGY_FIXTURE`, `FAKE_AGY_STEP_MS`, `FAKE_AGY_IGNORE_CANCEL`). 14 recordings sit beside it. This is the template for the engine stubs in (c).
- `scripts/capture-kit/instance.ts` (`StandInRunner` at :76, `startInstance` at :101): an isolated full server on a free port and its own data dir, with agents seeded in given states. This is the closest precedent for "boot a server and seed it".

**Stubs set in individual tests** (count of files):

| Stub | Files | What it does |
|---|---:|---|
| `createRunner:` | 16 | Own runner stand-ins |
| `OPEN_AUTH` | 24 | `server/userAuth.ts:94`: no user key at all |
| `UserKey` | 11 | The real per-run key |
| `claimClock` | 10 | A controllable clock for claim leases |
| `mock.timers` | 7 | Fake timers |
| `mock.method` | 9 | Method stubs |
| `restartSlotStart`/`restartSlotRead` | 4 | Restart slot stand-ins |
| `sandboxRunner`/`mergeRunner` | 1 | Review sandbox and merge stand-ins |
| `pairedMentions`/`pairedMail` | 2 | Paired-machine stand-ins |
| `engineUsage` | 2 | Usage readings |
| `GitRunner` | 3 | Git stand-ins in `work.test.ts` and others |
| `gh: (args)` | 1 | A `gh` stand-in (`prPage.test.ts`) |
| Fake binaries on `PATH` | 4 | `osascript`, `curl`, `open` and similar, written to a temp `bin/` (`restartDesktop.test.ts`) |

Also: `tempDir(` in 73 files, `.listen(0` in 43, `createApp(` in 27, `new AgentManager(` in 30.

**Where the stubs plug in.**
- **Runners:** `AgentManager` option `createRunner`.
- **Engine availability:** the constructor's engines map; in production, `detectEngine` in `server/config.ts:80`, using `findBinary` on `PATH` at `:55`.
- **Clocks:** `claimClock` and `idleProcessMs`. Other code uses `Date.now()` directly, for example `inQuietHours(settings, new Date())`.
- **fs:** real temp folders; nothing is mocked.
- **Network:** `127.0.0.1:0`.
- **Auth:** `OPEN_AUTH` or `UserKey`.

---

## (c) Contract-test harness design

### c.1 Target selection

One environment variable picks what a contract test talks to:

```
PODCODE_CONTRACT_TARGET = inproc     # default: createApp(manager, …) on 127.0.0.1:0 in this process, as today
                        = ts         # spawn `node server/index.ts` as a child: the TS server, black-box
                        = rust       # spawn $PODCODE_RUST_BIN (the Rust server), black-box
                        = url        # attach to a running server: PODCODE_CONTRACT_URL, PODCODE_CONTRACT_HOME, PODCODE_CONTRACT_KEY
```

A new `tests/contract/target.ts` exports `start(opts) → Target`:

```ts
interface Target {
  base: string;                    // http://127.0.0.1:<port>
  home: string;                    // its data dir (seeded before start)
  key: string;                     // x-podcode-user value
  http(method, path, body?, headers?): Promise<{ status, headers, json, text }>;
  ws(path = '/ws'): Promise<EventStream>;   // gets a socket ticket and connects (see c.3)
  api: ContractApi;                // the façade: create, send, commsTool, postToChannel… (c.6)
  engine(kind): EngineControl;     // drives the stub engine's turns (c.3)
  idle(): Promise<void>;           // the wire version of settle()
  restart(): Promise<void>;        // stop, then start again on the same home: replaces syncRestart and shutdown
  stop(): Promise<void>;
}
```

- `inproc` keeps every current test working and fast. CI runs the contract folder under `ts` and `rust`.
- A child is told where to work through things the TS server already reads:
  - `PORT` (`server/config.ts:19`);
  - `PODCODE_HOME` (`server/dataDir.ts`);
  - `PODCODE_DISABLE_UPDATES=1`;
  - a `PATH` that puts the stub engines first, since engines are found on `PATH` (`server/config.ts:55,80`).

**Two small server changes are needed, in both the TS and Rust servers, and only in contract mode:**
1. **`PODCODE_CONTRACT_KEY=<64 hex>`** makes the `UserKey` use that token. Today the key is random per run (`server/userAuth.ts:29`). The desktop app receives it over `parentPort`. A browser gets it by redeeming the printed `/login?code=…` link, whose HTML embeds the session token (`server/app.ts` `/login`). A harness could scrape that, but it is brittle.
2. **`PORT=0`** support, with the bound port written to `$PODCODE_HOME/contract.json` (`{ port, pid, build }`), so parallel CI jobs never collide on 4320.

### c.2 Seeding state

**Data-dir fixtures.**
- Folders under `tests/contract/fixtures/<name>/`, laid out like `~/.podcode`. The files that matter here, all read by `server/store.ts` and its siblings:
  - `state.json`, `issues.json`, `super.json`, `queued-prompts.json`, `user.md`;
  - `transcripts/<agentId>.jsonl`, `channels/<id>.jsonl`;
  - `projects/<CODE>/{notes,decisions}`;
  - `agents/<id>/` homes (soul and memory).
- The harness copies a fixture to a fresh temp home before `start()`.

**A small builder writes them**, so tests don't hand-write JSON:

```ts
const home = seed()
  .project('web')
  .agent({ name: 'Ada', project: 'web', engine: 'claude' })
  .transcript('Ada', [{ kind: 'user', text: 'Fix the flaky test' }, …])
  .issue({ key: 'ACH-1', status: 'todo' })
  .heldMail('SuperAgent', 2)
  .write();
```

**Prefer the public API over files.** Seed through routes wherever one exists: `POST /api/projects`, `/api/agents`, `/api/channels`, `/api/super`, `/api/super/issues`, `/api/profile`. Use files only for state with no route: history, held mail, claim leases with times, dreams, paired machines. This keeps fixtures small and checks the file formats only where we mean to.

**Data-dir compatibility is itself a contract.**
- A fixed set of recorded homes (one per schema era), committed to `tests/contract/homes/`.
- The test boots each one and compares `GET /api/state`, `GET /api/agents/:id/entries` and `GET /api/channels/:id/posts` against golden output.
- This pins that a Rust server reads the user's existing `~/.podcode` exactly as TS does, which no test does today.

**Clocks.**
- In contract mode, a test-only route `POST /__contract/clock { advanceMs }` is enabled when `PODCODE_CONTRACT=1`. The claim clock, lease checks and quiet-hours checks read that clock.
- The 12 clock-controlled manager tests need it. Everything else uses real time with `waitFor` ceilings.

**Idle barrier.**
- `GET /__contract/idle` resolves once no turn is starting, no mail is delivering and no write is pending.
- It replaces `settle()`, which counts in-process ticks and means nothing across a process boundary.

### c.3 Fake engines: a stub runner protocol the Rust side can spawn

Two levels:

**Level 1: protocol fakes, one per engine (fidelity).** For the slice that ports each runner. Executables named `claude`, `codex`, `orcacode` and `agy` go in a `bin/` first on `PATH`.

| Engine | What the fake speaks | Status |
|---|---|---|
| `agy` | ACP: JSON-RPC over stdio | Exists: `tests/fixtures/antigravity/fake-agy.mjs` |
| `claude` | The CLI's `--output-format stream-json` as the Agent SDK drives it (`server/agents/claude.ts:15`; `pathToClaudeCodeExecutable` at `:565`) | To build |
| `codex` | One `codex exec --json` process per turn, then `exec resume <thread>` (`server/agents/codex.ts:95`) | To build |
| `orcacode` | Its CLI protocol (`server/agents/orcacode.ts:278`) | To build |

All replay ndjson recordings taken from the TS server (`tests/fixtures/<engine>/*.ndjson`) and log what they were sent (`FAKE_*_LOG`).

**Level 2: one scripted stub (behaviour).** For the 199 tests that today call `h.runner(id).complete()` and similar.

- The same executable, in stub mode (`PODCODE_FAKE_ENGINE=stub`), connects to a control socket the harness opens (`PODCODE_FAKE_ENGINE_CTL=/tmp/…/ctl.sock`).
- It announces itself: `{ hello, agentId, cwd, argv, env: [names] }`.
- From then on it forwards what the server asked and does what the test says.
- The messages are `RunnerHooks` (`server/agents/runner.ts:70`) and `Runner` (`:125`) serialised as JSON lines:
  - server to engine: `send{text,task,images}`, `interrupt{keepQueue}`, `setModel`, `setAutonomy`, `setEffort`, `close`;
  - engine to server: `session{id}`, `entry{…}`, `activity{text}`, `context{used,window}`, `approval{request}` (answered with the decision), `turnEnd{ok,summary,error,stopped}`, `ready`, `closed{error}`.
- Within each engine's protocol the stub is driven per message, so the server can't tell it from the real engine.

```ts
const ada = target.engine('claude').agent('Ada');
await target.api.send(adaId, 'Fix it');
const turn = await ada.nextTurn();          // resolves when the prompt reaches the engine
await turn.activity('Reading store.ts');
const decision = await turn.ask({ tool: 'Bash', input: 'rm -rf build' });  // shows as an approval
await turn.complete('Fixed it.');
```

- `EngineControl` has the same verbs as `FakeRunner`. Converting a test is mostly search-and-replace from `h.runner(id).complete()` to `(await ada.nextTurn()).complete()`.
- **Dreams** use the same fake as a one-shot reply queue, replacing `FakeDreamEngine`.

### c.4 Comparing responses and WebSocket streams

**Normalisation before any comparison.** One function, used both when recording and when checking:
- UUIDs and ids become `<id:N>`, numbered by first appearance, so the same id keeps the same label within a trace;
- `ts`, `at`, `*At` become `<ts>`, and ordering is checked separately;
- absolute paths become `$HOME` or `$PROJECT:<name>`;
- port becomes `$PORT`; build ids and versions become `<build>`;
- sorted keys;
- known reorderable lists (`agents`, `projects`) sorted by a stable key.

**HTTP.** Compare:
- the status;
- a header allow-list per route: `content-type`; `cache-control` on sensitive routes; CSP on `/login`;
- the normalised JSON body, or the text body for non-JSON.

Error bodies are part of the contract (`{ error }`, `server/app.ts` `apiError`).

**WebSocket.** An `EventStream` records frames with arrival order. Matchers:
- `snapshotFirst()`: the first frame is a `snapshot` (`shared/types.ts:1120`, `ServerEvent`).
- `toInclude([...], { ordered: 'per-key' })`: events in order **per entity key** (agent id, entry id, channel id, issue key), not globally. A Rust server may interleave unrelated entities differently and still be correct.
- `upsertsTo(id, final)`: for streamed `entry` and `agent` upserts, compare the final state of each id and the required intermediate milestones (for example user entry, then running, then done), not every chunk.
- `noneOf(types)` within a window, for "must not broadcast" checks such as held mail.

**Golden traces from the TS server.**
- Record mode: `PODCODE_CONTRACT_RECORD=1` with `PODCODE_CONTRACT_TARGET=ts`. Each contract test writes `tests/contract/golden/<file>/<test>.json`, a list of steps:
  - `{ http: { req, res } }`
  - `{ ws: [frames] }`
  - `{ engine: [messages] }`
  - `{ files: { path: normalised content } }`
  All are normalised.
- Check mode against `rust`: run the same steps and diff each normalised step. A mismatch prints a JSON-patch-style path, for example `steps[3].res.body.agents[<id:2>].status: 'idle' != 'working'`.
- Goldens are reviewed like code. Re-recording on purpose is `npm run contract:record -- <file>`.
- **Precedent:** the preload recorder used for this report (`/tmp/ach252-work/record.mjs`, wrapping `http.Server.prototype.emit`) captures exchanges from the TS side with no server change. A production version would also capture bodies and WS frames (the Hub's `broadcast`).

**Assertions stay primary.** Goldens catch drift in the shape of responses. The tests' own assertions, kept from today's suite, catch semantics.

### c.5 CI on Linux and macOS

- `.github/workflows/ci.yml` today: `ubuntu-latest`, `npm ci`, `npm run typecheck`, `npm test`. Add a **`contract` job**:
  - matrix `os: [ubuntu-latest, macos-latest]` × `target: [ts, rust]`;
  - steps: Node (`NODE_VERSION`), Rust (`dtolnay/rust-toolchain@stable`, cache `~/.cargo` and `target/`), `cargo build --release`, then `PODCODE_CONTRACT_TARGET=$target PODCODE_RUST_BIN=target/release/podcode-server npm run -s test:contract`;
  - on failure, upload `tests/contract/out/**` (diffs, server stdout and stderr, engine logs).
  - `rust` is allowed to fail per slice until that slice is claimed ported. A slice is **done** when its contract files pass under `rust` on both OSes.
- **No git identity on runners** (ACH-N167, ACH-N168). Fixture repos set their own `user.name`/`user.email`. Locally, mimic CI with `GIT_CONFIG_GLOBAL=<file with useConfigOnly=true> GIT_CONFIG_NOSYSTEM=1`.
- **Locally, on this Mac,** run through `scripts/heavy.mjs suite -- npm run -s test:contract`. Heavy jobs take turns across agents (ACH-165).
  - Use per-run budgets that hold under load, with timeouts reported as timeouts, not wrong exit codes (ACH-248, ALL-N43).
  - Never list TMPDIR (ALL-N39). Put homes under a per-run folder.
- **macOS-only areas** (`restart-desktop.sh`, signing, `install.sh`; 3 files with `MAC_ONLY`) are not server contracts and stay out. Terminals (`terminals.test.ts`) need a PTY on both OSes. Keep them in the matrix.
- **Port and process hygiene:**
  - `PORT=0` with `contract.json` for the bound port;
  - each child in its own process group, killed TERM then KILL in `stop()`;
  - a leak check after the suite, as `scripts/capture-kit` does (`ps … | grep podcode-contract`).

### c.6 The façade (`ContractApi`): manager verbs over the wire

Tests already use these manager methods (call counts across `tests/`). Each has a route, so `inproc` calls the manager and the other targets call the route:

| Manager method (calls) | Route |
|---|---|
| `create` (220) | `POST /api/agents` |
| `send` (202) | `POST /api/agents/:id/messages` |
| `commsTool` (164) | `POST /api/comms`, Bearer agent token (`server/app.ts`, `manager.commsCall`) |
| `updateSettings` (132) | `PATCH /api/settings` |
| `addProject` (111) | `POST /api/projects` |
| `updateIssue` (90) | `PATCH /api/super/issues/:issueId` |
| `update` (86) | `PATCH /api/agents/:id` |
| `postToChannel` (70) | `POST /api/channels/:id/posts` |
| `superView` (65) | `GET /api/super` |
| `addIssue` (64) | `POST /api/super/issues` |
| `createSuper` (51) | `POST /api/super` |
| `setProjectLead` (44) | `PATCH /api/projects/:id/lead` |
| `entries` (41) | `GET /api/agents/:id/entries` |
| `snapshot` (35) | `GET /api/state` |
| `stop` (26) | `POST /api/agents/:id/stop` |
| `remove` (24) | `DELETE /api/agents/:id` |
| `createChannel` (22) | `POST /api/channels` |
| `undoSuper` (21) | `POST /api/super/log/:actionId/undo` |
| `answerSuper` (14) | `POST /api/super/asks/:askId` |
| `memory` (13) | `GET /api/agents/:id/memory` |
| `newSession` (9) | `POST /api/agents/:id/new-session` |
| `issueAction` (7) | `POST /api/super/issues/:issueId/{move,retry,release,cancel}` |
| `shutdown` (76), `syncRestart` (13) | `target.restart()` |

- The agent token for `/api/comms` is the one the server hands its MCP process (`PODCODE_TOKEN`). The stub engine reports it in `hello`, so `target.api.commsTool(agentId, tool, args)` works black-box.
- **Private state reads** (`h.store.*`, `as unknown as`; 208 tests) become reads of public routes, or of the data dir's files where the file format is itself the contract. A test that can do neither is testing an internal and becomes a Rust unit test in the slice that owns that module.

### c.7 Order of work

1. Build `target.ts` with the `inproc` and `ts` targets, the idle and clock endpoints, the contract key, and the façade. Port the 33 black-box tests and the 14 seed-only tests to `tests/contract/`.
2. Build the Level-2 stub engine. Convert the façade-ready manager tests (about 237) by area, starting with the gaps in (d).
3. Recorded homes, and golden traces from `ts`.
4. Per Rust slice: Level-1 protocol fakes for runners. Pure and module tests (59 server pure, 290 server module, 72 shared) become Rust unit tests from shared table-driven fixtures, so one set of cases pins both sides.

---

## (d) API areas with no black-box coverage today, ranked by risk

**Measured over all 2142 tests** (method in §0). "Success path" means a test outside the `userAuth.test.ts` auth sweep got a 2xx from the route.

| Coverage level | Routes |
|---|---:|
| Success path covered | 108 |
| …of which reached **only** through the paired-Mac and remote tests (`machines`, `remote*`), which forward through a second server | 39 |
| Errors only (400/403/404/409) | 18 |
| Hit only by the auth sweep, which sends every route a request to check the key (`userAuth.test.ts`: 111 routes, mostly 400/404 with made-up ids) | 19 |
| Never hit | 3 |
| **Total** | **148** |

**WebSocket.**
- 14 of the 25 `ServerEvent` types are ever read off a real socket (found by grepping the socket test files for event types) (`websocket.test.ts`, `staleBuild.test.ts`, `terminals.test.ts`, `machines.test.ts`, `remoteServer.test.ts`, `remoteCreate.test.ts`).
- These 11 are only ever seen in process through `h.events`: `entry`, `approval`, `approvalResolved`, `message`, `conversation`, `post`, `channel`, `channelRemoved`, `models`, `agentRemoved`, `projectRemoved`.

**Ranked gaps.** Risk weighs user impact, how likely a port is to diverge, and how thin the black-box coverage is.

1. **The agent turn loop over the wire.** Send, the user entry, a running turn with activity and entries, the end of the turn, queued prompts, stop, new session.
   - Today:
     - `POST /api/agents/:id/messages` gets 2xx answers only from `http.test.ts` (an image message, seeded through internals), `remoteHardening.test.ts` (rate limits), `sendId.test.ts` (white-box) and `machines.test.ts` (forwarded). None follows the turn that results.
     - `POST /api/agents/:id/new-session` and `/seen` are errors only (`remoteServer.test.ts`).
     - The `entry` event, which the transcript is built from, is never read from a socket.
   - All of the behaviour is pinned in process: `midTurnMail` 23, `promptQueues` 6, `engineSwitch` 17, `sendId` 9, `turnUsage` 9, `contextUsage` 6.
   - It is the product's core loop, it is the part with the most concurrency (ordering, queue, interrupt, ACH-228 send ids), and a Rust event loop will interleave differently.
   - **First contract file:** send → `entry` (user) → engine turn → `entry`/`agent` upserts → done, including mid-turn sends and stop. Needs the Level-2 stub.

2. **The agents' tool API, `POST /api/comms`.**
   - 59 tools (44 comms, 15 SuperAgent; `server/comms/tools.ts:31,39`).
   - 58 are named in tests, all through `manager.commsTool` in process (180 calls, 47 files). Over HTTP, `/api/comms` is used for only three things:
     - the bad-token refusal (`http.test.ts:57`);
     - one round trip by the real MCP process, spawned with `PODCODE_TOOLS_URL` (`http.test.ts:105`);
     - stall-log naming (`stallLogApp.test.ts`).

     No tool's behaviour is asserted over HTTP.
   - Every agent depends on this contract: claims, issues, mail, delegation, refs, check-backs, browser tools.
   - The conversion is mechanical (`commsTool(token, tool, args)` is `POST /api/comms` with a Bearer token), so this is cheap coverage with high value.
   - Start with the claim and review tools (`claim_issue`, `submit_issue`, `review_issue`), mail (`send_message`, `reply`, `report_result`) and the SuperAgent's `take_action`.

3. **The WebSocket event stream as a contract.** Snapshot first, then the 11 event types never seen on a socket; per-entity ordering; reconnect and resume (`GET /api/agents/:id/entries?from=` is covered over HTTP only, `transcriptResume.test.ts`). The web app is built entirely on this stream (`web/store.ts`). A missing or reshaped event breaks the UI silently.

4. **Approvals and questions.**
   - `POST /api/approvals/:id` is errors only. `approval`/`approvalResolved` events never go over a socket.
   - `POST /api/super/asks/:askId` is errors only. `POST /api/super/log/:actionId/undo` is errors only.
   - Mistakes here let a tool run without consent, or leave an agent waiting forever. Pin allow, deny, answer and timeout, with the stub engine's `turn.ask()`.

5. **Settings and the data dir.**
   - `PATCH /api/settings` is hit only by the auth sweep, although `updateSettings` is the fourth most-used manager call (132). Quiet hours, autonomy and wake budgets all live here (ACH-245, ALL-D19).
   - No test boots a server on an existing data dir and checks it is read identically. For a rewrite, that is the main risk to user data.
   - Add recorded homes (c.2) and a settings round trip.

6. **Push guard and local update, which touch safety and the install.**
   - `POST /api/push-guard/redeem` and `/check` are hit only by the sweep. The git hooks call them, so a wrong answer lets a refused push through.
   - `GET/POST /api/update/local` are hit only by the sweep.
   - Pin them black-box with fixture repos that have their own identity.

7. **Read routes on an agent's work, reached only by the remote sweep with errors:**
   - `GET /api/agents/:id/{commands,produced,walkthroughs,walkthroughs/:wid,…/images/:file,…/markdown,browser-shots/:file}`
   - `GET /api/files/list`
   - `GET /api/work/{changes,diff}`
   - `DELETE /api/agents/:id/walkthroughs/:wid` (success only through `machines` forwarding)

   They are heavy on file reads and paths, where path handling must match (traversal refusals; `http.test.ts` covers this only for the file API).

8. **Folder picker and legacy goal routes.**
   - `GET /api/fs`, `POST /api/fs/mkdir`: sweep only; path safety.
   - `/api/super/goals*` (the pre-ACH-D38 aliases): sweep only.
   - `POST /api/super/issues/:issueId/{retry,release,cancel}`: retry is sweep only; the Board uses these.

9. **Machines management.** `PATCH /api/machines/:id` and `POST /api/machines/:id/reconnect` are never hit. 39 routes are covered only through the paired-Mac forwarder, so a port of `server/machines.ts` must keep the forwarder's rewriting identical; `machines.test.ts` pins it, but in process. Port the remote listener late and keep these tests whole.

10. **App shell and sign-in.** `GET /` is never hit. `/login`, `/browser-auth-sw.js` and `/signed-in` are covered by the sweep plus the Chromium sign-in test in `userAuth.test.ts`. Low risk while the web app is served unchanged, but `/login`'s CSP and one-time code semantics must be pinned before that slice.

**Already strong black-box contracts, kept as they are:**
- the local-only guard and the user key on every route (`http.test.ts`, `userAuth.test.ts`);
- terminals over WS (`terminals.test.ts`, 7 tests);
- issues CRUD over HTTP (`superIssues.test.ts`);
- the profile (`userProfile.test.ts`);
- routines; storage reveal and cleanup;
- the remote listener's allow-list (`remoteServer.test.ts` hits 56 routes);
- transcript resume.

Port these to `tests/contract/` first: they are the 33 + 14 from (a.2).

---

### Files cited

- **tests:** `tests/helpers.ts`, `tests/isolate.ts`, `tests/fakeElectron.ts`, `tests/remoteBrowserHelpers.ts`, `tests/fixtures/antigravity/fake-agy.mjs`, and the test files named in each table.
- **server:**
  - `server/app.ts`: `createApp` :147, `ApiRoute` :278, `apiRoutes` :299, `createServer` :711, `/api/comms`, `/login`
  - `server/remoteServer.ts`: `createRemoteServer` :222; `server/remoteRoutes.ts`
  - `server/config.ts`: `PORT` :19, `findBinary` :55, `detectEngine` :80
  - `server/dataDir.ts`: `PODCODE_HOME`
  - `server/userAuth.ts`: `UserKey` :29, `OPEN_AUTH` :94
  - `server/agents/runner.ts`: `RunnerHooks` :70, `RunnerContext` :94, `Runner` :125
  - `server/agents/claude.ts`, `codex.ts`, `orcacode.ts`, `antigravity.ts`
  - `server/comms/tools.ts`: :31, :39
  - `server/store.ts`, `server/manager.ts`, `server/machines.ts`, `server/storageRoutes.ts`, `server/storageCleanupRoutes.ts`, `server/remoteControl.ts`
- **elsewhere:** `shared/types.ts:1120` (`ServerEvent`), `scripts/capture-kit/instance.ts` (:76, :101), `scripts/heavy.mjs`, `.github/workflows/ci.yml`, `package.json` (`test:now`).
- **notes:** ACH-N167, ACH-N168, ALL-N39, ALL-N43, ACH-165, ACH-248.

### Raw data

All in `/tmp/ach252-work/` unless noted:
- `/tmp/ach252/junit-dbd4cc5.xml`: per-test results;
- `classes.json`: per-file category, signals and server modules;
- `pertest.json`: per-test kind and black-box readiness;
- `routes-static.tsv`, `routes-level.json`, `coverage.json`: routes and their coverage level;
- `hits/*.ndjson`: every recorded request;
- `classify.mjs`, `pertest.mjs`, `record.mjs`, `coverage.mjs`: the scripts.
