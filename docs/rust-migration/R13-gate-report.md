ACH-485 ownership refresh (2026-12-11, based on main `7b7a7118`):

| Route | Current owner under core=rust |
| --- | --- |
| POST /api/auth/socket-ticket (including case variants) | Core socket tickets (ACH-452, ACH-455); already removed from typescript-owners.json |
| GET /api/browser/tabs | Browser family reading the core's bridge state (ACH-445); removed the stale TypeScript owner |
| GET /api/internal/browser/tabs | Obsolete TypeScript hop; native browser tab reads no longer call it (ACH-445) |
| GET /api/internal/browser/bridge-token | Still a TypeScript dependency; desktop token handoff is ACH-476 |

`homesCore` still checks each fixture's boot and round under `PODCODE_CONTRACT_TS_SERVER=none`.
Only rollback to `core=ts` is skipped, with an explicit reason: that stage requires the absent
TypeScript server. With TS behind, all rollback checks remain active.

Focused ACH-485 run at 2026-12-11 04:57 UTC, after `cargo build --release --workspace --bins`,
with an empty `GIT_CONFIG_GLOBAL` (these three files only, not a new full-suite run):

| Contract | TS behind | No TS: pass / fail / skip | TypeScript calls in no-TS run |
| --- | --- | --- | --- |
| homesCore | 44 / 44, no skips | 32 / 0 / 4 | 0 |
| browserReads | Not rerun | 2 / 0 / 0 | 0 |
| websocket | Not rerun | 4 / 0 / 0 | 0 |

Reproduce the no-TS report with `PODCODE_RUST_BIN=rust/target/release/podcode-core node
scripts/contract-core-report.mjs --core rust --no-ts-server --strict
tests/contract/homesCore.test.ts tests/contract/browserReads.test.ts tests/contract/websocket.test.ts`.

The full-suite tables below are the historical ACH-453 capture, including the owners at that
time. Their route hits and failures are not a current gate result; the ownership corrections above
supersede their browser-tabs and socket-ticket rows.

<!-- ACH-462 follow-up: the captured table below predates the browserBridge gate. -->
Browser bridge dependency (ACH-462): `tests/contract/browserBridge.test.ts` still needs the
TypeScript server to supply `GET /api/internal/browser/bridge-token`. Under
`PODCODE_CONTRACT_TS_SERVER=none`, main's `/browser-bridge` handshake is refused until R13c
(ACH-447) hands the token directly to the core. The bridge's Rust implementation is not proof
of a TypeScript-free startup. Token reads are limited to one in flight and one attempt per 3 s;
a known valid token bypasses that limit. ACH-451 removes the separate TypeScript stream relay.

<!-- ACH-453 (on ACH-446): scripts/contract-core-report.mjs --core rust --no-ts-server, macOS, 2026-12-10 23:3x (machine-local quiet hours: tests that need an agy turn also fail for ACH-441; http.test.ts failed once under the full run and passes alone, 5 of 5, on this binary and ACH-446s). POST /api/internal/machines/:operation is no longer met: the core answers it (ACH-453). -->
Contract suite with core=rust and no TypeScript server (41 files)

fail: 25, pass: 16

| File | Status | Pass | Fail | Skip | Unported routes met |
| --- | --- | --- | --- | --- | --- |
| tests/contract/approvals.test.ts | fail | 0 | 8 | 0 |  |
| tests/contract/browserReads.test.ts | fail | 1 | 1 | 0 | GET /api/browser/tabs |
| tests/contract/claimUpkeep.test.ts | fail | 0 | 3 | 0 |  |
| tests/contract/comms.test.ts | pass | 7 | 0 | 0 |  |
| tests/contract/dreamRuns.test.ts | fail | 1 | 2 | 0 |  |
| tests/contract/dreams.test.ts | fail | 0 | 1 | 0 |  |
| tests/contract/events.test.ts | fail | 0 | 5 | 0 |  |
| tests/contract/files.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/github.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/goldenApi.test.ts | fail | 7 | 1 | 0 |  |
| tests/contract/harness.test.ts | fail | 5 | 1 | 0 |  |
| tests/contract/homes.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/homesCore.test.ts | fail | 28 | 4 | 0 |  |
| tests/contract/http.test.ts | fail | 4 | 1 | 0 |  |
| tests/contract/issueLinks.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/machines.test.ts | fail | 0 | 1 | 1 |  |
| tests/contract/memory.test.ts | fail | 0 | 1 | 0 |  |
| tests/contract/mergeLock.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/notes.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/prs.test.ts | pass | 7 | 0 | 0 |  |
| tests/contract/pushGuard.test.ts | fail | 5 | 2 | 0 |  |
| tests/contract/refs.test.ts | pass | 2 | 0 | 0 |  |
| tests/contract/remote.test.ts | fail | 0 | 5 | 1 |  |
| tests/contract/restartWorker.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/routines.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/settings.test.ts | fail | 0 | 4 | 0 |  |
| tests/contract/statics.test.ts | fail | 0 | 3 | 0 |  |
| tests/contract/storage.test.ts | fail | 6 | 1 | 0 |  |
| tests/contract/stubEngine.test.ts | pass | 9 | 0 | 0 |  |
| tests/contract/superIssues.test.ts | fail | 0 | 1 | 0 |  |
| tests/contract/terminals.test.ts | fail | 0 | 7 | 0 |  |
| tests/contract/transcriptResume.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/turnLoop.test.ts | fail | 2 | 6 | 0 |  |
| tests/contract/usage.test.ts | pass | 3 | 0 | 0 |  |
| tests/contract/userAuth.test.ts | fail | 0 | 4 | 0 |  |
| tests/contract/userProfile.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/wakeups.test.ts | fail | 1 | 3 | 0 |  |
| tests/contract/walkthroughs.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/websocket.test.ts | fail | 1 | 1 | 0 |  |
| tests/contract/work.test.ts | fail | 0 | 4 | 0 | GET /api/work (3) |
| tests/contract/workMerges.test.ts | fail | 0 | 5 | 0 | GET /api/work (5) |

