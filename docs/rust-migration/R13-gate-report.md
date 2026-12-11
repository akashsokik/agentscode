<!-- ACH-446: scripts/contract-core-report.mjs --core rust --no-ts-server, macOS, 2026-12-10 23:1x (machine-local quiet hours: tests that need an agy turn also fail for ACH-441). -->
Contract suite with core=rust and no TypeScript server (41 files)

fail: 24, pass: 17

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
| tests/contract/http.test.ts | pass | 5 | 0 | 0 |  |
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

Still needs the TypeScript server (42):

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
- POST /API/INTERNAL/WORK/x: tests/contract/userAuth.test.ts (owner: R13 follow-up: internal refs and machines (the core's own calls into TypeScript))
- POST /API/PUSH-GUARD/CHECK: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/PUSH-GUARD/REDEEM: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/UPDATE/LOCAL: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- POST /API/auth/socket-ticket: tests/contract/userAuth.test.ts (owner: R13 follow-up: the app's socket in the core (socket tickets and WS /ws))
- POST /API/front/check: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/internal/work/x: tests/contract/userAuth.test.ts (owner: R13 follow-up: internal refs and machines (the core's own calls into TypeScript))
- POST /API/push-guard/check: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/push-guard/redeem: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /API/update/local: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- POST /Api/auth/socket-ticket: tests/contract/userAuth.test.ts (owner: R13 follow-up: the app's socket in the core (socket tickets and WS /ws))
- POST /Api/front/check: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /Api/internal/work/x: tests/contract/userAuth.test.ts (owner: R13 follow-up: internal refs and machines (the core's own calls into TypeScript))
- POST /Api/push-guard/check: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /Api/push-guard/redeem: tests/contract/userAuth.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /Api/update/local: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- POST /api/auth/socket-ticket: tests/contract/approvals.test.ts, tests/contract/dreamRuns.test.ts, tests/contract/dreams.test.ts, tests/contract/events.test.ts, tests/contract/goldenApi.test.ts, tests/contract/harness.test.ts, tests/contract/memory.test.ts, tests/contract/settings.test.ts, tests/contract/statics.test.ts, tests/contract/superIssues.test.ts, tests/contract/turnLoop.test.ts, tests/contract/userAuth.test.ts, tests/contract/wakeups.test.ts, tests/contract/websocket.test.ts (owner: R13 follow-up: the app's socket in the core (socket tickets and WS /ws))
- POST /api/front/check: tests/contract/comms.test.ts, tests/contract/files.test.ts, tests/contract/goldenApi.test.ts, tests/contract/prs.test.ts, tests/contract/storage.test.ts, tests/contract/userAuth.test.ts, tests/contract/wakeups.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /api/internal/machines/:operation: tests/contract/approvals.test.ts, tests/contract/browserReads.test.ts, tests/contract/claimUpkeep.test.ts, tests/contract/comms.test.ts, tests/contract/dreamRuns.test.ts, tests/contract/dreams.test.ts, tests/contract/events.test.ts, tests/contract/files.test.ts, tests/contract/github.test.ts, tests/contract/goldenApi.test.ts, tests/contract/harness.test.ts, tests/contract/homes.test.ts, tests/contract/homesCore.test.ts, tests/contract/http.test.ts, tests/contract/issueLinks.test.ts, tests/contract/machines.test.ts, tests/contract/memory.test.ts, tests/contract/mergeLock.test.ts, tests/contract/notes.test.ts, tests/contract/prs.test.ts, tests/contract/pushGuard.test.ts, tests/contract/refs.test.ts, tests/contract/remote.test.ts, tests/contract/restartWorker.test.ts, tests/contract/routines.test.ts, tests/contract/settings.test.ts, tests/contract/statics.test.ts, tests/contract/storage.test.ts, tests/contract/superIssues.test.ts, tests/contract/terminals.test.ts, tests/contract/transcriptResume.test.ts, tests/contract/turnLoop.test.ts, tests/contract/usage.test.ts, tests/contract/userAuth.test.ts, tests/contract/userProfile.test.ts, tests/contract/wakeups.test.ts, tests/contract/walkthroughs.test.ts, tests/contract/websocket.test.ts, tests/contract/work.test.ts, tests/contract/workMerges.test.ts (owner: R13 follow-up: internal refs and machines (the core's own calls into TypeScript))
- POST /api/internal/work/:operation: tests/contract/userAuth.test.ts, tests/contract/work.test.ts, tests/contract/workMerges.test.ts (owner: R13 follow-up: internal refs and machines (the core's own calls into TypeScript))
- POST /api/push-guard/check: tests/contract/pushGuard.test.ts (owner: R13 follow-up: the front door's and push guard's checks in the core)
- POST /api/update/local: tests/contract/userAuth.test.ts (owner: R13 follow-up: the local update routes in the core)
- WS /ws: tests/contract/terminals.test.ts, tests/contract/userAuth.test.ts, tests/contract/websocket.test.ts (owner: R13 follow-up: the app's socket in the core (socket tickets and WS /ws))
- WS /ws/terminal/t1: tests/contract/userAuth.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_000000000000: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_1c86de4c46a0: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_7801f093df44: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_7bfeca88ca97: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_db6886990714: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_e557497e0796: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
- WS /ws/terminal/term_f2f37e44fc7d: tests/contract/terminals.test.ts (owner: R13 follow-up: terminal sockets in the core)
