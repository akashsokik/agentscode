/** ACH-523: the TS-versus-Rust migration benchmark is archived.
 * Original harness: git show 7de228d0f37e3799864f60bbd9f2ea9f555b4276:tests/bench/storage.ts
 * Recorded baseline: docs/rust-migration (ACH-305 storage work).
 * Native scan benchmark: cargo build --manifest-path rust/Cargo.toml -p podcode-core --example storage_scan
 * Then invoke rust/target/debug/examples/storage_scan with a disposable source.json.
 * The old comparison requires the archived server/ tree; do not report native-only samples as TS parity.
 */
throw new Error('The TypeScript storage comparison is archived at 7de228d0; use the native storage_scan example for new measurements.');
