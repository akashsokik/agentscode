# Frozen contract references (ACH-517)

Source: `c9f073eb0e08b965146c1c8f142c1ab32cd9292d`, before R14-D.
Decisions: ACH-D205, ACH-D206, ALL-D20, ALL-D21, ALL-D23.

These fixtures replace live imports of the retired TypeScript backend. Existing
`golden/**`, dated `homes/**`, and `routes.json` are unchanged. No expected result
was recorded from Rust. The former home generator is archival, available through
`git show c9f073eb:tests/contract/homes/generate.ts`.

- `seeds.json`: the original `dreams.test.ts` dreamOnce fixture ran once with its
  fixed local model reply; the resulting `.dream*`, `dreams.*`, `history/`,
  `memory.md`, `soul.md` and `soul.proposed.*` bytes were captured. The original
  walkthrough seed ran once with the one-pixel PNG; its JSON, Markdown and image
  bytes are captured too. File bodies are base64, with no substitutions. The two
  memory entries were rendered by the original renderMemory at fixed whole-second
  times and fixed IDs. IDs/timestamps inside the dream and walkthrough are now
  fixed historical values; neither test depends on their wall-clock age.
- `formats.ts`: the original pure renderMemory/renderProfile functions are frozen
  references. Contract checks render the entries returned over HTTP and compare
  the complete Markdown bytes on disk, without parsing through production code.
- `work.json`: all 33 expected responses from the original WorkService oracle in
  `workChanges.test.ts`, captured while all four unchanged tests passed against
  Rust. Each records input, HTTP status, UTF-8 byte count and SHA-256 of the exact
  response string. Git identities/timestamps are pinned by the original fixture.
  Only the disposable run root (including its realpath spelling) becomes `<RUN>`;
  cleanup already normalised its two fixture roots to `<CHECKOUTS>`/`<FIXTURE>`.
  All 33 responses must be consumed in order. This retains the binary, symlink,
  odd-filename, 400 KB diff, 500-file cap, refusal and cleanup byte comparisons.
- `remote-routes.json`: the original REMOTE_ROUTES array, unchanged order. The
  Rust device test exercises every row and requires the Rust response marker.
- `../routesOracle.ts`: preserves its public helper names for remaining slice-E
  callers, but now validates the SHA-256 of the frozen route manifest rather than
  enumerating Express. `--write` refuses to overwrite compatibility evidence.
  The HTTP/auth contract sweeps exercise the manifest against the live Rust core.

The peer and merge-lock tests use two separate Rust processes. Lock contention
is checked in both directions, including unchanged refusal text, lock ownership,
release/retry and resulting main SHA. The provider protocol tests now reach Rust
through HTTP and its real engine host; provider executables remain local stubs.

The default target is Rust/core=rust/TS=none. Explicit target=ts and core=ts with
TS=behind remain only for the rollback gate until R14-J. The `inproc` target is
retired. `withoutServer.test.ts` copies the harness and neutral helpers into a
folder with no `server/`, imports them, starts Rust, and checks the Rust marker and
zero upstream. The lazy legacy `harness()` in `tests/helpers.ts` is for remaining
TS unit tests only; it is not imported or invoked by contracts and retires with E/J.

Review any reference change against the historical source and behaviour before
updating it. Do not re-record expected bytes from the implementation being checked.
