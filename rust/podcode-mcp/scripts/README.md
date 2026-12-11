# Independent MCP catalog (ACH-512 / R14-B)

`../tools.json` is the authoritative, editable contract for the Rust MCP server.
Edit tool descriptions, schemas, metadata and all four registration flags there.
There is no second catalog or TS registrar to update for production generation.
The retained `scripts/generate-rust-mcp-tools.mjs` command validates the contract
and writes it in deterministic name order; `--check` rejects noncanonical input.
Cargo's existing build script embeds that file.

The initial contract is byte-identical to the catalog generated from the four TS
registrations on main `4389bdb18be80f013d0505ce96c5252ea52bee67`: 71 tools,
44 ordinary, 52 eyes, 67 executive and 67 executiveEyes. ACH-512 reran the old
generator and confirmed an empty diff before removing that dependency. These
counts describe this baseline; reviewed additions can update the contract.

Run directly, without the TS-dependent `tests/isolate.ts` preload:

```sh
node scripts/generate-rust-mcp-tools.mjs --check
cargo build --release --locked --manifest-path rust/Cargo.toml -p podcode-mcp
node rust/podcode-mcp/scripts/schema-equality.mjs
node rust/podcode-mcp/scripts/roundtrip-engines.mjs
node --test rust/podcode-mcp/scripts/catalog.test.mjs
```

Checks default to the release binary, then debug, or use `PODCODE_MCP_BINARY`.
`schema-equality` compares the real binary's `tools/list` with every catalog
variant, including schemas and metadata. rmcp 3.12 omits `execution`; the check
normalizes only the protocol's [default forbidden task support](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks#tool-level-negotiation).
All other metadata/schema values must match.

`roundtrip-engines` uses config-shape fixtures transcribed from the Rust Claude,
Codex, OrcaCode and Antigravity adapters (`rust/engine-host/src/{claude,codex,orcacode,agy}.rs`).
Codex's fixture is the structured configuration represented by its TOML override.
It checks 16 profile/role combinations through the actual stdio binary, bearer
header, schema argument filtering, result and mid-turn mail. The backend is a
loopback HTTP fixture with no TS manager, live agents or provider access. Native
CLI argument builders remain covered by `cargo test -p engine-host`; these
profile checks do not launch provider CLIs or claim live-provider parity.

`catalog.test.mjs` copies just these scripts and the contract into a scratch tree
without `server/`, runs generation and both checks, and proves schema/registration
drift is rejected against the compiled binary. SDK dependencies are development
checks only. Package-script preload removal belongs to R14-D/I; this slice does
not edit `package.json`. Historical `../FINDINGS.md` records the original R8 checks.
