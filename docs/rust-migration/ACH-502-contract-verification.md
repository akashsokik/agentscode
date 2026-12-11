# ACH-502: contract verification before the Rust-default merge

The submitted ACH-350 tree is covered by a full matrix plus passing rechecks of its only changed suite.
The original Linux runs found the now-corrected Node 24 fixture failure; those failures remain recorded.

This verification tests an **uncommitted trial merge**. It changes no runtime implementation
and does not merge ACH-350 into main (ACH-D205, ACH-D206).

## Pinned inputs

- Local main: `ac63aa804e2e4d51fe1c1f80ba37339a17cb748d` (includes ACH-500 and ACH-501).
- ACH-350 input: `19a17f28f1fb1cfbdb6f71c485a4df31ad6ab1a3`.
- Tested tree: `66660d8d3c60655efde7bb19c0b37fe9ac343f55`.
- ACH-350 merge tip `316c946adb49b32526d6326cf0e5d5385f6c5445` has that same tree.
- Trial merge remained uncommitted on both platforms. The evidence branch contains only this report and its result artifacts.

## Environment and method

| Platform | Node | Rust | Isolation |
| --- | --- | --- | --- |
| macOS 26.7.2, arm64 | 26.8.1 | 1.98.1 | Dedicated `/tmp` trial worktree and per-mode scratch temp directory |
| Linux, aarch64 | 24.23.0 | 1.100.1 | Local Docker container, cached Debian bookworm Rust/Node images, `--init`, `umask 022` (ACH-N249) |

Each platform completed `cargo build --release --workspace --bins` before the contract runs.
`GIT_CONFIG_GLOBAL` points at an empty file, Git system configuration is disabled, and no real
Git identity is supplied. Each test uses the harness's synthetic homes and engine stubs. No live
PodCode home is mounted into Docker, no UI window is opened, and no push or deployment occurs.

The whole suite runs with `target=rust, core=rust`, once with TS behind and once with
`PODCODE_CONTRACT_TS_SERVER=none`. Results use the repository's `scripts/contract-core-report.mjs`
with `--strict`; JSON retains each failing test's message. `homes.test.ts` and `homesCore.test.ts`
are included in every full run for the recorded-home boot, read, byte and rollback comparisons.
The no-TS mode explicitly skips rollback to the absent TS server (ACH-485).

The two platforms intentionally record their installed toolchain versions. Linux evidence is
from the arm64 container, not an x86 GitHub-hosted runner.

## Results

The macOS full suites passed. Linux results and their cause are recorded below; a failed
fixture is not counted as a pass. The Node 24 sandbox fixture failure was filed as **ACH-504** and then folded into
Ada's ACH-350 correction below.

| Platform | TS server | Passed | Failed | Skipped | Cancelled | Files |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| macOS | behind | 224 | 0 | 2 | 0 | 47 |
| macOS | none | 211 | 0 | 7 | 0 | 47 |
| Linux | behind | 219 | 2 | 5 | 0 | 47 |
| Linux | none | 207 | 2 | 9 | 0 | 47 |

Neither no-TS report records a request reaching the absent TypeScript server or an unported route.
The Linux totals are from the corrected checkout path and still retain the original Node 24 failures.

### Linux diagnosis

The initial Linux checkout was `/work`. The contract normaliser substitutes literal repository
paths without a path boundary (`tests/contract/normalise.ts`), so it changed `/workspace` inside
fixture prompt text into `$REPOspace`. Initial runs therefore failed the recorded homes: 32 home
checks with TS behind and 24 without it. The full Linux matrix was rerun from the unique path
`/tmp/ach-502-linux-source` with the **same source tree** after rebuilding all release binaries.
The initial failure JSON is retained as evidence, rather than overwritten. This normaliser defect
was filed as **ACH-505**; it does not block ACH-350 because the unchanged unique-root run passes
the recorded-home comparisons on both platforms.

Two other initial failures were both in `reviewSandboxTool.test.ts`. Its scratch project writes
`node --test tests/` as its suite command. Node 24.23.0 reports `MODULE_NOT_FOUND` for that directory;
Node 26.8.1 on macOS accepts it. A standalone one-test fixture on Node 24 reproduces exit 1 for the
directory argument and exit 0 when passed `tests/fixture.test.mjs` explicitly. Both the sandbox
check and the pinned merge check invoke this same fixture script. A TypeScript control run on Linux failed both cases with the same missing-module error,
confirming this is shared fixture behavior rather than a Rust-only failure. No production code
or golden expectation was changed for this verification.

