# R14: consumers that still need `server/` (ACH-508)

Inventory for ACH-279, at **`bb259f1a8e52170077bd68e7b73850e3c9cf71ca`**, after `git pull --ff-only` on 2026-12-11. Decisions: **ACH-D205** keeps Electron and the web UI; **ACH-D206** retires the TypeScript backend only with behaviour parity. This is a source inventory and proposed split, not permission to delete modules or a new parity verdict. No application code changed and no servers were started.

The important boundary is **a Rust-only running app versus a repository that builds and tests without `server/`**. Electron still has **15 direct import declarations into 11 server modules**, and loads two more server modules transitively. Removing `server/` today also breaks MCP generation, the common test preload, Rust tests and local-update source discovery. Moving those 11 files wholesale would retain unnecessary server implementations.

## Scope and method

Scanned tracked TS/TSX/JS/MJS/CJS/MTS/CTS sources throughout the repository, including static imports, type imports, dynamic imports, the Rust oracles' template/`at()` imports, and generated subprocess imports. Separately searched path components, source reads, launch commands, configuration and Rust `include_str!`/`read_to_string` uses. Comments, example filenames in transcripts, generated build outputs, and dependencies under `node_modules/` are not import edges.

- `web/` and `shared/`: **no imports into `server/`** at this revision. References there are explanatory comments. Keep browser-facing shared modules free of Node-only dependencies.
- `release/`: ignored build output, with **no tracked source files**. The maintained release code is **`scripts/release/`**; its server paths are constructed with `path.join`, so searching only for `server/` misses them.
- The import ledger below includes ordinary TS-server tests as well, explicitly labelled, so a mixed UI/desktop test is not silently discarded. Retained test infrastructure, contracts and mixed tests are the retirement blockers; a TS unit test is not evidence that its Rust replacement is covered.
- File/line references throughout are pinned to `bb259f1a`; active ACH-449 packaging and ACH-506 default-switch changes must be reconciled at implementation time. Rex owns ACH-449's packaging files. The inventory does not overwrite that work.

**Concurrent-work update, source checked:** ACH-506 subsequently merged into main as `9c137fac`. Rex submitted ACH-449 at `f16fe1aea0343756a9db3f446b134c9506c19076`: `scripts/build-electron.mjs` bundles the reachable helpers into `out/electron`, removes old generated server/shared output, and the release smoke launches only Rust. Its source helper imports are unchanged, so the import map still applies. The release/packaging rows below describe the pinned baseline; ACH-449 already addresses those rows' packaged-output/smoke work. Do not implement it a second time. Rex's verification report is in that commit's `docs/rust-migration/ACH-449-package.md`; those runtime checks were not rerun here.

Useful repeat scans from the repository root:

```sh
git ls-files 'electron/*' 'scripts/*' 'release/*' 'web/*' 'shared/*' 'tests/*' 'rust/*'
git grep -n 'server/' -- electron scripts web shared tests rust .github package.json
git grep -n "'server'" -- electron scripts tests
git grep -n '"server"' -- rust tsconfig.desktop.json tsconfig.server.json
git grep -n -E 'include_str!|read_to_string|import\(|readFileSync|spawn\(' -- rust scripts tests electron
```

Follow local imports as well: a test can load `server/manager.ts` through `tests/helpers.ts` without naming `server/` itself. Appendix A records direct imports, not that entire transitive graph. Sections below record the shared choke points and non-import dependencies.

## 1. Electron: retain the shell, extract the small pieces

Destinations are proposed new files, not existing ones. Preserve bytes, timeouts, message names and validation behaviour when extracting them. A Rust counterpart is the other end of a protocol, not a replacement for the Electron half.

| Server module | Every direct Electron caller and imported API | Disposition |
| --- | --- | --- |
| `server/envHygiene.ts` | `electron/main.ts:14`: `withoutScriptOverrides` | Move the environment-only helpers to `shared/envHygiene.ts`; no runtime Node imports. Also needed by the test preload. |
| `server/userAuth.ts` | `electron/main.ts:15`: `USER_HEADER`, `USER_TOKEN_MESSAGE` | Extract these constants into `shared/desktopMessages.ts`. Retire `UserKey` and HTTP/session handling after parity; Rust owns auth in `rust/podcode-core/src/auth.rs` and `src/core/socket_auth.rs`. |
| `server/desktopChannel.ts` | `electron/main.ts:16`: `DESKTOP_STDIN_ENV` | Delete this import with the TS child/stdin relay path. Keep `electron/core-protocol.ts`, which is the live Rust desktop channel. Do not move the TS HTTP relay implementation into Electron. |
| `server/machineSecrets.ts` | `electron/main.ts:18`: `SECRET_MESSAGE`, `SecretRequest`, `SecretReply` | Extract the constant and message types into `shared/desktopMessages.ts`. Retain Electron `safeStorage` handling; retire the TS `parentPortSealer`. Rust's counterpart is `src/desktop.rs` / `src/desktop_channel.rs`. |
| `server/lanProtocol.ts` | `electron/main.ts:20`: `LAN_MESSAGE`; `electron/lanRelay.ts:4`: `LAN_MESSAGE`, `LanMachine`, `LanReply`, `LanRequest` | Move the protocol declarations into `shared/desktopMessages.ts`. Main still makes LAN connections under the app's identity. |
| `server/localNetwork.ts` | `electron/main.ts:21`: `LocalNetworkCheck` | Move to `electron/localNetwork.ts`. The permission probe must remain in main; its imports are Node built-ins, shared remote types and `remoteAddress.ts`. |
| `server/dataDir.ts` | `electron/main.ts:34`, `electron/bridge.ts:19`, `electron/updater.ts:20`: `resolveDataDir` | Extract the resolver, environment fallback and required constants into `electron/dataDir.ts`. Do not bring the entire legacy migration with it. `PLAN.md` §7 explicitly leaves the old data migration out of Rust; resolve the legacy-path policy before removing fallback behaviour. |
| `server/rustSwitches.ts` | `electron/main.ts:35`: `readRustSwitches`, `typescriptServer` | Remove the TS-server decision when fallback is retired. If the shell still needs warnings/legacy-setting handling, retain that narrow adapter in `electron/coreSettings.ts`; `src/switches.rs` remains the Rust authority. Preserve ACH-506's new defaults when this lands. |
| `server/browserBridge.ts` | `electron/bridge.ts:26`: `packFrame` | Extract the binary frame codec into `electron/browserFrame.ts` (Node `Buffer`). Retain the bridge transport. Retire the TS bridge manager; Rust owns `src/core/browser_bridge.rs` and `src/core/browser_live.rs`. Keep codec round-trip/length tests. |
| `server/remoteAddress.ts` | `electron/lanRelay.ts:5`, `electron/pairingLinks.ts:2`: `checkBindAddress` | Move the validator and its dependencies to `electron/remoteAddress.ts`; also used by the retained local-network probe. Node `net` makes this unsuitable for browser-shared code. Rust remote-store/remote-admin validation still needs equivalent behaviour. |
| `server/updaterLog.ts` | `electron/updater.ts:21`: `updaterLog` | Move to `electron/updaterLog.ts`, with the small rotating-file writer it needs. Do not drag in the server's stall profiler. |

Transitive runtime edges: `desktopChannel.ts:4-5` loads `errors.ts` and `userAuth.ts`; `localNetwork.ts:5` loads `remoteAddress.ts`; `updaterLog.ts:2` loads `stallLog.ts`. Thus **13 distinct server modules** load through these imports. `machineSecrets.ts:2` also references `machineStore.ts` as a **type only**, and `desktopChannel.ts`/`stallLog.ts` reference Express types. Extracting only the shell APIs removes those type-resolution dependencies too. `RotatingFile` can live in `electron/rotatingFile.ts`; the remaining `stallLog.ts` server middleware/profiler can retire with its server-only tests.

There is also a non-import entrypoint: **`electron/main.ts:256` spawns `../server/index.js`**. Delete its launch, key-forwarding, restart and shutdown branches when the fallback is removed, retaining the Rust core lifecycle and bridge. Merely changing the default switch does not remove this dependency.

## 2. Scripts and release

Appendix A lists every direct import with its line. These are the required actions for each importing script family.

