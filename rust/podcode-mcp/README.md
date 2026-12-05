# podcode-mcp (ACH-267)

Rust replacement for `server/comms/mcp.ts`, built with the official `rmcp` SDK. It is a stdio MCP server that proxies to the existing `/api/comms` contract. Build via `npm run build:mcp` (generates schemas from `server/comms/tools.ts` then runs Cargo). To enable for a run, set `families.mcp` to `"rust"` in `~/.podcode/rust.json`; absent or invalid settings and absent binary use the TypeScript server. `PODCODE_EXECUTIVE=1` enables executive tools; `PODCODE_EYES=1` enables reviewer/tester tools.

Validation: `npm run test:mcp-schema` compares generated metadata/schemas with the TypeScript registry. `npm run test:mcp-roundtrip` validates an MCP client/proxy round trip for each engine against an in-memory scratch manager and a loopback-only API server.