Unported core routes met (2):

- GET /api/browser/tabs: tests/contract/browserReads.test.ts (owner: family browser under core=rust (ACH-378): main's tabs from TypeScript's run-key bridge until R13)
- GET /api/work: tests/contract/work.test.ts, tests/contract/workMerges.test.ts (owner: family work (ACH-403))

Still needs the TypeScript server (41 captured routes, plus the ACH-462 startup dependency):

- GET /api/internal/browser/bridge-token: tests/contract/browserBridge.test.ts (owner: ACH-447/R13c token handoff; added by ACH-462 source inspection, not part of the captured run)

- GET /API/UPDATE/LOCAL: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- GET /API/update/local: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- GET /Api/update/local: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- GET /__remote/identity: tests/contract/remote.test.ts (owner: R13 follow-up: pages and statics in the core (login, statics, remote identity))
- GET /api/internal/browser/tabs: tests/contract/browserReads.test.ts, tests/contract/userAuth.test.ts (owner: R13 follow-up: browser tabs without TypeScript (ACH-445's bridge))
- GET /api/update/local: tests/contract/pushGuard.test.ts, tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- GET /demos/escape.html: tests/contract/statics.test.ts (owner: R13 follow-up: pages and statics in the core (login, statics, remote identity))
- GET /folder/: tests/contract/statics.test.ts (owner: R13 follow-up: pages and statics in the core (login, statics, remote identity))
- GET /login: tests/contract/userAuth.test.ts (owner: R13 follow-up: pages and statics in the core (login, statics, remote identity))
- POST /API/AUTH/SOCKET-TICKET: tests/contract/userAuth.test.ts (owner: R13 follow-up: the app's socket in the core (socket tickets and WS /ws))
- POST /API/FRONT/CHECK: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/INTERNAL/WORK/x: tests/contract/userAuth.test.ts (owner: ACH-457: the Work writer in the core (owners, merges, fast-forwards, settleMergeCloses))
- POST /API/PUSH-GUARD/CHECK: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/PUSH-GUARD/REDEEM: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/UPDATE/LOCAL: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- POST /API/auth/socket-ticket: tests/contract/userAuth.test.ts (owner: R13 follow-up: the app's socket in the core (socket tickets and WS /ws))
- POST /API/front/check: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/internal/work/x: tests/contract/userAuth.test.ts (owner: ACH-457: the Work writer in the core (owners, merges, fast-forwards, settleMergeCloses))
- POST /API/push-guard/check: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/push-guard/redeem: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/update/local: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- POST /Api/auth/socket-ticket: tests/contract/userAuth.test.ts (owner: R13 follow-up: the app's socket in the core (socket tickets and WS /ws))
- POST /Api/front/check: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /Api/internal/work/x: tests/contract/userAuth.test.ts (owner: ACH-457: the Work writer in the core (owners, merges, fast-forwards, settleMergeCloses))
- POST /Api/push-guard/check: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /Api/push-guard/redeem: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /Api/update/local: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- POST /api/auth/socket-ticket: tests/contract/approvals.test.ts, tests/contract/dreamRuns.test.ts, tests/contract/dreams.test.ts, tests/contract/events.test.ts, tests/contract/goldenApi.test.ts, tests/contract/harness.test.ts, tests/contract/machines.test.ts, tests/contract/memory.test.ts, tests/contract/settings.test.ts, tests/contract/statics.test.ts, tests/contract/superIssues.test.ts, tests/contract/turnLoop.test.ts, tests/contract/userAuth.test.ts, tests/contract/wakeups.test.ts, tests/contract/websocket.test.ts (owner: R13 follow-up: the app's socket in the core (socket tickets and WS /ws))
- POST /api/front/check: tests/contract/comms.test.ts, tests/contract/files.test.ts, tests/contract/goldenApi.test.ts, tests/contract/prs.test.ts, tests/contract/storage.test.ts, tests/contract/userAuth.test.ts, tests/contract/wakeups.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /api/internal/work/:operation: tests/contract/userAuth.test.ts, tests/contract/work.test.ts, tests/contract/workMerges.test.ts (owner: ACH-457: the Work writer in the core (owners, merges, fast-forwards, settleMergeCloses))
- POST /api/push-guard/check: tests/contract/pushGuard.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /api/update/local: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- WS /ws: tests/contract/terminals.test.ts, tests/contract/userAuth.test.ts, tests/contract/websocket.test.ts (owner: R13 follow-up: the app's socket in the core (socket tickets and WS /ws))
- WS /ws/terminal/t1: tests/contract/userAuth.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_000000000000: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_358a8f36537b: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_5c6ecf3e63d3: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_9c16616211ea: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_b02aa99fb7d8: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_edeabc3696ef: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_ef86cec0e04d: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
