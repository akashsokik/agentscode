# ACH-252 cross-check of /tmp/ach252/research.md (Kai, one pass, read-only)

Repo checked: agent-comms-harness main (node_modules as installed). Registry data: crates.io API, read 2026-12-05.
Verdicts: CONFIRMED, WRONG or UNVERIFIED.

## 1. Engine SDKs: what the code really does (primary source: this repo)

| Claim in research.md | Verdict | Evidence |
|---|---|---|
| The Claude Agent SDK spawns the `claude` CLI and speaks stream-json over stdio | CONFIRMED | node_modules/@anthropic-ai/claude-agent-sdk 0.3.318, sdk.mjs: `let q=["--output-format","stream-json","--verbose","--input-format","stream-json"]`, then spawn via `child_process` with `stdio:["pipe","pipe","pipe"], windowsHide:!0`. Our runner passes `pathToClaudeCodeExecutable: this.ctx.binPath` (server/agents/claude.ts:565). |
| The binary comes from the user's install | PARTLY WRONG (omission) | The SDK also ships its own native `claude` in a platform package (node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude), used when no path is given. A Rust port must pick a binary itself and track the SDK's control messages (permissions, interrupts, MCP config), not just the flags. |
| Flags include `-p` | WRONG (minor) | The SDK's args are the list above with no `-p`. The prompt goes over stdin as stream-json. |
| "Default max buffer 1 MB, larger frames end the stream" | UNVERIFIED | It cites the community Elixir and Go SDK docs, not the Anthropic SDK. I didn't find that limit in sdk.mjs on this pass. |
| Codex: we'd use `app-server` JSON-RPC | WRONG for our code | server/agents/codex.ts:83-95 spawns the `codex` binary (`spawn(this.ctx.binPath, args)`, :210) with `exec --json ... -` and `exec resume <thread> --json ... -`. That's one-shot JSONL per turn, not app-server and not an SDK. app-server would be a new integration, not a port. |
| OrcaCode: "no public research; assume Codex-like or Node-only" | WRONG (it's knowable from our code) | server/agents/orcacode.ts:62 and :278 spawn the `orcacode` binary with `--json --prompt-file <file> --max-steps N` plus `--approvals stdio` for ask and read-only (:33-34). That's JSONL out, with approvals over stdin. It's a plain CLI; no Node SDK is involved. |
| Antigravity | MISSING from research | server/agents/antigravity.ts:103, :339 spawns `agy acp` (`--sandbox` for read-only): JSON-RPC 2.0 over stdio (ACP), one process per turn. That's plain JSON-RPC, so Rust can drive it directly. |

Consequence for the plan: only Claude depends on a Node library (the SDK's control protocol). Codex, OrcaCode and agy are plain CLIs speaking JSONL or JSON-RPC, so a Rust sidecar can spawn them directly. "A Node engine worker for Claude SDK and Codex compatibility" is right for Claude and unnecessary for the other three.

## 2. Crates named (crates.io API)

| Crate | Latest | Last release | Downloads (recent) | Verdict |
|---|---|---|---|---|
| codex-codes | 0.169.22 | 2026-12-05 | 44.6k (27k) | EXISTS, active, small. The research says "tested on Codex 0.172-0.173", which doesn't match the crate version; UNVERIFIED. Not needed if we keep `exec --json`. |
| codexwire | 0.1.2 | 2026-11-07 (created the same day) | 43 | TOY-SIZED. A one-month-old app-server client with 43 downloads. Don't build on it. |
| command-group | 5.0.1 | 2023-11-18 | 8.8M | WRONG RECOMMENDATION. Its README says: "The successor of command-group is process-wrap. No further work will be done on command-group." The research calls it "mature, battle-tested" and recommends it. |
| process-wrap | 11.0.0 | 2026-11-24 | 31.9M (19.1M) | CONFIRMED and maintained (watchexec), covering POSIX groups and Windows Job Objects. Use this instead of command-group. |
| processkit | 3.3.4 | 2026-08-22 (created 2026-05) | 78k | Exists but young, a single maintainer. Not needed beside process-wrap. |
| portable-pty | 0.9.0 | 2025-02-11 | 34.7M (20.5M) | CONFIRMED (WezTerm). It works but releases are infrequent (last Feb 2025). The threading caveat is fair. |
| notify | 9.0.0 | 2026-11-21 | 217M (68M) | CONFIRMED and maintained. Note it's at major 9; check the API against current docs.rs, not older guides. |
| rmcp | 3.12.1 | 2026-12-02 | 59.7M (35.1M) | EXISTS; see section 3. |

## 3. rmcp

| Claim | Verdict | Evidence |
|---|---|---|
| Official modelcontextprotocol/rust-sdk | CONFIRMED | The crates.io repository field is https://github.com/modelcontextprotocol/rust-sdk/ |
| "version 0.12.0 as of this research" | WRONG | The latest is 3.12.1 (2026-12-02). Pin against 3.x docs. |
| Supports stdio and streamable HTTP servers today | CONFIRMED | The 3.12.1 features include `server`, `transport-io` (stdio), `transport-async-rw`, `transport-child-process`, `transport-streamable-http-server`, `transport-streamable-http-server-session` and `server-side-http`, plus streamable-HTTP client features. |

## 4. electron-builder: a nested native binary in extraResources (electron.build docs)

| Claim | Verdict | Evidence |
|---|---|---|
| The config `mac.extraResources: [{ from: ..., to: Resources/bin/podcode-server }]` | WRONG | electron.build/docs/contents: extraResources are copied into "the resources directory (Contents/Resources for MacOS, resources for Linux and Windows)". So `to: Resources/bin/...` lands in Contents/Resources/Resources/bin and won't match the runtime path `process.resourcesPath/bin`. It should be `to: bin/podcode-server` on every platform. |
| electron-builder signs and notarizes nested binaries with hardenedRuntime | CONFIRMED, with a caveat | electron.build/docs/mac: in v27 every signing option (identity, entitlements, hardenedRuntime, binaries, timestamp, ...) lives under `mac.sign`. Nested files get default.darwin.plist entitlements, and `mac.sign.binaries` lists extra binaries to sign explicitly. electron.build/docs/features/code-signing/notarization: notarization fails unless every binary inside the bundle is signed, which happens "with ... bundled binaries", so sign them before the distributable is made. Plan: put the sidecar under `mac.sign.binaries` (or rely on osx-sign's walk), and verify with `codesign -dv --verbose=4` and `spctl` in CI. The research's manual `codesign` step before packing is unnecessary and gets re-signed anyway. |
| "If the Rust binary needs network access, add com.apple.security.network.client" | WRONG for us | That's an App Sandbox entitlement. PodCode isn't sandboxed (hardened runtime only), so a hardened-runtime binary needs no entitlement to open sockets. Adding it does nothing, and the advice implies sandboxing. |
| The research's own options are pre-v27 style | Note | It doesn't mention `mac.sign.*`. Check our electron-builder major before copying any snippet. |

## 5. Weak sources that carry a recommendation, with primary replacements

| Weak citation | Carries | Primary source instead |
|---|---|---|
| dev.to NAPI-RS guide; Utah Rust-IPC PDF (2021 OS paper, not Node IPC) | The IPC cost and napi-vs-sidecar figures (50-200 µs) | Measure it ourselves (Lux's part 2); napi.rs docs for N-API. |
| claude-agent-sdk.readthedocs.io (a community Elixir SDK), Roasbeef claude-agent-sdk-go docs | The Claude protocol and the 1 MB limit | node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs (above) and docs.anthropic.com headless docs. |
| crates.io codex-codes and codexwire | The Codex protocol | openai/codex repo docs for `exec --json` and app-server; our codex.ts. |
| forasoft blog, coldfusion-example.blogspot, dev.to louis7 | Notarization flow | electron.build docs/mac and docs/features/code-signing/notarization; Apple's "Notarizing macOS software" docs. |
| dev.to fxdgif (Rust on Windows), hub.docker joseluisq image | Cross-compile toolchain | rustup and the cargo target docs; build per arch in CI. |
| rustfaq.org, oneuptime blog | notify limits, debouncing | docs.rs notify 9.x and notify-debouncer-full docs. |
| users.rust-lang.org thread, pueue issue | The command-group recommendation | The command-group README (deprecated in favour of process-wrap). |
| jsonl.co, rustfaq.org | Streaming JSON | docs.rs serde_json (StreamDeserializer). simd-json and sonic-rs speed claims are unmeasured, marked "unverified" in the research itself. |
| evilmartians blog; OpenAgents issue; bare-sidecar | "Sidecar is common" | Reasonable as examples, not evidence. Fine as context only. |
| dirwatch "p95 19 ms vs 3.2 s" | Alternative watcher | A self-published synthetic benchmark; drop it or measure. |

## Bottom line

Bo's recommendation stands in shape: a Rust sidecar, strangler migration, and keeping a Node engine worker for now. Fix these before PLAN.md:
- the worker is needed only for the Claude SDK; Codex (exec --json), OrcaCode (--json) and agy (acp) can be spawned from Rust directly;
- use process-wrap, not the deprecated command-group;
- rmcp is 3.x, not 0.12;
- drop codexwire;
- extraResources `to:` is relative to Contents/Resources;
- no network entitlement is needed;
- sign through `mac.sign` (v27).