### Recorded homes

All four synthetic eras (`2026-11-09`, `2026-11-12`, `2026-12-01`, `2026-12-05`) were compared
against their committed expectations; all active comparisons passed on the unique-root runs.

| Platform | TS server | homes.test.ts | homesCore.test.ts |
| --- | --- | --- | --- |
| macOS | behind | 4 passed | 44 passed |
| macOS | none | 4 passed | 32 passed, 4 rollback stages skipped |
| Linux | behind | 4 passed | 44 passed |
| Linux | none | 4 passed | 32 passed, 4 rollback stages skipped |

### Expected skips

All Rust-core modes skip the TypeScript-only machines and remote-family-off cases. Linux also
skips three macOS-only native restart checks. No-TS mode skips each of the four recorded-home
rollback stages; on macOS it additionally skips the duplicate restart scenario whose TypeScript
endpoint is already occupied by the no-TS stand-in. Boot and round comparisons still run.

## Reproduction and retained evidence

The [matrix script](ach-502-results/run-matrix.sh) sets the empty Git configuration, isolated
temporary directories, Rust target/core and per-mode server switch, then runs:

```sh
cargo build --release --workspace --bins --manifest-path rust/Cargo.toml
node scripts/contract-core-report.mjs --core rust --strict --json RESULT.json
node scripts/contract-core-report.mjs --core rust --strict --no-ts-server --json RESULT.json
```

The per-file JSON artifacts retain failures, skip counts and route ownership observations.
Build logs and environment files record both input commits and the tested tree. The recorded
home fixtures are the committed R11-9 synthetic snapshots; no golden was regenerated and no live
home was read.

## Submitted-tree delta

Ada's later ACH-350 tip is `fac7ce067b3833705d6d738f97dc2f5e82816419`, tree
`eb95a729149f605274f7e41a2c24228eacf9c2ea`. A tree diff against the original input has exactly
one changed line: the two scratch suite scripts in `tests/contract/reviewSandboxTool.test.ts`
now name `tests/fixture.test.mjs` explicitly. ACH-504 was canceled as folded into this change.

Per the SuperAgent's instruction to rerun only suites touched by a changed submission, the
trial merge was replaced with this input and all release binaries were built again. Only
`reviewSandboxTool.test.ts` is rechecked on each platform in each mode. The full-suite evidence
above remains tied to tree `66660d8d`; it is not relabeled as a fresh full run of the newer tree.

An initial restricted macOS invocation of the affected-suite recheck was denied permission to
bind its scratch engine control socket (`listen EPERM`). Its two JSON artifacts are retained as
`macos-restricted-*`; the subsequent rerun had the required local-socket permission. This is an
execution-environment refusal, not a source-tree regression.

### Recheck results at `fac7ce06` / tree `eb95a729`

| Platform | TS server | reviewSandboxTool passed | Failed | Skipped |
| --- | --- | ---: | ---: | ---: |
| macOS | behind | 2 | 0 | 0 |
| macOS | none | 2 | 0 | 0 |
| Linux | behind | 2 | 0 | 0 |
| Linux | none | 2 | 0 | 0 |

Combining the unchanged suites with these rechecks gives coverage of 224 passes / 2 skips and
211 passes / 7 skips on macOS, and 221 passes / 5 skips and 209 passes / 9 skips on Linux
(behind / none respectively), with zero remaining failures in the covered submitted tree.
These are combined results, not four new full-suite runs.

The [machine-readable summary](ach-502-results/summary.json) records the full and targeted run
scopes, exact trees, timestamps, exit codes, counts and SHA-256 hashes of the result files.
Full reports: [macOS behind](ach-502-results/macos-behind.json),
[macOS none](ach-502-results/macos-none.json), [Linux behind](ach-502-results/linux-behind.json),
[Linux none](ach-502-results/linux-none.json). Targeted rechecks:
[macOS behind](ach-502-results/macos-corrected-behind.json),
[macOS none](ach-502-results/macos-corrected-none.json),
[Linux behind](ach-502-results/linux-corrected-behind.json),
[Linux none](ach-502-results/linux-corrected-none.json).

Verification housekeeping: all commands finished; the owned Linux container was stopped and
no process using this task's macOS release binaries remained. No trial merge was committed.
Only evidence files are submitted for review.