| Consumer | Current dependency | Required disposition |
| --- | --- | --- |
| `scripts/generate-rust-mcp-tools.mjs:4` | `createCommsMcpServer` from `server/comms/tools.ts`; reads four TS registration variants | Make `rust/podcode-mcp/tools.json` the maintained catalog, or extract a neutral schema source outside `server/`. Stop generating the production Rust catalog from the retiring TS MCP server. Keep all four variant/schema checks against the new authority. `build:mcp` currently invokes this script through the test preload. |
| `scripts/push-guard-templates.ts:7` | `pushGuardTemplates` from `server/pushGuard.ts` | Rust already installs templates from `rust/podcode-core/src/pushguard/`. Promote those files to the maintained source; remove the TS render/check round-trip only after preserving expected bytes/modes and guard behaviour tests. No reason to move the TS guard service to `shared/`. |
| `scripts/capture-kit/instance.ts:6-7,109,116-117` | TS manager/runner types plus config, Store, manager, Hub, app, auth, usage | Preserve the capture kit, but seed a Rust contract target with stand-ins through HTTP/fixtures. Delete the in-process TS host/Runner injection, including type imports. `scripts/capture-kit/profile.ts:149` also names `server/manager.ts` as a sample file; update that sample. |
| `scripts/dream-eval/{comms,dream,fake,harness,run}.ts` | Manager/Runner types; config detection, manager and Store | Retarget the evaluation to the Rust dream/engine interfaces and deterministic fixtures. Keep evaluation/scoring code; retire the TS manager/fake-runner adapter. Rust ownership is `src/core/dream_model.rs`, `src/core/dreams.rs`, `src/dreams/`, and `rust/engine-host/`. |
| `scripts/stall-repro/child.ts:22,124,127-128` | Runner type plus config, Store, manager, Hub, app, auth, usage | This reproduces the Node server's event-loop stall. Archive/retire that TS-only reproduction once its evidence is retained; a Rust performance regression harness should launch Rust, not move this TS host elsewhere. |
| `scripts/entries-bench.mjs:11`, `scripts/reconnect-bench.mjs:10-14` | Store alone, or in-process TS app/Hub/manager/Store/auth | Preserve historical baseline results. Replace active measurements with Rust operations/HTTP and delete the TS benchmark runners after the comparison is complete. |
| `scripts/transcripts-memory-bench.mjs:65` | **Generated import** of `server/store.ts` using `JSON.stringify(path.join(...))` | Same disposition as entries benchmark. This is not a literal module-specifier edge in Appendix A. |
| `scripts/rust-soak/home.ts:204` | Store writer; additionally forces `target=ts` at `:152` before calling the contract harness | Keep the soak. Generate equivalent data using Rust/neutral fixture writers and a Rust target; preserve peer mail, conversations and transcript merge semantics. Switching only the import is insufficient because seeding explicitly starts TS. |
| `scripts/release/smoke.mjs:66,79,86` | Launches packaged `out/server/index.js` with Electron-as-Node, then the core in front | Replace with a packaged Rust-only launch and isolated data, keeping core stdin open until teardown. Validate actual packaged assets/auth/health without a window. This is release code under `scripts/`, not the output `release/` directory. Coordinate with Rex's ACH-449. |
| `scripts/release/verify-package.mjs:66`, `package.json`, `tsconfig.desktop.json` | Requires packaged server entry; includes all `server/` in compilation and `out/**` in package | **ACH-449 / Rex owns this.** Final package must contain the extracted shell helpers and Rust binaries without stale server output. Coordinate any later entry-script/dependency/config cleanup through that owner. |

`scripts/resource-report.mjs:67,126` recognizes historical TS process command lines; it does not import or open a server file. Keep compatibility recognition as useful, and ensure reports classify current Rust processes. Documentation/sample paths alone are not blockers.

## 3. Retained tests and contract harness

**The first failure would precede test execution.** `tests/isolate.ts:22` imports `envHygiene.ts`, and package scripts preload it for `npm test`, contracts, MCP generation and MCP checks. Retarget it to the extracted shared environment helpers; retain all isolation behaviour.

**The second hidden dependency is `tests/helpers.ts:8-11`.** It imports TS Runner/DreamEngine types, `AgentManager` and `Store` at module load. Even a desktop test importing only `tempDir` loads the manager. Split generic temp-directory, budget, git-env, WebSocket and browser helpers from TS harness/fake runners. Preserve the generic exports for retained callers; retire the TS harness after its tests move. There are **23 test files with no direct server import but a direct `helpers.ts` import**, listed in Appendix B; other consumers use intermediate harnesses/oracles too.

| Retained surface | Server use | Required change |
| --- | --- | --- |
| `tests/contract/target.ts:565-567,628` | In-process app/Store/manager/Hub/auth/terminals/usage/contract/paired-machines/browser and push-guard setup; also spawns TS by a constructed path | Make Rust-only the supported default for the retirement gate; remove inproc/TS launch and TS-behind branches once reference recordings are frozen. Retain stand-ins, auth, clock/seed controls, cleanup and the no-TS tripwire. |
| `tests/contract/{dreams,memory,userProfile,walkthroughs}.test.ts` | TS Dreamer/AgentHomes/ProfileStore/createWalkthrough seed data even when the tested target is Rust | Replace seed writers with checked-in fixtures or Rust/HTTP operations. Keep the read/update/delete assertions; these are not TS-only tests. |
| `tests/contract/{machines,remote}.test.ts` | Constructs TS peer servers and extracts TS route classifications | Replace peers with Rust processes or protocol fakes that exercise the same exchange. Preserve paired-machine and device-auth checks. No-TS main target alone does not remove TS peers. |
| `tests/contract/mergeLock.test.ts:10` | Calls TS `mergeIssue` to prove the shared lock | Preserve lock contention/serialization tests using independent Rust processes or a deliberately held lock. Freeze cross-version evidence; remove the TS implementation call. |
| `tests/contract/workChanges.test.ts:7` | Live `WorkService`/`MergeRecords` expected answers | Freeze reviewed expected outputs or create independent fixtures, then compare Rust behaviour against them. Do not manufacture expectations from the same Rust function under test. |
| `tests/contract/stubEngine.test.ts` | Models/manager/Store and generated child import of `server/models.ts` at test line 64 | Keep stand-in protocol tests; replace TS host/model integration with Rust engine-host/model tests. |
| `tests/contract/homes/generate.ts:100`, `tests/contract/routesOracle.ts:14-18` | TS Store seed generator; Express route enumeration | Preserve dated homes and `routes.json`. Replace active generation/route checking with an independent contract manifest and Rust comparisons; retire TS-only generators. |
| Desktop/Node helper tests | `coreOnly`, `frontDoor`, `lanRelay`, `localNetwork`, `remoteAddress`, `envHygiene`, `rename`, `rendererErrors`, plus shared helpers | Retarget to §1 extractions. Split obsolete TS fallback assertions from core/shell behaviour, rather than deleting the whole file. `rename` also tests legacy migration; make its retention decision explicit. |
| UI/shared tests mixed with server fixtures | For example `boardOverview`, `issueBoardFollowup`, `leadLineSource`, `panelList`, `notesTab`, `workGraphCalm`, `quietOffSwitch`, `wakeCap`, `staleBuild`, `transcriptResume` | Retain UI/shared assertions. Seed typed data or use neutral fixtures instead of constructing Store/SuperStore/manager. Appendix A labels direct web/Electron/script mixes; source-reading UI tests are also listed below. |
| Golden/oracle/Rust adapter tests | TS reference execution or imports into `core*`, `rustMachines`, `pushGuardRust`, `usageRust`, `rustMcp` | Keep frozen expected data and real Rust replay/contract assertions. Remove live TS drift generators only after equivalent gates exist; retire TS-to-Rust bridge tests when the bridge is gone. |
| Remaining TS-server unit/integration tests | Pure TS backend constructors/handlers | Audit per assertion against Rust coverage, port missing cases, then retire the TS-specific test. Their imports are included for completeness, not a blanket deletion recommendation. |

Source-reading tests also fail after deletion without importing a module. The relevant files include `askUserGuard`, `boardOverview`, `cksum`, `engineUsage`, `externalRunner`, `frontDoor`, `issuesRename`, `localUpdate`, `mentionIssues`, `mentionMachines`, `overviewData`, `packageMergeLock`, `processTracker`, `projectLeadPicker`, `remoteMemoryUi`, `rendererErrors`, `restartSlot`, `restartSlotCleanup`, `restartSlotWiring`, `reviewMergeTools`, `settingsPage`, and `staleMail` (all under `tests/*.test.ts`). Replace the TS source assertions with behaviour/retained-source checks, keeping their UI assertions. `overviewData` and `processTracker` construct `server/agents/${file}` reads too.

Generated subprocess imports outside the literal ledger: `tests/checks.test.ts:162` → checks; `tests/coreLock.test.ts:73` → coreMode; `tests/envHygiene.test.ts:30` → boot; `tests/frontDoor.test.ts:77,112-116` → config/app/Hub/auth/comms tools; `tests/isolateEnv.test.ts:18,66` → config relative to child cwd; `tests/storageCleanup.test.ts:487-496` → cleanup/routes; `tests/contract/stubEngine.test.ts:64` → models. Retarget retained cases or retire only the obsolete TS execution leg. Test-only sample strings such as `server/routes.ts` in recorded transcripts do not require those source files.

## 4. Rust tests and tooling still reach back into TypeScript

