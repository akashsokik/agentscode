ACH-485: regenerated no-TypeScript gate report, 2026-12-11.

This replaces ACH-487's earlier capture; its mergeLock evidence (two failures in seven no-TS
runs, versus three passes with TS behind) remains tracked by ACH-488.

Captured at 05:01:23 UTC from `d2e4f343` (main `7b7a7118` plus ACH-485's harness change),
after `cargo build --release --workspace --bins`, with an empty `GIT_CONFIG_GLOBAL`.
The table is one complete 47-file run: 43 files passed, four failed; 200 checks passed,
seven failed and six were skipped. The TypeScript dependency labels below are refreshed from
`tests/contract/typescript-owners.json`; they do not change the captured results.

Gate items and owners:

| Issue | Evidence in this capture | Remaining work |
| --- | --- | --- |
| ACH-476 | browserBridge failed 4 checks; browserStreams failed 1. The bridge-token route reached TS. | Hand the desktop bridge token directly to the core. |
| ACH-483 | machines failed 1 check; GET /api/machines reached TS. | Serve that GET in the core. |
| ACH-484 | remote passed, but four POST /__remote/revoked/* requests still reached TS. | Serve revocation in the core; a passing file alone does not prove independence. |
| ACH-485 | homesCore passed 32 checks and explicitly skipped four rollback stages. Browser reads and socket tickets reached no TS routes. | Harness gap fixed here: rollback requires the absent core=ts server; boot and round checks still run. |
| ACH-488 | work and mergeLock passed in this single capture. | Keep the known no-TS Work harness and mergeLock investigation open; one pass does not resolve intermittent failures. |
| ACH-489 | dreams failed once here; an isolated rerun passed 1/1. | Lux owns the one-off failure and preserving failure text in the reporter. Keep this capture's failure; its cause is not established. |

The separate homesCore run with TS behind passed **44/44 with no skips**. Typecheck and npm
passed with no git identity (**2487/2487**). No visible window or real engine/update was used.

Ownership corrections: socket tickets are core-owned (ACH-452, ACH-455), and browser tab reads
use the core's bridge state (ACH-445). They are absent from the TypeScript dependency manifest.
The internal Work route listed as unported below is the contract's deliberate refusal probe for
an obsolete TS bridge (ACH-457), not a failed Work operation.

Reproduce the capture after building all release binaries and pointing `GIT_CONFIG_GLOBAL` at
an empty file:

```sh
PODCODE_RUST_BIN=rust/target/release/podcode-core node scripts/contract-core-report.mjs \
  --core rust --no-ts-server --json /tmp/r13-gate.json
```

Contract suite with core=rust and no TypeScript server (47 files)

pass: 43, fail: 4

| File | Status | Pass | Fail | Skip | Unported routes met |
| --- | --- | --- | --- | --- | --- |
| tests/contract/approvals.test.ts | pass | 8 | 0 | 0 |  |
| tests/contract/browserBridge.test.ts | fail | 0 | 4 | 0 |  |
| tests/contract/browserReads.test.ts | pass | 2 | 0 | 0 |  |
| tests/contract/browserStreams.test.ts | fail | 0 | 1 | 0 |  |
| tests/contract/claimUpkeep.test.ts | pass | 9 | 0 | 0 |  |
| tests/contract/comms.test.ts | pass | 7 | 0 | 0 |  |
| tests/contract/dreamRuns.test.ts | pass | 3 | 0 | 0 |  |
| tests/contract/dreams.test.ts | fail | 0 | 1 | 0 |  |
| tests/contract/events.test.ts | pass | 5 | 0 | 0 |  |
| tests/contract/files.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/github.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/goldenApi.test.ts | pass | 8 | 0 | 0 |  |
| tests/contract/harness.test.ts | pass | 6 | 0 | 0 |  |
| tests/contract/homes.test.ts | pass | 4 | 0 | 0 |  |
| tests/contract/homesCore.test.ts | pass | 32 | 0 | 4 |  |
| tests/contract/http.test.ts | pass | 5 | 0 | 0 |  |
| tests/contract/issueLinks.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/localUpdate.test.ts | pass | 2 | 0 | 0 |  |
| tests/contract/machines.test.ts | fail | 0 | 1 | 1 |  |
| tests/contract/memory.test.ts | pass | 1 | 0 | 0 |  |
| tests/contract/mergeLock.test.ts | pass | 1 | 0 | 0 |  |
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

- GET /api/internal/browser/bridge-token: tests/contract/browserBridge.test.ts (owner: ACH-476: hand main browser bridge token directly to the core in core-only mode)
- GET /api/machines: tests/contract/machines.test.ts (owner: ACH-483: serve the paired machines list in the core)
- POST /__remote/revoked/dev_0924292c18efb016: tests/contract/remote.test.ts (owner: ACH-484: handle paired-device revocation in the core)
- POST /__remote/revoked/dev_462a813e1830816f: tests/contract/remote.test.ts (owner: ACH-484: handle paired-device revocation in the core)
- POST /__remote/revoked/dev_8e7fa20dd19672c2: tests/contract/remote.test.ts (owner: ACH-484: handle paired-device revocation in the core)
- POST /__remote/revoked/dev_e9f5c67ebf61ea93: tests/contract/remote.test.ts (owner: ACH-484: handle paired-device revocation in the core)
