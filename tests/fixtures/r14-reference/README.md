# R14-E test coverage ledger (ACH-522), part 1

Source: `328d55dded37cc0756bc84780539b3798f2716ba`. Decisions: ACH-D205, ACH-D206, ALL-D23; review scope ALL-D21.

All 18 original TS golden generators passed before replacement. Their fixture files remain byte-for-byte unchanged. The Node tests now reject fixture drift and regeneration; the existing Rust tests below execute those exact recorded inputs and compare answers, state, files or protocol output. The hash checks alone are not behavior/parity evidence. Run the Rust suite as well.

No test file is deleted in this part. The retired code is the TS reference-generator body in each row; retrieve it with `git show <source>:<test>`. Golden/shared generators without backend dependencies (agentRules, superPatch, staticMime, etc.) stay active. ACH-515 already froze the other `*Oracle.test.ts` subprocesses; their callers remain active and are included in the full npm run.

| Retired TS generator body | Independent fixture retained | Rust replay source |
| --- | --- | --- |
| `tests/browserBridgeGolden.test.ts` | `rust/podcode-core/fixtures/browser/bridge.json` | `rust/podcode-core/src/core/browser_bridge_tests.rs` |
| `tests/channelsGolden.test.ts` | `tests/fixtures/mail/channels-golden.json` | `rust/podcode-core/src/state/channels_tests.rs` |
| `tests/coreCommsGolden.test.ts` | `tests/fixtures/mail/core-comms-golden.json` | `rust/podcode-core/src/core/comms_tools_tests.rs` |
| `tests/coreHomesGolden.test.ts` | `rust/podcode-core/fixtures/core-homes/saved.json` | `rust/podcode-core/src/core/runtime_tests.rs` |
| `tests/coreIssueToolsGolden.test.ts` | `tests/fixtures/issues/core-issue-tools-golden.json` | `rust/podcode-core/src/core/issue_tools_tests.rs` |
| `tests/coreMailGolden.test.ts` | `tests/fixtures/mail/core-mail-golden.json` | `rust/podcode-core/src/core/comms_tests.rs` |
| `tests/coreSuperCommandsGolden.test.ts` | `tests/fixtures/super/core-super-commands-golden.json` | `rust/podcode-core/src/core/super_commands_tests.rs` |
| `tests/coreUsageGolden.test.ts` | `tests/fixtures/usage/core-tracker-golden.json` | `rust/podcode-core/src/core/usage_tracker_tests.rs` |
| `tests/coreWakeToolsGolden.test.ts` | `tests/fixtures/wakeups/core-wake-tools-golden.json` | `rust/podcode-core/src/core/wakeups_tests.rs` |
| `tests/deriveCodeGolden.test.ts` | `rust/podcode-core/fixtures/core-lifecycle/derive-code.json` | `rust/podcode-core/src/core/lifecycle_tests.rs` |
| `tests/mailboxGolden.test.ts` | `tests/fixtures/mail/mailbox-golden.json` | `rust/podcode-core/src/state/mailbox_tests.rs` |
| `tests/refMentionsGolden.test.ts` | `rust/podcode-core/fixtures/ref-mentions/oracle.json` | `rust/podcode-core/src/ref_mentions_tests.rs` |
| `tests/storeGolden.test.ts` | `tests/fixtures/state/store-golden.json` | `rust/podcode-core/src/state/store_tests.rs` |
| `tests/wakeToolGolden.test.ts` | `tests/fixtures/wakeups/waketool-golden.json` | `rust/podcode-core/src/wakeups/tool_tests.rs` |
| `tests/wakeupsGolden.test.ts` | `tests/fixtures/wakeups/wakeups-golden.json` | `rust/podcode-core/src/wakeups/tests.rs` |
| `tests/workGolden.test.ts` | `tests/fixtures/work/work-golden.json` | `rust/podcode-core/src/work/tests.rs` |
| `tests/promptPrepOracle.test.ts` | `rust/podcode-core/fixtures/prompt-prep/oracle.json` | `rust/podcode-core/src/prompts/tests.rs` |
| `tests/refsWriterOracle.test.ts` | `rust/podcode-core/fixtures/refs-writer/oracle.json` | `rust/podcode-core/src/refs/writer_tests.rs` |

`manifest.json` records each former test title, byte count, SHA-256 and named Rust tests in the replay module. `coreHomesGolden` additionally keeps the newest-era unchanged assertion. `frozenReference.test.ts` corrupts a copied recording to prove drift rejection, refuses old write mode, and verifies from a tree without `server/`.

## Mixed assertions retained through Rust

- `leadLineSource`: role alone does not choose a project lead; the user choice updates the displayed line/tag and persists across a real native restart. Both original cases retained.
- `quietOffSwitch`: Off/On quiet-hour and wake-cap settings persist across native restarts; the existing toggle rendering, shared defaults and UI source assertions remain.
- `panelList`: all UI helpers retained; the reorder case now adds/updates/moves issues over native HTTP and checks the same section order and enabled moves.
- `issueBoardFollowup`: all UI/keyboard checks retained; add-in-status/default status/other issue untouched/invalid status refused now use native HTTP.
- `coreOnly`: existing native shell tests now import the extracted Electron settings reader. The on-disk lock name remains an independent expected literal.
- `frontDoor`: only its settings-reader import moves to Electron; explicit legacy TS bridge/rollback cases remain until J.
- `pushGuardTemplates`: wording now describes the maintained native files and frozen reference; no longer tells readers to regenerate a removed TS implementation.

`retainedWithoutServer.test.ts` runs the 18 retained golden files plus the six independent mixed/shell files in a copied tree with no `server/`, real native binaries and no test skips. It opens no visible window. The native callers use ACH-518's `ensureRustTestBinaries` before registering tests, so fresh merge worktrees prepare their own required executables. Integration includes main `298d565c` (ACH-518/519/520).

## Contract stand-in ordering regression

The full native contract run exposed a race in ACP cancellation: the stand-in wrote the prompt result before notifying its test hub, allowing the host to retire the process between those writes. `tests/contract/engine/stub.mjs` now notifies the hub first. `engineCancelOrdering.test.ts` deterministically retires the real stand-in at its cancellation-response write: the old order reports `exited` and fails; the new order reports `cancel` and passes. The existing end-to-end stop assertion is unchanged. This D follow-up is included with the SuperAgent's ownership confirmation.

## Remaining R14-E scope (ACH-523, after ACH-522)

`inventory.json` conservatively classifies every top-level test at the source commit, including direct imports, constructed/source reads and legacy-harness callers. It is an audit queue, not proof that a backend assertion has been ported or permission to delete it. Transitive and generated paths still need the per-assertion audit.

The remaining TS-only/mixed backend tests, source readers, `remoteBrowserHelpers`, `tests/fixtures` generators and `tests/bench` are assigned to ACH-523 after this part merges. Explicit rollback adapters stay until J. Packaging tests belong to I; `contractCoreReport` belongs to D; `coreProtocol` is included through Rex's ACH-519 merge, with no local edits in this slice. No blanket deletion or skipping is introduced.
