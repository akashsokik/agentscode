# ACH-524: Linux full-suite validation after ACH-520

Pinned source: `7fb5b4f8c6fbfce6af9800c56dc536952dfceff0` (the ACH-520 merge).
Source tree: `1b34ce3b4b2a7e718c28f3b1c88002c260ccab54`.

Overall validation failed: Clippy rejects a boolean guard, the intact-tree npm
run found one intermittent dreaming assertion, and Node checks still require
retained TS sources. Rust tests and Rust-only contracts pass in both trees.
This report records validation only; it contains no implementation fixes.

## Environment and scope

- Linux aarch64 in the dedicated `podcode-ach-524` container, image
  `podcode-ach-502-test:local` (`fd4e5d9bcbea`), with `--init`, four CPUs and 8 GiB RAM.
- Node 24.23.0, npm 11.21.3, Rust/Cargo 1.100.1, Git 2.39.5.
- `umask 022`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, no author or
  committer identity. Scratch homes only; no app window, live provider or push.
- One intact source tree and one copy with `server/` physically removed. Rust
  workspace sources were touched in the copied tree to force fresh crate
  compilation; dependency caches were reused. Source contents were unchanged.
- Contracts use `PODCODE_CONTRACT_TARGET=rust`, `PODCODE_CONTRACT_CORE=rust` and
  `PODCODE_CONTRACT_TS_SERVER=none` in both trees. These settings are cleared for
  the final npm runs, whose cases choose their own target.

## Results

| Check | `server/` present | `server/` removed |
| --- | --- | --- |
| Rust workspace tests | 714 pass, 0 fail, 0 ignored | 714 pass, 0 fail, 0 ignored; fresh crate compilation |
| Clippy, all targets, `-D warnings` | Fail: `needless_bool` | Same failure |
| Release workspace binaries | Pass | Pass; fresh crate compilation |
| npm typecheck | Pass | Fail: 1,954 diagnostics across 194 files |
| npm test, clean environment | 2,471 pass, 1 fail, 53 skip; 2,525 total | 909 pass, 214 fail, 43 skip; 1,166 observed tests |
| Rust-only contracts | 210 pass, 0 fail, 9 skip | 210 pass, 0 fail, 9 skip; freshly rebuilt binaries |

Each contract run has 46 passing files and 2 wholly skipped files
(`restartArming.test.ts` and `restartWorker.test.ts`, platform-specific), with
zero unported routes or TS requests. The nine skipped cases also include skips
within passing files. The lower no-server npm test count reflects files failing
to load before their individual cases are collected.

No cancellation or timeout occurred in the final runs. The original npm and
cached copied-tree checks are retained in the logs but superseded below.

## Confirmed findings

1. Warnings-denied Clippy fails at `rust/podcode-core/src/families/files.rs:78`
   (`clippy::needless_bool`) with Clippy 1.100.1. It reproduces in both trees.
   Tracked separately as ACH-525; no fix is part of ACH-524.
2. Without `server/`, typecheck reports 1,954 diagnostics across 194 files,
   including 652 missing-module diagnostics and their resulting type errors.
   For example, `tests/agentArchive.test.ts:6` imports the removed
   `server/agentArchive.ts`; `scripts/rust-soak/home.ts:204` imports
   `server/store.ts`. The remaining TS test/tooling consumers are tracked by
   ACH-522/523 and the final R14 retirement step; per the SuperAgent, these are
   recorded here rather than duplicated as new issues. The final no-server npm
   run reproduces 214 failures: 178 failed file loads, 25 missing `server/store.ts`
   imports, and 11 further imports, source-file reads or explicit TS startup
   attempts. Full case names and diagnostics are in `absent-npm-failures.json`.
3. `tests/dreaming.test.ts:882`, "a new session after three turns starts a dream;
   the toggle turns dreaming off", fails at line 933:
   `report.dreamingOff.sessions` is `2`, expected `1`. The clean full run fails
   once; three name-filtered reruns in the same container all pass. This remains
   a recorded intermittent failure, not a pass. A separate issue was requested
   from the SuperAgent with the full diagnostic; no fix is part of this report.

## Evidence and reproduction

Evidence root on the host: `/tmp/ach-524-checks/`. The source bundle and runner
scripts are retained there. `results.json`, `followup-results.json`, and
`summary.json` record commands, exit codes, counts and timings; individual logs
retain diagnostics. Final evidence:

- Rust: `present-cargo-test.log`, `absent-cargo-test-fresh.log`.
- Lint: `present-clippy-control.log`, `present-clippy-retry.log`, `absent-clippy.log`.
- Builds: `present-release-build.log`, `absent-release-fresh.log`.
- Node: `present-typecheck.log`, `absent-typecheck.log`, `present-npm-clean.log`,
  `absent-npm-clean.log`, `absent-npm-failures.json`.
- Contracts: `present-contracts.json`, `absent-contracts-fresh.json` and their
  matching `.log` reports.
- Dream reproduction: `dream-repro.json` and `dream-repro-{1,2,3}.tap`.
- `manifest.json` pins the source tree and SHA-256 hashes of the local source
  bundle and runner scripts.

Source trees inside the container are
`/tmp/ach-524-linux-present` and `/tmp/ach-524-linux-absent`.

Commands run in each tree:

```sh
cargo test --locked --workspace --manifest-path rust/Cargo.toml
cargo clippy --locked --workspace --all-targets --manifest-path rust/Cargo.toml -- -D warnings
cargo build --release --locked --workspace --bins --manifest-path rust/Cargo.toml
npm run typecheck
npm test
PODCODE_CONTRACT_TARGET=rust PODCODE_CONTRACT_CORE=rust PODCODE_CONTRACT_TS_SERVER=none \
  node scripts/contract-core-report.mjs --core rust --no-ts-server --strict --timeout-ms 90000 --json report.json
```

The image initially lacked Clippy; it was installed and the check rerun. The
initial npm run incorrectly inherited contract settings, causing three target
configuration errors. Final npm results use the corrected environment; those
initial errors are setup errors, not product findings. Initial cached results
for the copied Rust tree are superseded by fresh crate and binary checks.