Rust replay ownership already exists under `rust/podcode-core/src/` (`core/`, `turns/`, `superstore/`, `superwatch/`, `prompts/`, `dreams/`, `machines/`, `remote_*`, `usage*`, `transcripts*`, `storage/`, process executors) and `rust/engine-host/src/`. This identifies where to retain behaviour tests; it is **not** a claim that every TS assertion has an equivalent or that the current suites passed in this documentation task.

- Appendix A includes every direct server import in **39 Rust fixture/oracle/MCP script files**, including computed `${root}/server/...` and `import(at('server/...'))` forms. Preserve their recorded cases and Rust replay tests. Stop `--check` from executing the retired TS source, and document the pinned TS reference revision for intentional future comparison. Do not relocate a second copy of the backend into `shared/` to keep those generators alive.
- Additional source-reading generators: `rust/podcode-core/fixtures/remote-routes/oracle.mjs:41,92` reads app/remoteServer; `testdata/core_routes/oracle.mjs:22,50,116` reads manager/models/app; `testdata/core_routes/routes-oracle.mjs:8` reads app; `testdata/dreams/dream-patterns.mjs:6` reads dream; `testdata/dreams/secrets-oracle.mjs:4` reads agentHome. Freeze/maintain their independent outputs; do not silently regenerate expected values from the Rust implementation they test.
- `rust/podcode-mcp/scripts/schema-equality.mjs:4` imports the TS MCP registrar. `roundtrip-engines.mjs:7-12` constructs a TS HTTP app and uses TS engine MCP configuration functions. Retain schema/variant and real-engine protocol checks using the maintained Rust catalog, Rust target and independent expected CLI configuration.

These are **Rust production or test blockers beyond JS imports**:

| Location | Dependency | Disposition |
| --- | --- | --- |
| `rust/podcode-core/src/main.rs:154` | Spawns `node server/index.ts` for TS fallback | Remove fallback process management with retirement; keep Rust CLI/core-only entry behaviour. |
| `src/core/turns_engine.rs:712` | Resolves the TS `server/comms/mcp.ts` entry | Require bundled Rust MCP, with explicit unavailable-binary failure. Remove the TS fallback and tests for it. |
| `src/core/turns_engine.rs:732,738,740` | Tests read TS MCP/Antigravity/OrcaCode source | Compare against independent fixtures/config contracts. Preserve argument, environment and secret-handling assertions. |
| `src/core/turns_tests.rs:264` | Reads `server/manager.ts` | Replace the TS source-layout check with the corresponding Rust behaviour test/fixture. |
| `src/families/remote_device_tests.rs:9` | Compile-time `include_str!` of `server/remoteServer.ts` | Move expected route/limit data to a neutral fixture or shared protocol manifest; retain remote-route exclusion and limit assertions. Otherwise `cargo test` cannot compile after deletion. |
| `src/pushguard.rs:482-487` | A Rust test spawns Node to import `server/pushGuard.ts` | Freeze independent expected files, bytes and modes before removing the live TS comparison. Keep actual Rust installer/guard execution. |
| `src/core/local_update.rs:116`, `src/core/restart_arming.rs:263` | **Runtime source-repo discovery requires `server/restartSlot.ts` to exist** | Use a retained repo identity marker and update source-discovery fixtures, including `tests/contract/localUpdate.test.ts:38` and restart-arming oracle data. Otherwise local rebuild/update stops finding the repository after server deletion. |

Paths starting `src/` in this table are under `rust/podcode-core/`. Historical process-name matching in `rust/engine-host/src/tracker.rs` and its test fixtures can remain: those are compatibility strings, not reads of the old MCP file.

## 5. Proposed ACH-279 slices with separate ownership

These are work proposals for the lead, not new claims. All source deletions wait for the behaviour gates in ACH-D206. File sets below are disjoint; dependent owners consume prior commits rather than jointly editing a file.

| Slice | Exclusive file ownership | Result / acceptance |
| --- | --- | --- |
| **A. Extract shell helpers** | `electron/{main,bridge,lanRelay,pairingLinks,updater}.ts`; new `electron/{dataDir,localNetwork,remoteAddress,browserFrame,updaterLog,rotatingFile,coreSettings}.ts` as needed; new `shared/{envHygiene,desktopMessages}.ts` | No direct/transitive Electron imports into `server/`. Preserve Rust channel, LAN permission identity, safeStorage, bridge frames, updater logs and data-folder resolution. Leave old server files for final removal so other slices do not edit them. |
| **B. Make MCP catalog independent** | `scripts/generate-rust-mcp-tools.mjs`; `rust/podcode-mcp/scripts/*`, `rust/podcode-mcp/tools.json`, and any needed MCP crate catalog reader changes | Production generation and schema/engine checks work without the TS registrar; all four registration variants retained. No package-script edits until packaging owner integrates this. |
| **C. Make push-guard templates independent** | `scripts/push-guard-templates.ts`; `rust/podcode-core/src/pushguard.rs` and `src/pushguard/*` | No live Node/TS reference required; exact installed bytes/modes and guard semantics still checked. Top-level Node test edits belong to E. |
| **D. Retain test infrastructure and contracts** | `tests/isolate.ts`, `tests/helpers.ts`, new neutral test helpers; **all `tests/contract/**`** | Preload/helper imports work without server; contract target, seeds, peer servers, merge-lock/work oracle cases run against Rust; maintain existing recorded expectations. Consumes A. |
| **E. Retain mixed tests, retire TS-only tests** | **All top-level `tests/*.test.ts` except I's five packaging tests**, `tests/remoteBrowserHelpers.ts`, `tests/fixtures/**`, `tests/bench/**`; new replacement test files outside D/I's paths | Classify Appendix A/B imports and source readers; keep UI/shell/Rust checks, remove live TS oracle subprocesses, port missing backend assertions before deleting TS unit tests. Consumes A-D and G/H. One owner avoids competing edits in mixed files such as `rename` and `frontDoor`. |
| **F. Retarget developer tooling and demos** | `scripts/capture-kit/**`, `scripts/dream-eval/**`, `scripts/stall-repro/**`, `scripts/rust-soak/**`, `scripts/{entries-bench,reconnect-bench,transcripts-memory-bench}.mjs`; the five `docs/demos/` importer files in Appendix A | Capture/eval/soak use Rust/neutral fixtures; preserve old benchmark evidence and mark/archive TS-only repros. Historical demos may be declared archival rather than runnable, with that limitation explicit. No unapproved bulk asset deletion. |
| **G. Remove Rust-to-TS runtime/test assumptions** | `rust/podcode-core/src/{main,switches}.rs`, `src/core/{turns_engine,turns_tests,local_update,restart_arming,restart_arming_tests}.rs`, `src/families/remote_device_tests.rs`; new shared protocol manifests outside H's fixture directories | No TS child/MCP fallback, no TS source `include_str!`/reads, correct source-repo discovery, legacy settings handled explicitly. Excludes C's pushguard and H's oracle files. |
| **H. Freeze TS reference generators** | `rust/podcode-core/fixtures/**` and `rust/podcode-core/testdata/**` | Preserve reviewed recorded outputs/provenance; remove live TS dependencies from ordinary verification. Includes source-reading generators absent from the direct-import ledger. Coordinate E's caller changes in sequence. |
| **I. Packaging/release integration — Rex / ACH-449** | `package.json`, `package-lock.json`, `tsconfig*.json`, `scripts/{build-electron,bundle-guard}.mjs`, `scripts/release/**`, `.github/workflows/release.yml`, build hooks such as `scripts/prepare-pty.mjs`; `tests/{bundleGuard,desktopBundle,packageMergeLock,releaseSmoke,releaseVerify}.test.ts` | Consume Rex's submitted ACH-449, then integrate A-C and any remaining dev/start/build cleanup; drop dev dependencies only after retained consumers are checked. Reserve these files for Rex; do not create a competing slice while ACH-449 is open. Its two new tests are outside the pinned scan, but their ownership is reserved here. |
| **J. Final retirement gate** | `server/**`, `.github/workflows/ci.yml`, migration/usage documentation outside F's demo files | Only after A-I: remove the backend, require Rust/no-TS contract CI, retain frozen compatibility evidence and check clean checkout/build/test/package execution. Do not preserve a Node worker unless an actual unmet R10 requirement is identified. |

Suggested order: A/B/C can start independently; D and F use their new boundaries; G/H remove Rust reverse dependencies; E integrates retained tests once those APIs settle; I belongs to the current packaging owner; J follows all of them. Keep one lean review per delivered slice (ALL-D21). Source ownership, not this table, determines assignment.

## 6. Verification for this inventory

Completed: tracked-source import/path scans; inspected all Electron import declarations and their server-local runtime/type dependencies; inspected release launch/verification, MCP/template generation, common test preload/helpers, contract seeding/peers and the Rust source-read/runtime-marker blockers. Checked that every collected direct import is represented in Appendix A, and checked source anchors against the pinned tree. `git diff --check` is the documentation check.

Not run: application tests, cargo builds, release smoke, benchmarks or servers. This task changes documentation only; no runtime or parity claim is made. Future retirement validation must use a clean tree without `server/` or stale `out/server`, not just a Rust-only running target with TS still available to tests.

