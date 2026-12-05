# Rust MCP spike findings (ACH-255)

## Contract mapping

`rmcp` provides stdio MCP lifecycle and tool registration. This implementation forwards invocations to `POST /api/comms`, preserving the TS server as authority for behavior and validation. Tool names and descriptions mirror `server/comms/tools.ts`; input models derive schemas through schemars. HTTP request shape is `{tool, args}` with bearer authentication.

## Differences / limitations

- **Auth tokens:** endpoint requires a live per-agent bearer token; process needs `PODCODE_TOKEN` and `PODCODE_TOOLS_URL`. It does not mint or refresh tokens.
- **Per-agent identity:** server identity derives exclusively from the token, never caller-supplied identity. The Rust process itself has no identity management.
- **Deferred tools:** this spike registers only three tools; it does not implement deferred discovery/registration of the rest of the TS surface. Unlike the TS SDK wrapper, it advertises `list_issues` to every client; the TS server remains the authority and may refuse calls by role.
- **Schema fidelity:** derived Rust schemas do not yet match all Zod metadata: enum constraints and detailed field descriptions are missing.

## Isolated proof status

Started a scratch server with `PORT=44321` and `PODCODE_HOME=/tmp/ach255-scratch`, signed into that isolated server, and created scratch agent `79d603d4-dcfb-4bd0-9af7-5e32a49e7ff0`. The app generates the tool token in manager memory when it starts the provider; it does not persist that credential in scratch state, so the external Rust process/Claude CLI round-trip was not completed. Test fallback is to wire the SDK client to the MCP server and compare with the scratch TS endpoint once a test-issued token is available.

## Binary size

Release binary: 6,649,536 bytes (6.34 MiB), macOS arm64, measured with `ls -l rust/spikes/mcp/target/release/podcode-mcp-spike`.
