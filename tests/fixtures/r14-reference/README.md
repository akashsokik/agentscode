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

The remaining TS-only/mixed backend tests, source readers, `remoteBrowserHelpers` (removed in ACH-577, once nothing imported it), `tests/fixtures` generators and `tests/bench` are assigned to ACH-523 after this part merges. Explicit rollback adapters stay until J. Packaging tests belong to I; `contractCoreReport` belongs to D; `coreProtocol` is included through Rex's ACH-519 merge, with no local edits in this slice. No blanket deletion or skipping is introduced.

## R14-E2 (ACH-523): mixed tests and the remaining recordings

Source: `7de228d0f37e3799864f60bbd9f2ea9f555b4276`. `e2-ledger.json` identifies each original assertion by file, test title and source line, with its destination. Expression excerpts are shortened for review; the full assertion is in the pinned Git source. Loops retain their original case lists. This is not a blanket deletion of the backend test suite.

| Tests | Retained coverage and changed boundary |
| --- | --- |
| `antigravityPicker` | Same model/default/effort expectations through native `/api/models/refresh`, using a disposable CLI stand-in; all picker/icon assertions retained. |
| `boardOverview`, `issueClaimMarks` | All UI cases retained. The working-time constant is compared with Rust's value. TS function/re-export identity checks become native source wiring checks; the exact open/closed/related/other-target blocker cases also run through native `SuperStore::ready_issues` in `r14_ui_parity.rs`. |
| `captureKit`, `changesCheckout` | Demo asset sandbox and checkout boundaries tested through native HTTP, including encoded traversal and the same Git fixture/status counts. Capture processes remain headless. |
| `composer`, `openui`, `quickComposer` | Existing skill/transcript, guide/parser and composer/answer assertions now cross native HTTP and controlled engine protocols. `openui` reads `.guide` from the raw tool envelope; the former direct function returned its string. These tests exposed ACH-528/529/530; none of their behavioral expectations is waived. |
| `issuesFocus`, `superTabs` | Native issue removal/undo/same-text refusal and tool-created channel undo; UI focus/count assertions retained. |
| `mentionIssues`, `mentions` | Native user messages and channel posts retain issue/agent/project/file metadata, hint alignment and non-delivery assertions. The complete engine prompt includes the host's context envelope; typed text is checked within it and exactly in the transcript. The SuperAgent is paused for issue-message tests to isolate the intended delivery. |
| `projectLeadPicker`, `remoteMemoryUi`, `settingsPage` | UI expectations unchanged; backend route/error-source assertions point to Rust. |
| `rendererErrors` | Electron log and message validation unchanged. Original injected health literals run in `r14_ui_parity::renderer_health`; no-desktop health runs over native HTTP. Wiring checks link the desktop event receiver and native health route to that function. |
| `soakHarness`, `staleBuild` | Native seed loading and WebSocket build events replace the TS manager. The provenance test creates its own Git fixture, so it also works in a copied source tree. |
| `whereabouts` | Three backend cases moved with their literal inputs/expected values to `r14_ui_parity.rs`; the UI label case stays in Node. |
| `isolateEnv`, `lanRelay` | Isolation uses the extracted desktop data-folder resolver and checks port variables at the child boundary. LAN message types come from shared desktop contracts; the legacy `parentPortLan` adapter remains explicitly until J. |

Four more recordings are frozen, with hashes, byte counts, per-entry source and named Rust replay tests in `manifest.json`:

- `mailTexts`: `tests/fixtures/mail/text-golden.json` → `state/texts_tests.rs::matches_the_typescript_golden_table`.
- `browserStreamsTrace`: `fixtures/browser/streams.json` → `browser_streams_tests.rs::the_streams_replay_the_typescript_trace_byte_for_byte`.
- `issueFeedTrace`: `tests/fixtures/issues/issue-feed.json` → `core/issue_feed_tests.rs::every_feed_run_typescript_recorded_does_the_same_here`.
- `local-update/oracle.ts`: `tests/fixtures/local-update/golden.json` → `core/local_update.rs::typescript_update_rows_and_journal_are_byte_identical` and `the_update_arms_through_the_desk_which_follows_it_to_one_report`. The new `localUpdateReference` Node test checks bytes, while Rust checks all seven journal phases and 84 row combinations. The former write-only generator now refuses execution with its archival Git path.

All fixture bytes are unchanged. The original three active generators passed before freezing. The storage TS/Rust comparison benchmark is archived at the same source commit, with its original report at `docs/rust-migration/ACH-305-storage.md`; its entry point now explains how to run the native example. Historical comparison numbers are not new measurements.

The expanded absent-server gate copies only retained source/fixtures and native executables, then runs all 22 reference checks plus 26 mixed/shell suites with no `server/`. A failure is not skipped. It reports the failing nested test names. `helpers.ts` remains lazy: these retained cases use only its filesystem/Git helpers, never its TS harness.

### Explicit rollback and separate ownership

`e2-residual.json` records the remaining TS consumers and why they are outside these conversions. The TS contract adapter's clock/assets/usage isolation, core read/write/ownership bridges, migration family handback and legacy MCP/desktop bridges still test a live, explicitly selected rollback path until J. They are not claimed as proof of native parity and are not included in the absent-server run. `remoteBrowserHelpers.ts` stayed for these legacy bridge tests; once none of them imported it, ACH-577 removed it.

The historical `inventory.json` remains the original conservative queue. ACH-527 owns the agreed 113 backend/engine files and its `e3-ledger.json`; ACH-531 owns the nine backend-heavy mixed suites and its E4 ledger; ACH-532 owns the nine remaining mixed suites and its E5 ledger. Those files are unchanged here. Packaging remains slice I; `contractCoreReport` remains D; `coreProtocol` remains Rex's signal-startup work. Each later deletion still needs its own assertion mapping.
