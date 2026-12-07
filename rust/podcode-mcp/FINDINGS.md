# R8 Rust comms MCP

The Rust executable is an rmcp stdio server and a pure `/api/comms` proxy. `scripts/generate-rust-mcp-tools.mjs` takes the runtime TS registry's names, Zod input schemas, descriptions, annotations and execution hints and writes `tools.json`; this currently yields a 71-tool union (44 ordinary, 52 eyes, 67 executive; the registries overlap). The explicit schema equality script normalizes Zod's draft-2020-12 wrappers into the JSON-Schema draft-07 shape used by the MCP SDK and compares each metadata/schema field.

For each invocation, the proxy enforces the per-tool timeouts (10 s; 50 s for browser/GitHub/screenshot/agent creation; 330 s for `run_check`), bearer-authenticates to `/api/comms`, maps network/HTTP errors into an MCP tool result with `isError`, preserves JSON key order, splits `podcodeMidTurnMail`, applies TS-equivalent defaults and strips unknown fields before dispatch. The server exposes executive and eyes-only tools according to the same distinct ordinary, eyes and executive registries as TypeScript; the TypeScript manager remains authorization authority.

`rust.json` (`families.mcp`) selects Rust. Missing/invalid config or missing binary falls back to `server/comms/mcp.ts`. Packaged binaries ship in `Resources` via `extraResources` and are required by `verify-package.mjs`.

Validation commands:

- `node --import ./tests/isolate.ts scripts/generate-rust-mcp-tools.mjs`
- `node rust/podcode-mcp/scripts/schema-equality.mjs`
- `node --import ./tests/isolate.ts --test tests/rustMcp.test.ts`
- `cargo test --manifest-path rust/Cargo.toml -p podcode-mcp`
- `cargo clippy --manifest-path rust/Cargo.toml -p podcode-mcp -- -D warnings`
- `node rust/podcode-mcp/scripts/roundtrip-engines.mjs` (four isolated temporary HOME dirs, local mock endpoint)