## Appendix A. Direct import ledger

Each row names the importer and every target with its **importer line number**. Repeated imports at different lines are retained. `server/` is omitted from target names below for readability. Type-only imports are included because typechecking still resolves them. Generated subprocess imports and source reads are called out above, not hidden in this count.

Disposition codes:

- **A**: retain/extract shell helpers as §1.
- **B/C/F**: script disposition and owning slice in §2/§5.
- **D**: retain contracts/infrastructure, replace TS execution/fixtures (§3).
- **E-mixed**: retains web/Electron/script assertions; split TS fixtures/legs (§3).
- **E-reference**: retain independent expected data/Rust checks; retire live TS references only after replacement (§3).
- **E-audit**: TS implementation test or fixture; audit assertion parity before porting/retiring. This label is not deletion approval.
- **H**: freeze reference outputs/provenance and remove the live TS generator dependency (§4).


### Electron

| Importer | Server targets (importer line) | Disposition |
| --- | --- | --- |
| `electron/bridge.ts` | `dataDir.ts` (19); `browserBridge.ts` (26) | A |
| `electron/lanRelay.ts` | `lanProtocol.ts` (4); `remoteAddress.ts` (5) | A |
| `electron/main.ts` | `envHygiene.ts` (14); `userAuth.ts` (15); `desktopChannel.ts` (16); `machineSecrets.ts` (18); `lanProtocol.ts` (20); `localNetwork.ts` (21); `dataDir.ts` (34); `rustSwitches.ts` (35) | A |
| `electron/pairingLinks.ts` | `remoteAddress.ts` (2) | A |
| `electron/updater.ts` | `dataDir.ts` (20); `updaterLog.ts` (21) | A |

### Developer scripts

| Importer | Server targets (importer line) | Disposition |
| --- | --- | --- |
| `scripts/capture-kit/instance.ts` | `manager.ts` (6); `agents/runner.ts` (7); `config.ts` (109); `hub.ts` (116); `manager.ts` (116); `store.ts` (116); `app.ts` (117); `usage.ts` (117); `userAuth.ts` (117) | F |
| `scripts/dream-eval/comms.ts` | `manager.ts` (3) | F |
| `scripts/dream-eval/dream.ts` | `manager.ts` (6) | F |
| `scripts/dream-eval/fake.ts` | `agents/runner.ts` (5) | F |
| `scripts/dream-eval/harness.ts` | `config.ts` (7); `manager.ts` (8); `store.ts` (9) | F |
| `scripts/dream-eval/run.ts` | `manager.ts` (108) | F |
| `scripts/entries-bench.mjs` | `store.ts` (11) | F |
| `scripts/generate-rust-mcp-tools.mjs` | `comms/tools.ts` (4) | B |
| `scripts/push-guard-templates.ts` | `pushGuard.ts` (7) | C |
| `scripts/reconnect-bench.mjs` | `app.ts` (10); `hub.ts` (11); `manager.ts` (12); `store.ts` (13); `userAuth.ts` (14) | F |
| `scripts/rust-soak/home.ts` | `store.ts` (204) | F |
| `scripts/stall-repro/child.ts` | `agents/runner.ts` (22); `config.ts` (124); `hub.ts` (127); `manager.ts` (127); `store.ts` (127); `app.ts` (128); `usage.ts` (128); `userAuth.ts` (128) | F |

### Rust fixture/oracle/MCP scripts

| Importer | Server targets (importer line) | Disposition |
| --- | --- | --- |
| `rust/podcode-core/fixtures/remote-routes/oracle.mjs` | `remoteRoutes.ts` (15); `remoteFolders.ts` (16); `remoteAddress.ts` (17) | H |
| `rust/podcode-core/fixtures/remote-store/oracle.ts` | `machineStore.ts` (15); `remoteAddress.ts` (16); `remoteAccess.ts` (17) | H |
| `rust/podcode-core/testdata/claude-policy/oracle.mjs` | `agents/claude.ts` (60); `pushGuard.ts` (61); `agents/external.ts` (62); `config.ts` (63) | H |
| `rust/podcode-core/testdata/core_routes/oracle.mjs` | `hub.ts` (13); `skills.ts` (14); `envHygiene.ts` (15); `openuiGuide.ts` (16) | H |
| `rust/podcode-core/testdata/core_routes/skills-oracle.mjs` | `skills.ts` (4) | H |
| `rust/podcode-core/testdata/desktop-channel/oracle.mjs` | `machineSecrets.ts` (7); `lanClient.ts` (8); `lanProtocol.ts` (9); `userAuth.ts` (10) | H |
| `rust/podcode-core/testdata/dreams/oracle.mjs` | `agentHome.ts` (7); `userProfile.ts` (8); `dream.ts` (9) | H |
| `rust/podcode-core/testdata/dreams/prompt-oracle.mjs` | `dream.ts` (1) | H |
| `rust/podcode-core/testdata/dreams/services-oracle.mjs` | `agentHome.ts` (3); `userProfile.ts` (4); `dream.ts` (5); `attachments.ts` (6); `walkthroughs.ts` (7); `agentArchive.ts` (8); `produced.ts` (9) | H |
| `rust/podcode-core/testdata/instructions/oracle.mjs` | `agents/runner.ts` (23); `comms/tools.ts` (24); `agentHome.ts` (26); `userProfile.ts` (27) | H |
| `rust/podcode-core/testdata/issue-links/oracle.mjs` | `issueLinks.ts` (16); `refMentions.ts` (17) | H |
| `rust/podcode-core/testdata/issue_merge/oracle.mjs` | `hub.ts` (25); `manager.ts` (26); `store.ts` (27) | H |
| `rust/podcode-core/testdata/machines/oracle.mjs` | `lanClient.ts` (16); `machines.ts` (17); `machineStore.ts` (18); `remoteAccess.ts` (19); `remoteAddress.ts` (20) | H |
| `rust/podcode-core/testdata/merge-closes/oracle.mjs` | `superAgent.ts` (28); `issueLinks.ts` (29) | H |
| `rust/podcode-core/testdata/merge_issue/oracle.mjs` | `mergeIssue.ts` (29) | H |
| `rust/podcode-core/testdata/remote-view/oracle.mjs` | `machineView.ts` (12); `remoteServer.ts` (15) | H |
| `rust/podcode-core/testdata/remote_admin/oracle.mjs` | `store.ts` (46); `hub.ts` (47); `manager.ts` (48); `app.ts` (49); `remoteAccess.ts` (50); `remoteControl.ts` (51); `localNetwork.ts` (52); `remoteAddress.ts` (53); `userAuth.ts` (54) | H |
| `rust/podcode-core/testdata/remote_edge/oracle.mjs` | `store.ts` (33); `hub.ts` (34); `manager.ts` (35); `terminals.ts` (36); `remoteAccess.ts` (37); `remoteServer.ts` (38) | H |
| `rust/podcode-core/testdata/restart_arming/oracle.mjs` | `hub.ts` (23); `manager.ts` (24); `store.ts` (25) | H |
| `rust/podcode-core/testdata/restart_slot/oracle.mjs` | `restartSlot.ts` (24) | H |
| `rust/podcode-core/testdata/review_sandbox/oracle.mjs` | `reviewSandbox.ts` (31) | H |
| `rust/podcode-core/testdata/run_check/oracle.mjs` | `checks.ts` (81) | H |
| `rust/podcode-core/testdata/run_check_tool/oracle.mjs` | `processCore.ts` (18) | H |
| `rust/podcode-core/testdata/sandbox_tool/oracle.mjs` | `hub.ts` (24); `manager.ts` (25); `store.ts` (26) | H |
| `rust/podcode-core/testdata/storage_cleanup/oracle.mjs` | `storageCleanup.ts` (27) | H |
| `rust/podcode-core/testdata/storage_protection/oracle.mjs` | `storageAppProtection.ts` (20) | H |
| `rust/podcode-core/testdata/superstore/oracle.mjs` | `superAgent.ts` (29) | H |
| `rust/podcode-core/testdata/superwatch/oracle.mjs` | `superAgent.ts` (33) | H |
| `rust/podcode-core/testdata/transcripts/oracle.mjs` | `store.ts` (13) | H |
| `rust/podcode-core/testdata/turns/b_oracle.mjs` | `engineSwitch.ts` (16); `whereabouts.ts` (17); `worktrees.ts` (18) | H |
| `rust/podcode-core/testdata/turns/glue_oracle.mjs` | `manager.ts` (26); `processTracker.ts` (27); `errors.ts` (28) | H |
| `rust/podcode-core/testdata/turns/queues_oracle.mjs` | `promptQueues.ts` (16) | H |
| `rust/podcode-core/testdata/turns/scoped_oracle.mjs` | `agents/scoped.ts` (15) | H |
| `rust/podcode-core/testdata/turns/sends_oracle.mjs` | `manager.ts` (18); `errors.ts` (19); `store.ts` (20) | H |
| `rust/podcode-core/testdata/usage/oracle.mjs` | `usage.ts` (10) | H |
| `rust/podcode-core/testdata/user-work/oracle.mjs` | `userWork.ts` (14) | H |
| `rust/podcode-core/testdata/work-writer/oracle.mjs` | `work.ts` (25); `workOwners.ts` (26) | H |
| `rust/podcode-mcp/scripts/roundtrip-engines.mjs` | `hub.ts` (7); `app.ts` (8); `userAuth.ts` (9); `comms/tools.ts` (10); `agents/orcacode.ts` (11); `agents/antigravity.ts` (12) | B |
| `rust/podcode-mcp/scripts/schema-equality.mjs` | `comms/tools.ts` (4) | B |

