# ACH-252 cross-check of tests.md (Pia), against main 862e11e

Reviewer: Ivy. Read-only, on a `git archive 862e11e` export (/tmp/ivy-x-862e11e). Pia's file and the repo are unchanged.

**Verdict:**
- **Counts and categories: hold.**
- **Harness: workable in outline, but not as written.** Five things would stop it from pointing tests at a second server, or would make that server run real engines. The "33 black-box now" figure is overstated.

## 1. Counts

| Claim (Pia, on dbd4cc5) | Checked | Mark |
|---|---|---|
| 244 files, 2141 test cases, 0 failures | Pia's `junit-dbd4cc5.xml` has 2141 `<testcase>` in 244 files, no `<failure>` | right |
| On 862e11e | My full run: 245 files, 2147 test cases. The new `coreSidecar.test.ts` adds 6, one skipped without a Rust build. Every other file's count is identical. Exit 0, 68 s, `env -u PODCODE_NEW_BUILD -u PODCODE_PREV`, junit at /tmp/ivy-junit-862e11e.xml | holds (+6, Electron/scripts category) |
| Subtotals: 136 files / 1389 tests server-facing; 108 / 752 not server-facing; a.2 rows sum to 2141; 33+14+20 = 67 = 42 HTTP + 25 WS; 2074 = 2141 − 67 | arithmetic checked | right |
| a.1 categories | My own classifier (imports and `harness`/`new AgentManager`/`createApp`/`.listen(`; `classify-tests.mjs` in my workspace) gives exactly 136 / 1389 server-facing and manager 50 / 521. The HTTP, server-fs and server-pure groups come out 42/508, 31/292, 13/68 against Pia's 44/519, 30/290, 12/59: two files on a boundary, no effect on the totals | right |
| Stub counts (OPEN_AUTH 24, UserKey 11, claimClock 10, createRunner: 16, tempDir( 73, .listen(0 43, createApp( 27, new AgentManager( 30, mock.timers 7, mock.method 9, restartSlot 4, MAC_ONLY 3) | These match when counted over **all files under tests/**, including helpers.ts and fixtures. Over `*.test.ts` only: UserKey 10, claimClock 9, createRunner: 14, new AgentManager( 28, .listen(0 42 | right (say "files under tests/") |
| Helper lines: tempDir :14, scriptEnv :55, settle :61, waitFor :70, FakeRunner :81, FakeDreamEngine :118, harness :143 | all exact; devtoolsTab is :25, not :24 | right |
| userAuth.ts UserKey :29, OPEN_AUTH :94; config.ts PORT :19, findBinary :55, detectEngine :80; runner.ts :70/:94/:125; app.ts createApp :147, ApiRoute :278, apiRoutes :299, createServer :711; remoteServer.ts :222; capture-kit :76/:101; types.ts ServerEvent :1120 | all exact | right |
| 25 ServerEvent types | 25 distinct `type:` members | right |
| 136 static `app.<method>('/…')` routes | I count 135 in `server/*.ts` | right within one |
| ci.yml: ubuntu-latest, npm ci, typecheck, test | yes (ci.yml:27-39) | right |
| "59 tools (44 comms, 15 SuperAgent; tools.ts:31,39)" | Those are the COMMS_TOOLS and SUPER_TOOLS arrays. The MCP server registers **71**: those 59, plus 8 eyes tools (`gh_prs`, `gh_pr`, `gh_runs`, `gh_run`, `gh_issues`, `run_check`, `review_sandbox`, `app_screenshot`) and 4 legacy goal aliases (`list_goals`, `add_goal`, `update_goal`, `complete_goal`) | **wrong: 71** |

## 2. "33 black-box now" is overstated

I spot-checked the 33 tests in `/tmp/ach252-work/pertest.json` marked `bb: "black-box"`:

- **No server at all (4):**
  - `stallLog.test.ts` "a synthetic stall…" builds its own Express app with busy routes around `StallWatchdog`;
  - `stallLog.test.ts` "a late tick off the CPU" is a unit test with an injected clock;
  - `transcriptResume.test.ts` "a resume asks from RESUME_OVERLAP…" is pure `resumeAnchor`/`mergeResumed`;
  - `userAuth.test.ts` "an API made without a key…" tests `createApp`'s default auth, which an external server cannot have.
- **Not unchanged:**
  - `userAuth.test.ts` "every /api route needs the key" lists the routes by walking Express internals (`app.router.stack`), so against Rust it needs an external route list as its oracle;
  - `superIssues.test.ts` "manages issues over HTTP" asserts on `t.events`, the in-process events;
  - `machines.test.ts` "through main's real relay and its secret" runs main's relay in process.
- **Method:** test names with escaped quotes were cut in `pertest.json` (`"a machine\\"`, `"through main\\"`), so it is unclear which `machines` tests were counted. They use in-process stand-ins (`remoteBrowserHelpers.ts`), not two external servers.

A realistic "black-box now" count is about 25-27, not 33. The seed-only and white-box groups grow by the same amount. This does not change the plan; it changes step 1's size.

## 3. Can the harness point tests at a second server?

What holds:
- `node server/index.ts` starts the TS server: `dev:server` already does it.
- `PORT` (config.ts:19), `PODCODE_HOME` (dataDir.ts) and engines found on `PATH` all exist.
- Black-box WS and HTTP tests like `websocket.test.ts` "a local socket gets a snapshot, then live events" would run over a URL.

What blocks it as written:

1. **`PORT=0` is not a small change.** `PORT` is a module constant used at import in many places:
   - the comms MCP URL `http://127.0.0.1:${PORT}/api/comms` (tools.ts:704);
   - the push-guard hook URL (manager.ts:444);
   - the restart origin (manager.ts:2625);
   - the browser self-block (manager.ts:5514);
   - the local-origin guard `APP_PORTS` (app.ts:44);
   - the ready line (index.ts:128).

   With `PORT=0`, every agent's MCP child would POST to port 0. Simpler, with no server change: the harness picks a free port (bind :0, read it, close it, pass `PORT=n`) and retries when the server exits on "Port … is busy" (index.ts:115).
2. **Real engines can leak in.** `findBinary` searches `PATH` and then `~/.local/bin`, `~/.bun/bin`, `~/.npm-global/bin`, `/opt/homebrew/bin` and `/usr/local/bin` (config.ts:46-67). Any engine without a stub on `PATH` resolves to the **real** CLI on a dev Mac: real turns, real cost, real side effects.
   - Only `fake-agy` exists today; the claude, codex and orcacode fakes are "to build".
   - Fix: always put all four executables first on `PATH` (stubs that just exit until built are fine), or have contract mode skip the extra dirs.
   - A temp `HOME` removes only the home-based dirs.
3. **Start-up probes need answers too.** On start the server runs:
   - `--version` for every engine and `orcacode --help` (index.ts:36, config.ts:70-97);
   - `refreshModels()` (index.ts:42): a Claude SDK model query through the `claude` stub (SDK control protocol), `codex debug models`, `agy models`, and `orcacode --provider X --list-models --json` (models.ts).

   Usage (`codex app-server`, `agy usage --json`) and dreams (dream.ts) spawn engines too. The c.3 fakes cover only turns. Without the probes, start-up waits on 15-30 s timeouts or leaves the model lists empty.
   - Also: usage reads the user's Claude login (keychain `security`, then `https://api.anthropic.com/api/oauth/usage`, usage.ts:250, 303). A contract run on a dev Mac needs a temp `HOME`, and usage reads off in contract mode.
4. **The Level-2 stub mixes the in-process `Runner` interface with the wire.**
   - `setModel`, `setAutonomy` and `setEffort` are not messages to an engine process: they become argv or config on the next spawn.
   - `send` becomes a different wire message per engine: the stdin prompt for codex, ACP `session/prompt` for agy, an SDK user message for claude.
   - So the stub must speak one real engine protocol to the server, with the control socket only between the stub and the test.
   - Suggest building Level 2 on the existing ACP fake (`fake-agy.mjs`), which already has permission requests (for `turn.ask`), cancel and hangs, and seeding agents on `antigravity`.
   - Caveat: engine-specific behaviour will not be exercised that way, for example Claude's long-lived CLI and mid-turn mail, which reaches Claude only through its PostToolUse hook (manager.ts:4196-4198, so the `midTurnMail` tests are engine-dependent).
5. **CI paths are out of date since ACH-253.** The Rust workspace is `rust/` (rust/Cargo.toml, crate `podcode-core`), built with `npm run build:core` into `rust/target/release/podcode-core`. c.5's `cargo build --release` at the root and `target/release/podcode-server` need updating; at minimum the manifest path and the `target/` path change.

Smaller notes:
- `PODCODE_DISABLE_UPDATES` is read only by electron/updater.ts:198, not by the server; it is not needed for the child.
- `PODCODE_CONTRACT_KEY`: accept it only when `PODCODE_CONTRACT=1` and never in a packaged build. Otherwise an env var can set the user key.
- `/__contract/idle` needs a pending-work count across the manager's async paths (mail delivery, queued prompts, writes). It is a real piece of work, not a one-liner.
- Clocks: `claimClock` and `idleProcessMs` are injectable, but quiet hours and other checks use `new Date()` directly (Pia notes this). A clock seam is needed in each place a test controls time.

## Corrections for Dee

1. Note that on 862e11e the suite is 245 files and 2147 tests (`coreSidecar.test.ts` +6, one skipped without a Rust build). Nothing else changes.
2. (d) item 2: the comms MCP registers 71 tools, not 59. Add the 8 eyes tools and the 4 legacy goal aliases.
3. a.2: "black-box now" is about 25-27, not 33. Drop the two stallLog unit tests, the pure transcriptResume test and the `createApp`-default test. Mark the userAuth route sweep and the superIssues test seed-only or white-box. Fix the per-test name parsing for names with escaped quotes.
4. c.1: replace "`PORT=0` + contract.json" with a harness-picked free port and a retry on busy, or list every `PORT` use that must take the bound port.
5. c.1 and c.3: all four engine executables must be on `PATH` from day one, or contract mode must skip `EXTRA_BIN_DIRS`, so real CLIs can never run. Set a temp `HOME` and turn off usage reads.
6. c.3: the stubs must also answer the start-up probes: `--version`, orcacode `--help`, the model discovery for each engine, and the usage and dream calls. Or contract mode skips them.
7. c.3: redefine Level 2 as one real engine protocol (suggest ACP on `fake-agy`) plus a test control socket, and drop the `setModel`/`setAutonomy`/`setEffort` "messages". Flag the engine-specific tests (midTurnMail, Claude session life) that need the Claude fake.
8. c.5: use `rust/Cargo.toml` and `npm run build:core` (`rust/target/release/podcode-core`) or the binary the slices add.
9. c.1: drop `PODCODE_DISABLE_UPDATES` from the server child's list. Gate `PODCODE_CONTRACT_KEY` behind `PODCODE_CONTRACT=1` and never allow it in packaged builds.
10. (b): say the stub counts are over files under tests/, helpers included. devtoolsTab is at :25.
