# Rust MCP spike findings (ACH-255)

## Maps cleanly

`rmcp` provides stdio MCP lifecycle, tool registration, and schema transport. The proxy forwards `{tool,args}` over bearer-authenticated `POST /api/comms`, leaving the TS service authoritative. Tool descriptions and input schemas match the three TS tools, including JSON Schema draft-07, constraints, enums, and read-only annotations. It mirrors TS executive gating for `list_issues`; the TS server still enforces authorization. Successful calls preserve JSON key order and `podcodeMidTurnMail` is split into result and mail text blocks like TS. Transport errors are returned as tool errors, not JSON-RPC failures.

## Differences

- **Auth tokens:** requires a live per-agent `PODCODE_TOKEN`; it does not create or refresh tokens.
- **Per-agent identity:** supplied solely by bearer token and validated by TS. The Rust process has no identity model.
- **Deferred tools:** the spike statically registers only three tools; it doesn't implement the deferred broader TS tool catalog.

## Validation

The checked-in `scripts/probe-compare.mjs` harness creates an isolated in-memory manager and server on an ephemeral loopback port, obtains a scratch SuperAgent token from `RunnerContext.commsToken`, lists tools and calls `list_issues` through the Rust stdio server and TS MCP server. It verifies identical tool descriptions/schemas/annotations and byte-equal result text; it creates only an ephemeral fixture issue. Example: `node --import <repo>/tests/isolate.ts rust/spikes/mcp/scripts/probe-compare.mjs <binary>`. Claude CLI is not needed for this stdio MCP client test.

## Binary size

Release binary: 7,115,536 bytes (6.79 MiB), macOS arm64 (`cargo build --release --offline`).