### Tests, contracts and fixtures

| Importer | Server targets (importer line) | Disposition |
| --- | --- | --- |
| `tests/agentArchive.test.ts` | `agentArchive.ts` (6); `store.ts` (7) | E-audit |
| `tests/agentHome.test.ts` | `agentHome.ts` (7); `agents/claude.ts` (8); `agents/runner.ts` (9); `agents/codex.ts` (10); `agents/runner.ts` (11); `agents/describe.ts` (12); `app.ts` (13); `config.ts` (14); `errors.ts` (15); `manager.ts` (16); `store.ts` (17); `userAuth.ts` (19) | E-audit |
| `tests/antigravity.test.ts` | `comms/tools.ts` (7); `errors.ts` (8); `models.ts` (9); `dream.ts` (10); `skills.ts` (11); `agents/runner.ts` (12); `agents/antigravity.ts` (13) | E-audit |
| `tests/antigravityPicker.test.ts` | `models.ts` (7) | E-mixed |
| `tests/askUserGuard.test.ts` | `superAgent.ts` (6) | E-audit |
| `tests/askingUser.test.ts` | `app.ts` (3); `userAuth.ts` (4) | E-audit |
| `tests/attachments.test.ts` | `attachments.ts` (6); `agents/claude.ts` (7); `agents/codex.ts` (8); `errors.ts` (9) | E-audit |
| `tests/avatar.test.ts` | `errors.ts` (8) | E-audit |
| `tests/batchedMail.test.ts` | `comms/mailbox.ts` (6); `store.ts` (7) | E-audit |
| `tests/bench/storage.ts` | `storage.ts` (14) | E-audit |
| `tests/boardOverview.test.ts` | `superAgent.ts` (5) | E-mixed |
| `tests/browserBridge.test.ts` | `browserBridge.ts` (5); `agents/describe.ts` (6); `userAuth.ts` (9); `app.ts` (184); `hub.ts` (185); `browserBridge.ts` (226) | E-mixed |
| `tests/browserBridgeGolden.test.ts` | `browserBridge.ts` (5); `comms/tools.ts` (6) | E-reference |
| `tests/browserStreams.test.ts` | `browserStreams.ts` (5) | E-audit |
| `tests/browserStreamsTrace.test.ts` | `browserStreams.ts` (5) | E-audit |
| `tests/captureKit.test.ts` | `app.ts` (10); `userAuth.ts` (11) | E-mixed |
| `tests/changesCheckout.test.ts` | `work.ts` (6); `workspace.ts` (7) | E-mixed |
| `tests/changesStatus.test.ts` | `envHygiene.ts` (7); `projects.ts` (8); `workspace.ts` (9) | E-audit |
| `tests/channels.test.ts` | `app.ts` (7); `errors.ts` (8); `userAuth.ts` (10); `store.ts` (269); `manager.ts` (270); `store.ts` (453); `manager.ts` (454); `store.ts` (494); `store.ts` (511); `store.ts` (532) | E-audit |
| `tests/channelsGolden.test.ts` | `comms/channels.ts` (8); `comms/mailbox.ts` (9); `errors.ts` (10); `store.ts` (11) | E-reference |
| `tests/checkbackSlots.test.ts` | `manager.ts` (3); `wakeups.ts` (4) | E-audit |
| `tests/checks.test.ts` | `checks.ts` (6); `errors.ts` (7) | E-audit |
| `tests/cksum.test.ts` | `cksum.ts` (3) | E-audit |
| `tests/claimConflicts.test.ts` | `errors.ts` (3); `manager.ts` (4); `superAgent.ts` (5) | E-audit |
| `tests/claimFollowups.test.ts` | `manager.ts` (7); `store.ts` (8); `superAgent.ts` (9) | E-audit |
| `tests/claude-runner.test.ts` | `config.ts` (9); `agents/claude.ts` (10); `agents/runner.ts` (11); `config.ts` (12); `comms/tools.ts` (13) | E-audit |
| `tests/clipSurrogates.test.ts` | `agents/describe.ts` (3); `engineSwitch.ts` (4); `remoteServer.ts` (5) | E-audit |
| `tests/contextUsage.test.ts` | `agents/claude.ts` (4) | E-audit |
| `tests/contract/dreams.test.ts` | `agentHome.ts` (10); `dream.ts` (11) | D |
| `tests/contract/homes/generate.ts` | `store.ts` (100) | D |
| `tests/contract/machines.test.ts` | `app.ts` (50); `hub.ts` (52); `manager.ts` (52); `store.ts` (52); `terminals.ts` (52); `remoteAccess.ts` (53); `remoteServer.ts` (53) | D |
| `tests/contract/memory.test.ts` | `agentHome.ts` (10) | D |
| `tests/contract/mergeLock.test.ts` | `mergeIssue.ts` (10) | D |
| `tests/contract/remote.test.ts` | `app.ts` (49); `hub.ts` (50); `manager.ts` (51); `remoteAccess.ts` (52); `remoteServer.ts` (53); `store.ts` (54); `terminals.ts` (55); `userAuth.ts` (56); `app.ts` (264); `hub.ts` (264); `manager.ts` (264); `store.ts` (264); `machineStore.ts` (265); `machines.ts` (265); `terminals.ts` (265); `userAuth.ts` (265); `remoteRoutes.ts` (395) | D |
| `tests/contract/routesOracle.ts` | `app.ts` (14); `hub.ts` (15); `manager.ts` (16); `store.ts` (17); `userAuth.ts` (18) | D |
| `tests/contract/stubEngine.test.ts` | `manager.ts` (14); `models.ts` (15); `store.ts` (16) | D |
| `tests/contract/target.ts` | `app.ts` (565); `hub.ts` (565); `manager.ts` (565); `store.ts` (565); `contract.ts` (566); `terminals.ts` (566); `usage.ts` (566); `userAuth.ts` (566); `browserBridge.ts` (567); `machineStore.ts` (567); `machines.ts` (567); `pairedMail.ts` (567); `pushGuard.ts` (628) | D |
| `tests/contract/userProfile.test.ts` | `userProfile.ts` (8) | D |
| `tests/contract/walkthroughs.test.ts` | `walkthroughs.ts` (9) | D |
| `tests/contract/workChanges.test.ts` | `work.ts` (7) | D |
| `tests/contractAssets.test.ts` | `contract.ts` (5) | E-audit |
| `tests/contractClock.test.ts` | `hub.ts` (5); `manager.ts` (6); `store.ts` (7) | E-audit |
| `tests/contractGate.test.ts` | `contract.ts` (6) | E-audit |
| `tests/coreBrowserToken.test.ts` | `app.ts` (5); `browserBridge.ts` (6); `hub.ts` (7); `manager.ts` (8); `store.ts` (9); `userAuth.ts` (10) | E-audit |
| `tests/coreCommsGolden.test.ts` | `hub.ts` (7); `manager.ts` (8); `store.ts` (9) | E-reference |
| `tests/coreHomesGolden.test.ts` | `store.ts` (6) | E-reference |
| `tests/coreIssueToolsGolden.test.ts` | `hub.ts` (8); `manager.ts` (9); `store.ts` (10) | E-reference |
| `tests/coreLock.test.ts` | `coreMode.ts` (6) | E-audit |
| `tests/coreMailGolden.test.ts` | `hub.ts` (7); `manager.ts` (8); `store.ts` (9) | E-reference |
| `tests/coreOnly.test.ts` | `rustSwitches.ts` (12) | E-mixed |
| `tests/coreReads.test.ts` | `coreReads.ts` (6); `coreClient.ts` (7); `coreWork.ts` (8); `app.ts` (9); `manager.ts` (10) | E-audit |
| `tests/coreRefs.test.ts` | `app.ts` (5); `coreRefs.ts` (6); `userAuth.ts` (7); `errors.ts` (8); `comms/tools.ts` (9) | E-audit |
| `tests/coreRustMode.test.ts` | `agentHome.ts` (8); `coreClient.ts` (9); `coreMode.ts` (10); `promptQueues.ts` (11); `store.ts` (12); `superAgent.ts` (13) | E-reference |
| `tests/coreSuperCommandsGolden.test.ts` | `hub.ts` (7); `manager.ts` (8); `store.ts` (9) | E-reference |
| `tests/coreUsageGolden.test.ts` | `app.ts` (7); `usage.ts` (8); `userAuth.ts` (9) | E-reference |
| `tests/coreWakeToolsGolden.test.ts` | `hub.ts` (7); `manager.ts` (8); `store.ts` (9) | E-reference |
| `tests/coreWork.test.ts` | `work.ts` (4); `workOwners.ts` (5) | E-audit |
| `tests/decisionIssuesStall.test.ts` | `refMentions.ts` (6); `store.ts` (7) | E-audit |
| `tests/deriveCodeGolden.test.ts` | `projectRefs.ts` (6) | E-reference |
| `tests/desktopChannel.test.ts` | `desktopChannel.ts` (7); `app.ts` (8); `machineSecrets.ts` (9); `userAuth.ts` (10) | E-audit |
| `tests/dreaming.test.ts` | `agentHome.ts` (7); `app.ts` (8); `dream.ts` (9); `errors.ts` (14); `userAuth.ts` (16) | E-audit |
| `tests/engineDescribe.test.ts` | `agents/describe.ts` (5) | E-audit |
| `tests/engineLimitRouting.test.ts` | `engineUsage.ts` (3); `manager.ts` (4) | E-audit |
| `tests/engineSwitch.test.ts` | `agents/antigravity.ts` (4); `agentHome.ts` (5); `engineSwitch.ts` (6); `errors.ts` (7); `store.ts` (248); `manager.ts` (249) | E-audit |
| `tests/engineUsage.test.ts` | `engineUsage.ts` (5); `usage.ts` (6) | E-audit |
| `tests/engines.test.ts` | `agents/codex.ts` (6); `config.ts` (7); `comms/tools.ts` (8) | E-audit |
| `tests/envHygiene.test.ts` | `envHygiene.ts` (7) | E-audit |
| `tests/externalClaude.test.ts` | `agents/claude.ts` (11); `agents/external.ts` (12); `dream.ts` (13); `models.ts` (14); `manager.ts` (15); `store.ts` (16); `agents/runner.ts` (17) | E-audit |
| `tests/externalEngines.test.ts` | `agents/antigravity.ts` (11); `agents/external.ts` (12); `agents/orcacode.ts` (13); `agents/runner.ts` (14); `manager.ts` (16); `store.ts` (17); `models.ts` (20) | E-audit |
| `tests/externalRunner.test.ts` | `agents/codex.ts` (5); `agents/external.ts` (6); `agents/runner.ts` (7); `manager.ts` (9); `store.ts` (10) | E-audit |
| `tests/eyes.test.ts` | `agents/claude.ts` (4); `agents/codex.ts` (5); `browserBridge.ts` (6); `errors.ts` (7); `github.ts` (8) | E-audit |
| `tests/fileCache.test.ts` | `agentHome.ts` (6); `fileCache.ts` (7); `projectRefs.ts` (8); `userProfile.ts` (9) | E-audit |
| `tests/fixtures/local-update/oracle.ts` | `superAgent.ts` (5); `restartSlot.ts` (6) | E-reference |
| `tests/frontCheck.test.ts` | `app.ts` (4); `hub.ts` (5); `manager.ts` (6); `store.ts` (7); `userAuth.ts` (8) | E-audit |
| `tests/frontDoor.test.ts` | `rustSwitches.ts` (7) | E-mixed |
| `tests/heavyFollowups.test.ts` | `checks.ts` (6) | E-mixed |
| `tests/heldMailHealth.test.ts` | `app.ts` (6); `manager.ts` (7); `store.ts` (8); `superAgent.ts` (9); `userAuth.ts` (10) | E-audit |
| `tests/helpers.ts` | `agents/runner.ts` (8); `dream.ts` (9); `manager.ts` (10); `store.ts` (11) | D |
| `tests/http.test.ts` | `app.ts` (7); `workspace.ts` (8); `errors.ts` (9); `userAuth.ts` (11); `comms/tools.ts` (94) | E-audit |
| `tests/isolate.ts` | `envHygiene.ts` (22) | D |
| `tests/issueBoardFollowup.test.ts` | `errors.ts` (4) | E-mixed |
| `tests/issueClaimHardening.test.ts` | `app.ts` (4); `errors.ts` (5); `userAuth.ts` (6); `remoteRoutes.ts` (7); `manager.ts` (8); `superAgent.ts` (9) | E-audit |
| `tests/issueClaimMarks.test.ts` | `superAgent.ts` (4) | E-audit |
| `tests/issueClaimPrompts.test.ts` | `errors.ts` (3); `manager.ts` (4); `store.ts` (5); `superAgent.ts` (6) | E-audit |
| `tests/issueClaims.test.ts` | `comms/tools.ts` (7); `agents/runner.ts` (8); `errors.ts` (10); `manager.ts` (11); `store.ts` (12); `superAgent.ts` (13); `superAgent.ts` (396) | E-audit |
| `tests/issueFeedTrace.test.ts` | `superAgent.ts` (4) | E-audit |
| `tests/issueLinks.test.ts` | `superAgent.ts` (9); `issueLinks.ts` (10); `work.ts` (11); `refMentions.ts` (12); `store.ts` (13); `app.ts` (15); `manager.ts` (16); `userAuth.ts` (17); `errors.ts` (18) | E-audit |
| `tests/issueLinksStall.test.ts` | `issueLinks.ts` (4); `work.ts` (5); `refMentions.ts` (6) | E-audit |
| `tests/issueModel.test.ts` | `superAgent.ts` (7); `comms/tools.ts` (334) | E-audit |
| `tests/issueTools.test.ts` | `agents/claude.ts` (5); `comms/tools.ts` (6); `errors.ts` (7) | E-audit |
| `tests/issuesRename.test.ts` | `comms/tools.ts` (5); `superAgent.ts` (6); `agents/claude.ts` (7) | E-mixed |
| `tests/lanRelay.test.ts` | `lanProtocol.ts` (6); `lanClient.ts` (7) | E-mixed |
| `tests/lateReports.test.ts` | `errors.ts` (4) | E-audit |
| `tests/leadLineSource.test.ts` | `store.ts` (3) | E-mixed |
| `tests/localNetwork.test.ts` | `localNetwork.ts` (3) | E-audit |
| `tests/localUpdate.test.ts` | `restartSlot.ts` (6); `superAgent.ts` (7) | E-audit |
| `tests/machineStore.test.ts` | `machineStore.ts` (5); `machineSecrets.ts` (6); `machineView.ts` (7); `machines.ts` (104); `machines.ts` (139) | E-audit |
| `tests/machines.test.ts` | `app.ts` (10); `hub.ts` (11); `machineStore.ts` (12); `lanClient.ts` (13); `lanProtocol.ts` (16); `machines.ts` (17); `manager.ts` (18); `remoteAccess.ts` (19); `remoteServer.ts` (20); `store.ts` (21); `terminals.ts` (22); `usage.ts` (23); `userAuth.ts` (26) | E-mixed |
| `tests/mailTexts.test.ts` | `comms/mailbox.ts` (5); `comms/staleMail.ts` (6) | E-audit |
| `tests/mailbox.test.ts` | `comms/mailbox.ts` (6); `errors.ts` (7); `store.ts` (8) | E-audit |
| `tests/mailboxGolden.test.ts` | `comms/mailbox.ts` (8); `errors.ts` (9); `store.ts` (10) | E-reference |
| `tests/mailboxPendingIndex.test.ts` | `comms/mailbox.ts` (6); `store.ts` (7) | E-audit |
| `tests/manager.test.ts` | `errors.ts` (4); `store.ts` (167); `manager.ts` (168) | E-audit |
| `tests/mergeIssue.test.ts` | `mergeIssue.ts` (9); `pushGuard.ts` (10) | E-audit |
| `tests/midTurnMail.test.ts` | `comms/tools.ts` (5); `agents/claude.ts` (6); `errors.ts` (7); `manager.ts` (8); `store.ts` (9); `superAgent.ts` (10); `agents/runner.ts` (11); `comms/mailbox.ts` (14); `manager.ts` (15) | E-audit |
| `tests/multiProject.test.ts` | `errors.ts` (5); `github.ts` (6); `store.ts` (7) | E-mixed |
| `tests/notesTab.test.ts` | `app.ts` (6); `notesApi.ts` (7); `projectRefs.ts` (8); `refMentions.ts` (9); `store.ts` (10); `userAuth.ts` (17) | E-mixed |
| `tests/openui.test.ts` | `openuiGuide.ts` (5) | E-mixed |
| `tests/orcacode.test.ts` | `agents/codex.ts` (6); `config.ts` (7); `models.ts` (8); `skills.ts` (10); `agents/runner.ts` (11); `agents/orcacode.ts` (12); `config.ts` (16) | E-mixed |
| `tests/origin.test.ts` | `app.ts` (3) | E-audit |
| `tests/overviewData.test.ts` | `produced.ts` (6); `work.ts` (7) | E-audit |
| `tests/panelList.test.ts` | `superAgent.ts` (112) | E-mixed |
| `tests/prPage.test.ts` | `github.ts` (4); `github.ts` (5); `githubPrs.ts` (6); `app.ts` (7); `userAuth.ts` (10) | E-mixed |
| `tests/prRepoPattern.test.ts` | `app.ts` (3); `github.ts` (4); `github.ts` (5); `userAuth.ts` (6) | E-audit |
| `tests/processCore.test.ts` | `envHygiene.ts` (9); `checks.ts` (10); `errors.ts` (11); `processCore.ts` (12) | E-mixed |
| `tests/processTracker.test.ts` | `processTracker.ts` (5) | E-audit |
| `tests/projectLeads.test.ts` | `app.ts` (4); `errors.ts` (5); `userAuth.ts` (6); `remoteRoutes.ts` (7); `manager.ts` (8); `store.ts` (9); `superAgent.ts` (10); `agents/runner.ts` (11) | E-audit |
| `tests/projectLeadsRestart.test.ts` | `manager.ts` (5); `store.ts` (6); `superAgent.ts` (7) | E-audit |
| `tests/projectRefs.test.ts` | `errors.ts` (5); `projectRefs.ts` (6); `store.ts` (313); `manager.ts` (314) | E-audit |
| `tests/promptPrepOracle.test.ts` | `agents/describe.ts` (9); `errors.ts` (10) | E-reference |
| `tests/promptQueues.test.ts` | `manager.ts` (6); `promptQueues.ts` (7); `store.ts` (8) | E-audit |
| `tests/providerResources.test.ts` | `agents/scoped.ts` (3); `agents/runner.ts` (5); `config.ts` (6); `errors.ts` (7) | E-audit |
| `tests/pushGuard.test.ts` | `pushGuard.ts` (8) | E-audit |
| `tests/pushGuardRust.test.ts` | `pushGuard.ts` (7) | E-reference |
| `tests/quietHoursUserWork.test.ts` | `manager.ts` (5); `store.ts` (6); `superAgent.ts` (7); `wakeups.ts` (8) | E-audit |
| `tests/quietOffSwitch.test.ts` | `store.ts` (33); `store.ts` (52) | E-audit |
| `tests/refMentionsGolden.test.ts` | `refMentions.ts` (6); `store.ts` (7) | E-reference |
| `tests/refsGuidance.test.ts` | `agents/runner.ts` (6); `errors.ts` (7); `notesApi.ts` (8); `projectRefs.ts` (9); `refMentions.ts` (10); `store.ts` (11) | E-audit |
| `tests/refsWriterOracle.test.ts` | `projectRefs.ts` (7); `errors.ts` (8) | E-reference |
| `tests/remoteAccess.test.ts` | `remoteAccess.ts` (7); `remoteAccess.ts` (210) | E-audit |
| `tests/remoteAddress.test.ts` | `remoteAddress.ts` (4) | E-audit |
| `tests/remoteArchive.test.ts` | `hub.ts` (7); `remoteAccess.ts` (8); `remoteRoutes.ts` (9); `remoteServer.ts` (10); `terminals.ts` (11) | E-audit |
| `tests/remoteBrowserHelpers.ts` | `app.ts` (12); `browserBridge.ts` (13); `hub.ts` (14); `machineStore.ts` (15); `machines.ts` (16); `manager.ts` (17); `remoteAccess.ts` (18); `remoteServer.ts` (19); `store.ts` (20); `terminals.ts` (21); `userAuth.ts` (22) | E-audit |
| `tests/remoteBrowserProtocol.test.ts` | `browserBridge.ts` (4) | E-audit |
| `tests/remoteBrowserStream.test.ts` | `remoteRoutes.ts` (7); `userAuth.ts` (8) | E-audit |
| `tests/remoteBrowserTabs.test.ts` | `browserBridge.ts` (8); `hub.ts` (9); `remoteRoutes.ts` (10) | E-audit |
| `tests/remoteControl.test.ts` | `app.ts` (7); `hub.ts` (8); `manager.ts` (9); `remoteAccess.ts` (10); `remoteControl.ts` (11); `remoteServer.ts` (12); `store.ts` (13); `userAuth.ts` (14) | E-audit |
| `tests/remoteCoreReads.test.ts` | `app.ts` (8); `coreReads.ts` (9); `hub.ts` (10); `manager.ts` (11); `remoteAccess.ts` (12); `remoteServer.ts` (13); `store.ts` (14); `terminals.ts` (15); `userAuth.ts` (16) | E-audit |
| `tests/remoteCreate.test.ts` | `hub.ts` (11); `remoteAccess.ts` (12); `remoteFolders.ts` (13); `remoteServer.ts` (14); `terminals.ts` (15) | E-audit |
| `tests/remoteHardening.test.ts` | `hub.ts` (6); `manager.ts` (7); `remoteAccess.ts` (8); `remoteServer.ts` (9); `store.ts` (10); `terminals.ts` (11) | E-audit |
| `tests/remoteInternal.test.ts` | `app.ts` (10); `hub.ts` (11); `manager.ts` (12); `remoteAccess.ts` (13); `remoteServer.ts` (14); `store.ts` (15); `terminals.ts` (16); `userAuth.ts` (17); `rustSwitches.ts` (18) | E-audit |
| `tests/remoteMessaging.test.ts` | `hub.ts` (6); `machineStore.ts` (7); `machines.ts` (8); `manager.ts` (9); `pairedMail.ts` (10); `remoteAccess.ts` (11); `remoteRoutes.ts` (12); `remoteServer.ts` (13); `store.ts` (14); `terminals.ts` (15) | E-audit |
| `tests/remotePrsUsage.test.ts` | `hub.ts` (8); `remoteAccess.ts` (9); `remoteRoutes.ts` (10); `remoteServer.ts` (11); `terminals.ts` (12); `usage.ts` (13); `githubPrs.ts` (14) | E-audit |
| `tests/remoteRoutes.test.ts` | `app.ts` (5); `hub.ts` (6); `manager.ts` (7); `remoteAccess.ts` (8); `remoteControl.ts` (9); `remoteRoutes.ts` (10); `remoteServer.ts` (14); `store.ts` (15); `terminals.ts` (16); `userAuth.ts` (17); `machineStore.ts` (18); `machines.ts` (19) | E-audit |
| `tests/remoteServer.test.ts` | `hub.ts` (9); `manager.ts` (10); `remoteAccess.ts` (11); `remoteRoutes.ts` (12); `remoteServer.ts` (13); `store.ts` (14); `terminals.ts` (15); `userAuth.ts` (16) | E-audit |
| `tests/rename.test.ts` | `dataDir.ts` (5); `agents/describe.ts` (7); `comms/tools.ts` (10); `config.ts` (11); `userAuth.ts` (13); `app.ts` (216) | E-mixed |
| `tests/rendererErrors.test.ts` | `app.ts` (6); `userAuth.ts` (7) | E-mixed |
| `tests/reportLessons.test.ts` | `errors.ts` (4); `projectRefs.ts` (5) | E-audit |
| `tests/restartGrants.test.ts` | `restartSlot.ts` (3) | E-audit |
| `tests/restartSlot.test.ts` | `restartSlot.ts` (7) | E-audit |
| `tests/restartSlotCleanup.test.ts` | `restartSlot.ts` (5) | E-audit |
| `tests/restartSlotWiring.test.ts` | `manager.ts` (5); `restartSlot.ts` (6); `superAgent.ts` (7); `processCore.ts` (11) | E-audit |
| `tests/reviewMergeTools.test.ts` | `manager.ts` (7); `mergeIssue.ts` (8); `reviewSandbox.ts` (9); `superAgent.ts` (10); `processCore.ts` (14) | E-audit |
| `tests/reviewSandbox.test.ts` | `reviewSandbox.ts` (7) | E-audit |
| `tests/rolesEngineUsage.test.ts` | `comms/tools.ts` (5) | E-audit |
| `tests/rolesMerge.test.ts` | `comms/tools.ts` (5) | E-audit |
| `tests/routines.test.ts` | `app.ts` (7); `errors.ts` (8); `superAgent.ts` (9); `userAuth.ts` (11) | E-audit |
| `tests/runnerKeepQueue.test.ts` | `agents/antigravity.ts` (6); `agents/claude.ts` (7); `agents/codex.ts` (8); `agents/orcacode.ts` (9); `agents/runner.ts` (10) | E-audit |
| `tests/rustMachines.test.ts` | `machines.ts` (7); `rustMachines.ts` (8); `userAuth.ts` (9); `machineStore.ts` (10) | E-audit |
| `tests/rustMcp.test.ts` | `comms/tools.ts` (6) | E-reference |
| `tests/sendId.test.ts` | `app.ts` (5); `userAuth.ts` (6) | E-audit |
| `tests/sideAnswers.test.ts` | `config.ts` (7); `agents/claude.ts` (8); `agents/runner.ts` (9); `agents/scoped.ts` (10); `comms/mailbox.ts` (11); `config.ts` (12); `manager.ts` (13); `store.ts` (14); `superAgent.ts` (15) | E-audit |
| `tests/skills.test.ts` | `fileList.ts` (8); `skills.ts` (9) | E-audit |
| `tests/soakHarness.test.ts` | `store.ts` (47) | E-mixed |
| `tests/staleBuild.test.ts` | `buildStamp.ts` (9); `app.ts` (10); `hub.ts` (11); `manager.ts` (12); `store.ts` (13); `userAuth.ts` (17) | E-mixed |
| `tests/staleMail.test.ts` | `comms/mailbox.ts` (6); `comms/staleMail.ts` (7); `manager.ts` (8); `store.ts` (9); `superAgent.ts` (10) | E-audit |
| `tests/staleReviewEvents.test.ts` | `superAgent.ts` (6); `comms/staleReview.ts` (7) | E-audit |
| `tests/stallHistogram.test.ts` | `stallLog.ts` (5) | E-audit |
| `tests/stallLog.test.ts` | `stallLog.ts` (7) | E-audit |
| `tests/stallLogApp.test.ts` | `app.ts` (6); `hub.ts` (7); `manager.ts` (8); `stallLog.ts` (9); `store.ts` (10); `userAuth.ts` (11) | E-audit |
| `tests/storage.test.ts` | `storage.ts` (11); `storageCleanupRoutes.ts` (12); `storageRoutes.ts` (13) | E-audit |
| `tests/storageCleanup.test.ts` | `storageCleanup.ts` (10); `storageCleanupRoutes.ts` (11); `storageAppProtection.ts` (12) | E-audit |
| `tests/storeGolden.test.ts` | `store.ts` (6) | E-reference |
| `tests/storeSave.test.ts` | `store.ts` (5) | E-audit |
| `tests/superAgent.test.ts` | `agents/claude.ts` (8); `agents/codex.ts` (9); `agents/orcacode.ts` (10); `app.ts` (11); `dream.ts` (12); `errors.ts` (13); `superAgent.ts` (14); `userAuth.ts` (16) | E-mixed |
| `tests/superAutonomy.test.ts` | `agents/claude.ts` (7); `errors.ts` (8); `store.ts` (9); `superAgent.ts` (10); `pushGuard.ts` (14) | E-audit |
| `tests/superIssues.test.ts` | `app.ts` (7); `errors.ts` (8); `superAgent.ts` (9); `userAuth.ts` (12) | E-mixed |
| `tests/superPatch.test.ts` | `app.ts` (6); `hub.ts` (7); `manager.ts` (8); `remoteRoutes.ts` (9); `store.ts` (10); `userAuth.ts` (11) | E-audit |
| `tests/superPrompt.test.ts` | `agents/runner.ts` (5); `comms/tools.ts` (6); `superAgent.ts` (7) | E-audit |
| `tests/superStoreCache.test.ts` | `superAgent.ts` (5) | E-audit |
| `tests/terminals.test.ts` | `app.ts` (8); `hub.ts` (9); `manager.ts` (10); `store.ts` (11); `terminals.ts` (12); `userAuth.ts` (14) | E-audit |
| `tests/threadAnswers.test.ts` | `comms/threads.ts` (4) | E-audit |
| `tests/transcriptCache.test.ts` | `store.ts` (5) | E-audit |
| `tests/transcriptResume.test.ts` | `app.ts` (6); `hub.ts` (7); `manager.ts` (8); `store.ts` (9); `work.ts` (10); `userAuth.ts` (11) | E-mixed |
| `tests/turnStartIo.test.ts` | `pushGuard.ts` (5); `promptQueues.ts` (6) | E-audit |
| `tests/turnUsage.test.ts` | `agents/claude.ts` (8); `agents/codex.ts` (9); `agents/runner.ts` (10) | E-audit |
| `tests/untrustedText.test.ts` | `dream.ts` (5); `superAgent.ts` (6) | E-audit |
| `tests/usage.test.ts` | `app.ts` (7); `usage.ts` (8); `userAuth.ts` (10) | E-audit |
| `tests/usageContract.test.ts` | `contract.ts` (10); `usage.ts` (11) | E-audit |
| `tests/usageRust.test.ts` | `usage.ts` (10) | E-reference |
| `tests/userAuth.test.ts` | `app.ts` (6); `hub.ts` (7); `manager.ts` (8); `store.ts` (9); `userAuth.ts` (10) | E-mixed |
| `tests/userProfile.test.ts` | `agentHome.ts` (7); `agents/claude.ts` (8); `app.ts` (9); `dream.ts` (10); `errors.ts` (11); `userProfile.ts` (12); `userAuth.ts` (15) | E-mixed |
| `tests/userWorkWakeBudget.test.ts` | `superAgent.ts` (4) | E-audit |
| `tests/wakeCap.test.ts` | `store.ts` (5); `superAgent.ts` (6) | E-mixed |
| `tests/wakeToolGolden.test.ts` | `errors.ts` (5); `wakeTool.ts` (6) | E-reference |
| `tests/wakeups.test.ts` | `errors.ts` (3); `manager.ts` (4); `store.ts` (5); `superAgent.ts` (6); `wakeups.ts` (7) | E-audit |
| `tests/wakeupsClip.test.ts` | `wakeups.ts` (3) | E-audit |
| `tests/wakeupsGolden.test.ts` | `wakeups.ts` (7); `superTick.ts` (9); `wakeGate.ts` (10) | E-reference |
| `tests/walkthroughs.test.ts` | `walkthroughs.ts` (9) | E-audit |
| `tests/websocket.test.ts` | `app.ts` (8); `hub.ts` (9); `manager.ts` (10); `store.ts` (11); `userAuth.ts` (13) | E-audit |
| `tests/whereabouts.test.ts` | `whereabouts.ts` (3) | E-mixed |
| `tests/work.test.ts` | `app.ts` (7); `work.ts` (8); `userAuth.ts` (13) | E-audit |
| `tests/workGolden.test.ts` | `work.ts` (7) | E-reference |
| `tests/workGraphCalm.test.ts` | `work.ts` (6); `workOwners.ts` (7) | E-mixed |

