# ACH-305: native storage scans

The `storage` family handles read-only `GET`/`HEAD /api/storage` and `POST /api/storage/refresh`. It remains off by default, following ACH-D205/206. Enable only `families.storage: "rust"` in a test data folder's `rust.json` to exercise it. Cleanup, backup deletion, candidates and reveal remain with TypeScript (ACH-D90).

The scanner matches allocated blocks, category attribution, nested worktrees, hardlinks, child symlinks and error status. It canonicalizes the configured data root once, streams directory entries, and remembers inode identities only for directories and multiply linked files. TypeScript supplies avatar colors and locale-dependent name ordering. Non-Unix filesystems, invalid UTF-8 paths and accounting outside JavaScript's safe integer range fall back to TypeScript.

## Live metadata and cache invalidation

`GET /api/internal/storage/source` supplies live scan inputs and an opaque generation composed of the TypeScript server instance plus its cleanup counter. The route is local only and requires the explicit desktop run key. Agent tokens, cookies, browser-session keys and foreign Host values cannot read it. The core obtains the same key through `Context::bridge_key()`; this is a narrow bridge until a distinct internal credential replaces that accessor.

Rust keeps one scan in flight, including after a client disconnects. Requests coalesce, snapshots expire after 60 seconds, and forced reads bypass the cache. Every request checks the TypeScript generation, including cache hits, and checks it again after scanning. A changed generation discards the result and triggers a fresh scan. Missing, failed or unreadable bridge metadata returns ownership to TypeScript. Unsupported bodies and request guards also fall back; cleanup never runs in Rust.

## Verification

`tests/contract/storage.test.ts` covers all four recorded home eras, compares Rust and TypeScript on the same filesystem, and verifies refresh/cache behavior, links, attribution, the internal route's credential boundary, malformed refresh requests and cleanup during an active scan. The Rust tests include deterministic scan/cache barriers and metadata-failure fallback after a cached result. All fixtures live in temporary directories; cleanup tests submit an empty selection and reveal tests use a missing agent.

Run the focused contract file with `PODCODE_CONTRACT_TARGET=inproc`, `ts` and `rust` using the standard contract runner. Rust mode needs a freshly built `podcode-core`; full workspace and TypeScript checks use the shared heavy queue.

## Benchmark

Read-only scanner parity and measurement on a synthetic 100,000-file home. Both implementations returned identical status, errors, per-agent categories, shared categories and total allocated bytes on every sample.

| Scanner | Median scan ms | Median peak process RSS MiB |
| --- | ---: | ---: |
| ts | 1998.91 | 112.03 |
| rust | 378.40 | 2.61 |

Rust was 5.28 times faster by median scan time. Peak process RSS was 42.93 times lower, including each runtime; this is not a measurement of incremental server memory.

Five fresh processes per implementation, alternating order, macOS, Node v26.8.1, Rust debug profile. Filesystem cache was warm after fixture creation; no HTTP or application-server work is included. The machine was also running other agents, so individual timings vary.

Reproduce:

```sh
cargo build --offline --manifest-path rust/Cargo.toml -p podcode-core --example storage_scan
node tests/bench/storage.ts 100000 5
```

Raw measured scan times (ms):

ts: 5652.99, 1998.91, 1455.75, 1513.56, 7134.99
rust: 667.45, 538.20, 344.26, 342.24, 378.40
