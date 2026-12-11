# Rust scratch workload tools (ACH-518)

Build the native workspace with `cargo build --release --locked --workspace --bins --manifest-path rust/Cargo.toml`.
`run.ts` and `opbench.ts` now default to and require Rust core, with no TS server behind it. They use
local stand-in providers and disposable homes; no windows or real provider turns are started.

```sh
node scripts/rust-soak/run.ts --minutes 10 --scale 0.01
node scripts/rust-soak/opbench.ts --n 3 --scale 0.01 --ops state,reconnect
```

`home.ts` seeds projects/agents/channels/issues through Rust HTTP, stops the child, then writes neutral
synthetic message/transcript JSON directly. New default caches use `podcode-soak-home-rust-v1-*` and
manifest `generator: rust-v1`; old cache folders and results are untouched. `seedSoakHome` can still read
older neutral templates. Every run records source HEAD and the selected native binary hash.

`compare.ts` continues to read historic TS-vs-Rust measurements. Results in `docs/rust-migration/R11-soak.md`
and other stored benchmark evidence are unchanged; reusing the comparator does not rerun the TS server.
The old TS modes and `scripts/{entries,reconnect,transcripts-memory}-bench.mjs` are archival. Their stubs
name source `46f34e57`; reproduce them only from that historical checkout. No archived result is renamed
as a Rust result. `scripts/stall-repro` measured Node's event loop and is archival for the same reason.

Validation: `node --test scripts/capture-kit/rustTooling.test.ts` checks the current tools from a copied
source tree with `server/` absent. The tiny test workload is a compatibility check, not a benchmark.