### Historical demo generators

| Importer | Server targets (importer line) | Disposition |
| --- | --- | --- |
| `docs/demos/ACH-169/shots.mjs` | `usage.ts` (13) | F |
| `docs/demos/ACH-67/build/fixture.mts` | `store.ts` (8); `manager.ts` (9); `hub.ts` (10); `userAuth.ts` (11); `app.ts` (12); `usage.ts` (14); `envHygiene.ts` (15) | F |
| `docs/demos/ACH-77/build/fixture.mts` | `store.ts` (20); `manager.ts` (21); `hub.ts` (22); `userAuth.ts` (23); `app.ts` (24); `usage.ts` (26); `envHygiene.ts` (27) | F |
| `docs/demos/ACH-79/build/fixture.mts` | `store.ts` (25); `manager.ts` (26); `hub.ts` (27); `userAuth.ts` (28); `app.ts` (29); `usage.ts` (31); `envHygiene.ts` (32) | F |
| `docs/demos/ACH-82/build-a/fixture.mts` | `store.ts` (22); `manager.ts` (23); `hub.ts` (24); `userAuth.ts` (25); `app.ts` (26); `usage.ts` (28); `envHygiene.ts` (29) | F |

## Appendix B. Direct generic-helper callers with no direct server import

These 23 tests still load the TS manager through `tests/helpers.ts`. Keep their non-server assertions, split out the neutral helpers in slice D, and address source/oracle dependencies in slice E (packaging tests remain with I). This list is not an exhaustive transitive import graph; package-level `--import tests/isolate.ts` affects the whole suite.

- `tests/autonomy.test.ts`
- `tests/boardOverviewKeyboard.test.ts`
- `tests/bundleGuard.test.ts`
- `tests/composer.test.ts`
- `tests/contractCoreReport.test.ts`
- `tests/contractStandIns.test.ts`
- `tests/coreProtocol.test.ts`
- `tests/coreSidecar.test.ts`
- `tests/desktopChannelOracle.test.ts`
- `tests/devSigning.test.ts`
- `tests/heavyQueue.test.ts`
- `tests/installScript.test.ts`
- `tests/issuesFocus.test.ts`
- `tests/machinesOracle.test.ts`
- `tests/mentionIssues.test.ts`
- `tests/mentionMachines.test.ts`
- `tests/mentions.test.ts`
- `tests/notarize.test.ts`
- `tests/quickComposer.test.ts`
- `tests/remoteViewOracle.test.ts`
- `tests/restartDesktop.test.ts`
- `tests/sameProjectVisible.test.ts`
- `tests/superTabs.test.ts`
