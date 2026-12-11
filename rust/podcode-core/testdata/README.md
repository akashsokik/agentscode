# Frozen reference recordings (ACH-515)

The JSON and text recordings in `fixtures/` and `testdata/` are the reviewed
TypeScript reference for the Rust migration. They are frozen at the commit named
in `frozen.json`; ACH-515 does not regenerate or change their bytes. The six
embedded instruction and dream data files under `src/` are pinned there too.

`frozen.json` records each file's SHA-256 and last-changing commit, plus each
retired generator's original path, Git blob and SHA-256. The reference commit
retains the original generator, comments, inputs and complete TS dependency tree.
For example, recover a generator for historical inspection with:

```sh
git show 4843c102cdd98770b03c882347d0b5c16af7c0aa:rust/podcode-core/testdata/dreams/oracle.mjs
```

Ordinary verification is read-only and needs only Node built-ins:

```sh
node rust/podcode-core/testdata/frozen.mjs --check
node --test rust/podcode-core/testdata/frozen.test.mjs
cargo test --locked --workspace --manifest-path rust/Cargo.toml
```

The old generator entry points now check the frozen records; they neither import
nor read production TS, start servers, or recreate the reference. `--check` and
no arguments both verify; write flags and `PODCODE_WRITE_GOLDEN=1` are rejected.
The imported `fixtures/remote-store/oracle.ts` adapter returns verified recorded
JSON for the existing npm caller. These checks prove recording integrity, **not
equivalence with today's TypeScript**. Cargo's replay tests execute Rust against
the recorded inputs and expected outputs, and remain the behavioral check.

The corresponding top-level `tests/*Oracle.test.ts` callers now describe
frozen-record integrity and assert the verifier's output. Their TS test
infrastructure remains owned by retirement slice E.

The pure JavaScript `localtime/oracle.mjs` still compares Node's Date/ICU behavior
with its recording. `machines/scenarios.mjs` and `merge_issue/cargo-fixture.mjs`
remain standalone data/test helpers. They do not depend on production TS.

To change a record deliberately, review the behavior change and Rust replay
together, update only the affected bytes and hashes, and record the new evidence
and provenance. Do not refresh all hashes to silence a failure. There is no
automatic re-record command. Historical regeneration, if needed for an audit,
belongs in an isolated checkout of the reference commit using scratch homes;
it is never part of ordinary verification after TS retirement.

## Narrow caller changes handed to slice E

- `tests/coreRoutesOracle.test.ts`
- `tests/desktopChannelOracle.test.ts`
- `tests/dreamsOracle.test.ts`
- `tests/instructionsOracle.test.ts`
- `tests/issueLinksOracle.test.ts`
- `tests/issueMergeOracle.test.ts`
- `tests/leadsOracle.test.ts`
- `tests/machinesOracle.test.ts`
- `tests/mergeClosesOracle.test.ts`
- `tests/mergeIssueOracle.test.ts`
- `tests/remoteAdminOracle.test.ts`
- `tests/remoteEdgeOracle.test.ts`
- `tests/remoteRoutesOracle.test.ts`
- `tests/remoteStoreOracle.test.ts`
- `tests/remoteViewOracle.test.ts`
- `tests/restartArmingOracle.test.ts`
- `tests/restartSlotOracle.test.ts`
- `tests/reviewSandboxOracle.test.ts`
- `tests/runCheckOracle.test.ts`
- `tests/runCheckToolOracle.test.ts`
- `tests/sandboxToolOracle.test.ts`
- `tests/storageCleanupOracle.test.ts`
- `tests/storageProtectionOracle.test.ts`
- `tests/superstoreOracle.test.ts`
- `tests/superwatchOracle.test.ts`
- `tests/turnsOracle.test.ts`
- `tests/userWorkOracle.test.ts`
- `tests/workWriterOracle.test.ts`
