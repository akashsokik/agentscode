<!-- ACH-454 follow-up (R13 gate, on ACH-446): scripts/contract-core-report.mjs buildReport with --core rust --no-ts-server, file by file, macOS, main 930e45d1, 2026-12-11 04:4x UTC (machine-local quiet hours; the ACH-463 turn tests pass now). Of the 5 fails: homesCore's 4 are its rollback to core=ts, which needs the TypeScript server by design; browserBridge and browserStreams read browser-bridge.token, which only TypeScript writes (ACH-447); machines answers GET /api/machines from TypeScript (no owner yet); mergeLock fails 2 of 7 runs here and passes 3 of 3 with TypeScript behind (flaky, to look into). -->
Contract suite with core=rust and no TypeScript server (47 files)

pass: 42, fail: 5

| File | Status | Pass | Fail | Skip | Unported routes met |
| --- | --- | --- | --- | --- | --- |
| tests/contract/approvals.test.ts | pass | 8 | 0 | 0 |  |
| tests/contract/browserBridge.test.ts | fail | 0 | 4 | 0 |  |
| tests/contract/browserReads.test.ts | pass | 2 | 0 | 0 |  |
| tests/contract/browserStreams.test.ts | fail | 0 | 1 | 0 |  |
| tests/contract/claimUpkeep.test.ts | pass | 9 | 0 | 0 |  |
| tests/contract/comms.test.ts | pass | 7 | 0 | 0 |  |
| tests/contract/dreamRuns.test.ts | pass | 3 | 0 | 0 |  |
| tests/contract/dreams.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/events.test.ts | pass | 5 | 0 | 0 |  |
| tests/contract/files.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/github.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/goldenApi.test.ts | pass | 8 | 0 | 0 |  |
| tests/contract/harness.test.ts | pass | 6 | 0 | 0 |  |
| tests/contract/homes.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/homesCore.test.ts | fail | 28 | 4 | 0 |  |
| tests/contract/http.test.ts | pass | 5 | 0 | 0 |  |
| tests/contract/issueLinks.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/localUpdate.test.ts | pass | 2 | 0 | 0 |  |
| tests/contract/machines.test.ts | fail | 0 | 1 | 1 |  |
| tests/contract/memory.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/mergeLock.test.ts | fail | 0 | 1 | 0 |  |
| tests/contract/notes.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/prs.test.ts | pass | 7 | 0 | 0 |  |
| tests/contract/pushGuard.test.ts | pass | 7 | 0 | 0 |  |
| tests/contract/refs.test.ts | pass | 2 | 0 | 0 |  |
| tests/contract/remote.test.ts | pass | 6 | 0 | 1 |  |
| tests/contract/restartArming.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/restartWorker.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/reviewSandboxTool.test.ts | pass | 2 | 0 | 0 |  |
| tests/contract/routines.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/settings.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/statics.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/storage.test.ts | pass | 7 | 0 | 0 |  |
| tests/contract/stubEngine.test.ts | pass | 9 | 0 | 0 |  |
| tests/contract/superIssues.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/terminals.test.ts | pass | 8 | 0 | 0 |  |
| tests/contract/transcriptResume.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/turnLoop.test.ts | pass | 8 | 0 | 0 |  |
| tests/contract/usage.test.ts | pass | 3 | 0 | 0 |  |
| tests/contract/userAuth.test.ts | pass | 5 | 0 | 0 |  |
| tests/contract/userProfile.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/wakeups.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/walkthroughs.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/websocket.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/work.test.ts | pass | 4 | 0 | 0 | POST /api/internal/work/:operation |
| tests/contract/workChanges.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/workMerges.test.ts | pass | 5 | 0 | 0 |  |

Unported core routes met (1):

- POST /api/internal/work/:operation: tests/contract/work.test.ts (owner: none under core=rust: TypeScript's Work bridge serves the front door's Work family under core=ts only; under core=rust the core builds Work itself and nothing calls it (ACH-457))

Still needs the TypeScript server (6):

- GET /api/internal/browser/bridge-token: tests/contract/browserBridge.test.ts (owner: ACH-447 (R13c): hand main browser bridge token directly to the core (ACH-462))
- GET /api/machines: tests/contract/machines.test.ts (owner: none yet)
- POST /__remote/revoked/dev_33670b151a8c4469: tests/contract/remote.test.ts (owner: none yet)
- POST /__remote/revoked/dev_3a680a6bfa1ffeea: tests/contract/remote.test.ts (owner: none yet)
- POST /__remote/revoked/dev_a73bdd0bdad3f497: tests/contract/remote.test.ts (owner: none yet)
- POST /__remote/revoked/dev_fa7070f742c4f95e: tests/contract/remote.test.ts (owner: none yet)
