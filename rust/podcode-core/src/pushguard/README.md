# Push-guard compatibility reference (ACH-513 / R14-C)

The six adjacent templates are now the authoritative source for Rust's installed
guard. They retain their existing placeholder names and exact bytes. Normal
verification never imports the TS server or starts Node from Rust tests.

`reference.json` records the last checked TS baseline at its `sourceCommit`:
the six `pushGuardTemplates()` outputs and all 30 files written by
`installPushGuard()` from `server/pushGuard.ts`. Before capture, every TS template
was compared byte for byte with the committed Rust template. The installation
used the URL and real Git path stored in the reference. Capturing invoked only
the installer in a scratch directory: no Git push or live app API.

The reference stores SHA-256, byte length and installed POSIX mode. Only the
installation directory is replaced with `@@DIR@@`; the first line of `bin/git`
uses `@@SHELL@@` for the supported `/bin/sh` versus `/bin/dash` choice. All other
bytes, the hook set and the pre-push checksum are pinned. The existing
`.gitattributes` rule keeps embedded files under `rust/podcode-core/src/` on LF,
including Windows checkouts (ACH-N251).

Checks:

```sh
node scripts/push-guard-templates.ts
node --test rust/podcode-core/src/pushguard/reference.test.mjs
cargo test --locked --manifest-path rust/Cargo.toml -p podcode-core pushguard::tests
```

Rust checks template bytes on every platform and installation bytes/modes on
Unix. Installed-hook execution uses a stand-in Git: new branches/fast forwards
pass, overwrites/deletes and shim bypass flags fail. No provider, remote push,
real repository or backend is used. Existing one-use token, expiry, restoration
and Git-selection tests remain.

`--write` no longer regenerates files from the retired TS implementation. An
intentional guard change must update the corresponding compatibility evidence
in the same reviewed commit, with a rationale and behavior checks. Do not
regenerate the expected hashes merely to make a failure pass. The old top-level
Node test name/help text remains for R14-E's owner to update; its imported
`staleTemplates()` now runs this independent check.
