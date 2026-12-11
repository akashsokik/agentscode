# ACH-449: desktop package without the TypeScript backend

The desktop build bundles Electron's imported helpers into `out/electron`, keeps its CommonJS
preload, and removes the old `out/server` and `out/shared` compiler output. The only production
Node packages are `electron-updater` and `ws`, plus their dependencies. The SDK, MCP SDK, PTY and
web-build packages remain development dependencies for source tests and the TypeScript oracle.
No dependency versions changed.

Electron still embeds Node for its main process. There is no separate Node server process or
TypeScript backend in this package; the three Rust executables provide the backend. Rust's
Claude host uses the installed CLI, so no Claude-worker fallback or bundled SDK binary remains.

`afterPack` rejects server output, standalone Node server executables, and retired packages
(including nested dependency copies) before signing. `verify-package` repeats that refusal and
checks the preload, web page, bridge dependency, updater feed, notices, hook, and all three Rust
binaries. The release smoke starts only the packaged core on a scratch home: Rust health must
answer, the upstream must be zero, and the packaged web page must load. It stops the process
and removes the scratch home afterwards (ALL-D20).

## Measured package size

Measured locally on macOS arm64, Electron 45.2.2, with ad-hoc signing. Values sum regular-file
bytes, excluding symlinks, inside the unpacked app; these are not download-size measurements.
The baseline is main `bb259f1a8e52170077bd68e7b73850e3c9cf71ca`, packaged with `--dir`.
The changed package includes ACH-506's core-only default and was packaged as the normal ZIP
so the updater feed was generated. Merging ACH-506's final main merge changed no source bytes.

| Payload | Baseline bytes | Changed bytes |
| --- | ---: | ---: |
| Whole app | 800,637,903 | 299,752,445 |
| Resources | 533,117,514 | 36,536,554 |
| Production node_modules | 496,735,893 | 2,251,632 |

The whole-app reduction is **500,885,458 bytes (62.56%)**. The new ZIP is 127,610,579 bytes;
its SHA-256 is `40f3a546b008dbb439d80ae7faa0ccc6e712aaf4478bb8ecc200e9c71d8471ef`.
No baseline ZIP was measured.

## Validation

All checks use `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`; heavy-job bookkeeping
uses a task-specific temporary directory. Release binaries were rebuilt with
`cargo build --release --workspace --bins` before contracts.

- Rust workspace: 706 passed, zero failed; clippy with `--workspace --all-targets -- -D warnings` passed.
- Typecheck passed; the final full npm run passed 2510/2510 with no skips.
- Actual macOS arm64 ZIP: updater feed, payload, binary architecture and ad-hoc signatures all passed.
- Actual packaged core: Rust health and packaged HTML passed, with upstream zero and no window.
- Restart arming/worker contracts: three passed with TS behind; two passed and one deliberate
  duplicate skipped with no TS server. The tests use scratch repositories and a failing build
  stand-in; no real app was rebuilt, swapped, or restarted.
- Verifier fixture matrix passed for macOS arm64/x64, Windows x64 and Linux x64. It rejects missing,
  wrong-platform and wrong-architecture binaries and injected server files/dependencies.
- Desktop bundler regression passed: imported helpers work, stale server/shared output disappears,
  the preload remains and the web build is preserved.
- Guard mutation caught: returning success from `retiredServerProblem` made the injected
  `out/server/index.js` regression fail; the original file was restored and compared byte for byte.
- The first unpacked-only package correctly failed on its absent updater feed; the normal ZIP
  build passed. The first full npm run had one obsolete package-layout assertion (2509/2510),
  updated to expect the deliberate server/shared exclusions.

**Pending:** the actual four-platform release workflow dry run requires a published ref. It is
not replaced by the fixture matrix. Per the SuperAgent's scope clarification, it follows the
user's push decision in ACH-479 and does not block this local implementation review. No push,
release publication, notarization, installed-app restart or visible window was performed.

## Reproduce

```sh
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export PODCODE_HEAVY_DIR=/tmp/ach449-checks/heavy
cargo build --release --workspace --bins --manifest-path rust/Cargo.toml
npm run build:desktop
node_modules/.bin/electron-builder --mac zip --arm64 --publish never -c.mac.identity=-
node scripts/release/verify-package.mjs darwin arm64
node scripts/release/smoke.mjs darwin
PODCODE_RUST_BIN=rust/target/release/podcode-core node scripts/contract-core-report.mjs \
  --core rust --no-ts-server --strict \
  tests/contract/restartArming.test.ts tests/contract/restartWorker.test.ts
```

For installed-app rollback, use a prior build that still includes the TypeScript backend.
Source-only rollback and contract controls remain available as described in [R11](R11.md).
