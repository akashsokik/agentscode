# R11e: dreams and agent files (ACH-274)

`podcode_core::dreams` is a library. This change does not register routes, start a
scheduler, select `core=rust`, or replace the TypeScript writer. R11/ACH-276 owns
that integration and its `target=rust` / `core=rust` contract gate.

## Ownership and host interfaces

- `homes` owns agent memory, soul, seen state, handoff and home paths. `profile`
  owns shared About you entries and proposals. `words` and `secrets` implement
  the existing deduplication, evidence and secret checks.
- `digest`, `apply`, `records`, `dream` and `dreamer` implement digest selection,
  model reply validation, evidence checks, rollback, records, statistics, gates,
  cancellation, proposal acceptance/rejection and guarded undo.
- `attachments` validates and stores the four image formats. `walkthroughs`
  captures all six step kinds and writes the saved tour and Markdown view.
- `archive` moves homes, repairs dirty/owned worktrees, and removes only clean
  external registrations that still point into the archived home. `produced`
  reads Git summaries, reports and walkthroughs without attributing shared
  checkout commits to the agent.

The integration supplies `Runtime` (milliseconds and UUIDs), a `dream::Model`,
and a `dreamer::Host` backed by the Store. The model adapter must use R10 with
the requesting agent's engine/account; there is no fallback to another account.
Dropping its future must cancel its child process. The dream timeout is five
minutes. The host's generation changes when an agent object is replaced or
removed, so a late model result cannot write to the replacement agent.

All synchronous home/profile mutations, including application, undo and soul
acceptance, run on one owner executor. They must not run concurrently with a
second TS writer. Model futures can yield, but application through recording
has no await point. Filesystem and Git services are synchronous and belong on
the host's blocking executor. Git implementations must use the application's
hardened runner; this module never starts Git or an engine itself.

Walkthrough callers provide validated request objects, a collision-resistant
id, and `Host::root_of` for the existing allowed-root policy. `Host::diff` and
`head` preserve the caller's Git context. Attachment names and agent child paths
are validated in the library. Public structs are library results, not an HTTP
schema: in particular `homes::Change` exposes `added` for every operation;
route adapters select the established TS response fields.

## Files and recovery

The generated TS fixtures check exact memory/profile Markdown, proposal JSON,
dream output files, walkthrough JSON/Markdown, and archive metadata. Memory and
shared profile replacements use `.tmp` plus rename. Walkthrough JSON is pretty
printed with a final newline, written in place. Archive metadata deliberately
keeps TS's lack of a final newline. Dream records remain JSON-lines.

The lock uses exclusive creation (`wx` / `create_new`), retains TS's ten-minute
stale limit, and is released on success, failure, explicit abort or future drop.
A guard will not remove a lock whose contents have changed. Undo requires both
the last changed dream and a matching memory hash; it removes only unchanged
profile entries created by that dream. Soul acceptance checks its source hash.
Archive cross-device fallback removes the source only after the copy succeeds;
symlinks are copied without traversing them.

Inputs use Rust UTF-8 strings. UTF-16 length limits, JS whitespace, ASCII regex
classes and JS number formatting are implemented explicitly. The UTF-16 prefix
helper uses replacement characters for a sliced lone surrogate, matching Node's
UTF-8 file writes; transport adapters that expose such a prefix directly as JSON
must preserve JS's escaped lone-surrogate representation. Date headings emitted
by these services are ISO timestamps; parsing accepts RFC3339 and date-only
headings, with invalid headings using epoch zero as in TS.

## Reproducible checks

Run from the repository root; generators import real TS modules and use a fresh
temporary directory, fixed clock/ids, fake model and fake Git. They never call a
provider or use live agent data. Omit `--check` to regenerate after an intentional
TS behavior change. `npm test` runs all five generators with `--check`; the
pattern generator also checks `common-words.txt` against both TS word sets.

```sh
node rust/podcode-core/testdata/dreams/secrets-oracle.mjs --check
node rust/podcode-core/testdata/dreams/dream-patterns.mjs --check
node --import ./tests/isolate.ts rust/podcode-core/testdata/dreams/prompt-oracle.mjs --check
node --import ./tests/isolate.ts rust/podcode-core/testdata/dreams/oracle.mjs --check
node --import ./tests/isolate.ts rust/podcode-core/testdata/dreams/services-oracle.mjs --check
cargo test --manifest-path rust/Cargo.toml -p podcode-core --lib dreams
```

The oracle cases cover mutation bytes and rejection/deduplication, all image
formats, walkthrough capture, archive metadata, digest cursors/limits, malformed
model replies, evidence-based application, soul proposals, rendered records,
statistics, Git attribution and cache refresh. Native regressions cover exclusive
locks, cancellation, timeout, hash-guarded undo, rollback, partial-copy failure,
worktree registration checks, path traversal and no-follow filesystem scans.
Actual engine calls and a switched application are integration evidence, not
claimed by these library tests.
