# Recorded compatibility protocol (ACH-514)

`reference.json` pins the comms instructions, engine tool-name notes, batch-over
prompt, remote writable fields and local-only routes, and conversation limits.
It was extracted from the TS declarations at the recorded commit; the source
SHA-256 values preserve provenance. Tests compare Rust values directly to this
data without opening or compiling TS source. Deliberate protocol changes require
review of both the manifest and the implementation.

Rust-core turns now require native `podcode-mcp`, beside the core or in the
source checkout's `rust/target/release`. Legacy MCP family settings do not select
Node; a missing binary is reported before a provider turn that needs comms.

Explicit `core=ts` / `server=behind` source rollback is retained until R14 slice J
as documented in `docs/rust-migration/R11.md`. Source discovery accepts the
retained Rust crate marker and restart script. The old TS restart marker is
accepted only for compatibility with pre-Rust source checkouts until slice J;
its contents are never read. Neither marker can substitute for the restart script.
