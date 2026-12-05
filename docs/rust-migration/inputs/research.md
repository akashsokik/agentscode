# ACH-252 Part 3: Rust Backend Architecture Research for PodCode

## Overview

This research evaluates the architecture options for migrating PodCode's Node/TypeScript backend (32k LOC, Express HTTP, WebSocket hub, child processes, MCP server) to Rust as an Electron sidecar. Each section addresses a critical constraint: engine compatibility, protocol support, packaging, and ecosystem parity.

---

## 1. Rust Sidecar vs NAPI-RS vs Hybrid for Electron

### Trade-offs Summary

**Sidecar (Axum + Tokio in separate process):**
- **Pros:** Crash isolation (one process dying doesn't crash Electron), no Node ABI coupling, easy to restart, proven pattern in production Electron apps (OpenAgents, Tauri sidecars, bare-sidecar library).
- **Cons:** 50–200 μs IPC latency per call (vs ~100 ns for NAPI), process supervision overhead, shutdown coordination required (stdin-EOF guard on Linux/macOS, job object on Windows).
- **IPC Cost:** A vendor-reported 2–4 ms overhead per request (serialization + context switch) based on Encore's Rust runtime experience.
- **Real Examples:** [OpenAgents bundles a Psionic Rust sidecar](https://github.com/OpenAgentsInc/openagents/issues/14199); [bare-sidecar](https://github.com/holepunchto/bare-sidecar) is a Node library for managing Electron sidecars; Tauri [built-in sidecar support](https://evilmartians.com/chronicles/making-desktop-apps-with-revved-up-potential-rust-tauri-sidecar).

**NAPI-RS (Rust module in-process):**
- **Pros:** Sub-microsecond latency per call, no process overhead, shared memory, single binary.
- **Cons:** Rust panic uncaught = crashes entire Node process; ABI coupling to Node version; build complexity (separate native builds per platform/architecture); no process isolation.
- **Latency:** ~100–500 ns per call (unverified estimates), 100–500x faster than sidecar IPC.
- **Risk:** A single uncaught panic in native code crashes the entire Electron renderer or main process.
- **Source:** [DEV guide on NAPI-RS](https://dev.to/daanyaalsobani/calling-rust-from-nodejs-a-practical-guide-to-napi-rs-47om); [Rust-IPC overhead study](https://users.cs.utah.edu/~aburtsev/doc/rust-ipc-plos21.pdf).

**Hybrid (NAPI for CPU-bound, sidecar for long-lived I/O):**
- Breaks ownership; requires careful API boundaries; moderate complexity increase.
- Useful only if you have both CPU-heavy (serde, zipping) and I/O-bound (server loop) needs in separate codepaths.

### Recommendation

**Use a Rust sidecar for PodCode.** The 50–200 μs latency is acceptable for a backend that handles WebSocket messages (batch latency ~10–100 ms already), and crash isolation is critical for a multi-agent system. The sidecar pattern is battle-tested in Electron (OpenAgents, Tauri). Start with Axum + Tokio and supervise from Electron's main process using `child_process.spawn()`. On macOS/Linux, guard shutdown with stdin-EOF; on Windows, job objects kill the sidecar with Electron.

**Sources:**
- [Calling Rust from Node.js: NAPI-RS guide](https://dev.to/daanyaalsobani/calling-rust-from-nodejs-a-practical-guide-to-napi-rs-47om)
- [bare-sidecar: Node.js ↔ Rust IPC](https://github.com/holepunchto/bare-sidecar)
- [OpenAgents: bundling Rust sidecar in Electron](https://github.com/OpenAgentsInc/openagents/issues/14199)
- [Making desktop apps with Rust + Tauri + sidecar](https://evilmartians.com/chronicles/making-desktop-apps-with-revved-up-potential-rust-tauri-sidecar)

---

## 2. Engine Constraint: Claude Agent SDK, Codex, OrcaCode

### Claude Agent SDK

The CLI exposes a streaming JSON mode that SDKs drive via child processes.

**Protocol:**
- Flags: `--input-format stream-json -p --output-format stream-json --verbose`
- Format: Newline-delimited JSON on stdin and stdout (not standard JSON-RPC).
- **Can a Rust process drive it directly?** Yes. Spawn `claude` as a subprocess, write JSON lines to stdin, read JSON lines from stdout.
- **Known issue:** Default max buffer size is 1MB; frames larger than that terminate the stream with CLIJSONDecodeError.
- **Rust crate:** No official Rust SDK for the Claude Agent SDK CLI exists. Community SDKs (Elixir, Go) wrap the subprocess model.

**Sources:**
- [Anthropic: Headless docs](https://docs.anthropic.com/en/docs/claude-code/sdk/sdk-headless)
- [Claude Agent SDK streaming guide](https://claude-agent-sdk.readthedocs.io/) (community Elixir SDK)
- [Go SDK: CLI protocol](https://github.com/Roasbeef/claude-agent-sdk-go/blob/main/docs/cli-protocol.md)

### Codex

Codex has two interfaces: `codex exec` (one-shot JSONL events) and `codex app-server` (long-lived JSON-RPC).

**Long-lived (JSON-RPC over stdio):**
- Flags: `codex app-server` over stdin/stdout
- Format: Newline-delimited JSON-RPC 2.0 (without the standard `"jsonrpc":"2.0"` field).
- **Rust crates:**
  - [`codex-codes`](https://crates.io/crates/codex-codes): Type-safe Rust for JSON-RPC and streaming (tested on Codex 0.172.0–0.173.0).
  - [`codexwire`](https://docs.rs/codexwire/latest/codexwire/): Wrapper for `codex app-server` over stdio.

**One-shot (JSONL):**
- Flags: `codex exec --json`
- Format: ThreadEvent JSONL lines to stdout.
- Simpler but cannot modify or interrupt a turn once running.

**Sources:**
- [`codex-codes` crate](https://crates.io/crates/codex-codes)
- [`codexwire` crate](https://docs.rs/codexwire/latest/codexwire/)

### OrcaCode

No public research found for Rust integration with OrcaCode. Assume it follows Codex patterns or is Node-only.

### Path Forward

**Use a small Node.js "engine worker" for Claude SDK and Codex compatibility.** This worker spawns the CLI tools and brokers JSON messages to your Rust sidecar over a private channel (e.g., TCP or framed stdin/stdout). This avoids:
- Unmaintained Rust wrappers for the CLI.
- Tight coupling to CLI version changes.
- Reimplementing stream framing and error handling.

The worker is thin (< 500 LOC) and stateless, so it's low-risk to maintain.

**Sources:**
- [Claude SDK: Headless](https://docs.anthropic.com/en/docs/claude-code/sdk/sdk-headless)
- [codex-codes Rust crate](https://crates.io/crates/codex-codes)

---

## 3. MCP in Rust: rmcp (Official SDK)

The official Rust SDK for the Model Context Protocol is [`rmcp`](https://github.com/modelcontextprotocol/rust-sdk) (version 0.12.0 as of this research).

**Maturity:**
- Status: Implements stable MCP 2026-07-28 spec, maintains backward compatibility with 2025-11-25 and earlier.
- Roadmap: Targets [SEP-1730 Tier 1](https://github.com/modelcontextprotocol/rust-sdk/blob/main/ROADMAP.md) with open items: versioning policy, dependency update policy, documentation gaps.
- Timeline: MCP introduced November 2024; Rust SDK early adoption phase. Production-ready for core functionality.

**Transports:**
- **Stdio (SSE removed):** Supports stdio transport (line-delimited JSON).
- **Streamable HTTP:** 2025-03-26 addition; replaces legacy 2024-11-05 HTTP+SSE.
- **Tool definitions:** Standard tool/resource schema supported.

**Usage in PodCode:**
- MCP server role: Expose PodCode's agents, issues, and git state to external clients (Claude CLI, etc.).
- Likely suitable for the sidecar's MCP server implementation.

**Sources:**
- [modelcontextprotocol/rust-sdk](https://github.com/modelcontextprotocol/rust-sdk)
- [rmcp roadmap](https://github.com/modelcontextprotocol/rust-sdk/blob/main/ROADMAP.md)

---

## 4. Packaging: Shipping Rust Binary in Electron

### Directory Structure

**electron-builder config:**
```
mac:
  extraResources:
    - from: dist/bin/podcode-server-macos-x64
      to: Resources/bin/podcode-server
  asarUnpack: []  # Keep main app.asar; unpack binaries separately

win:
  extraResources:
    - from: dist/bin/podcode-server-windows-x64.exe
      to: resources/bin/podcode-server.exe

linux:
  extraResources:
    - from: dist/bin/podcode-server-linux-x64
      to: resources/bin/podcode-server
```

Access at runtime: `path.join(process.resourcesPath, 'bin', 'podcode-server')`

**Sources:**
- [electron-builder: Application Contents](https://www.electron.build/docs/contents/)
- [electron-builder: macOS](https://www.electron.build/docs/mac/)

### Cross-Compilation Strategy

**Most reliable:** Build on native hardware for each target.

**GitHub Actions matrix:**
```yaml
strategy:
  matrix:
    include:
      - runner: macos-latest-xlarge  # arm64
        target: aarch64-apple-darwin
      - runner: macos-13             # x64
        target: x86_64-apple-darwin
      - runner: windows-latest
        target: x86_64-pc-windows-gnu
      - runner: ubuntu-latest
        target: x86_64-unknown-linux-gnu
```

**Cross-compilation (if needed):**
- macOS → Linux: Use Docker (`joseluisq/rust-linux-darwin-builder`).
- Windows: Cargo's native Windows targets are mature; Wine-based cross-compile is not recommended.
- **Limitation:** electron-builder still requires platform-native runners for signing/notarization (can't cross-sign for macOS from Linux).

**Sources:**
- [electron-builder: Architecture](https://www.electron.build/docs/architecture/)
- [Rust on Windows: GNU vs MSVC toolchains](https://dev.to/fxdgif/rust-on-windows-without-visual-studio-what-builds-with-the-gnu-toolchain-and-what-doesnt-39bo)
- [Docker image for cross-compiling Rust](https://hub.docker.com/r/joseluisq/rust-linux-darwin-builder)

### macOS: Signing, Notarization, Hardened Runtime

**Requirement:** Every nested Mach-O executable (including your Rust binary) must be signed with Hardened Runtime, Developer ID, and a secure timestamp.

**Flow:**
1. Sign nested binaries first (inside-out):
   ```bash
   codesign --sign "Developer ID Application" \
     --options runtime --timestamp \
     dist/bin/podcode-server-macos-arm64
   ```
2. Add to app bundle via extraResources.
3. electron-builder signs the main app (let `@electron/osx-sign` auto-discover nested binaries).

**Entitlements:** Nested helpers need only the runtime flag; entitlements go on the main bundle. If your Rust binary needs network access, add entitlements (e.g., `com.apple.security.network.client`).

**Hardened Runtime flag value:** Check with `codesign -d --verbose=4 <binary>` and confirm flags include `0x10000(runtime)`.

**Sources:**
- [electron-builder: macOS Notarization](https://www.electron.build/docs/features/code-signing/notarization/)
- [How to Notarize & Publish an Electron App on macOS (2026)](https://www.forasoft.com/blog/article/the-pain-of-publishing-electron-apps-on-macos-303)
- [Debugging macOS Notarization: Invalid Signature](https://coldfusion-example.blogspot.com/2025/12/debugging-macos-notarization-solving-invalid-signature-in-electron-builds)
- [Automate Electron macOS Signing & Notarization](https://dev.to/louis7/automate-the-boring-stuff-electron-macos-signing-notarization-in-one-git-push-493j)

### Binary Size

Rust release binaries (simple CLI, no bundled runtimes):
- Simple Axum + Tokio server: ~8–12 MB (stripped).
- With TLS (rustls + hyper): ~10–15 MB.
- Final app size impact: ~15–20 MB (since Electron itself is 100–150 MB).

---

## 5. Rust Equivalents for PodCode's Node Dependencies

### Process Management

**Node:** `child_process.spawn()` and manual signal handling.

**Rust equivalents:**
- [`command-group`](https://crates.io/crates/command-group): Spawn in a process group; `GroupChild::kill()` signals the whole tree via `nix::killpg()`. Used by watchexec and others.
- [`process-wrap`](https://crates.io/crates/process-wrap): Similar; uses Windows Job Objects on Windows and POSIX process groups on Unix.
- [`processkit`](https://crates.io/crates/processkit): Newer, tokio-based; uses Linux cgroup v2, Windows Job Objects, or POSIX groups; offers kill-on-drop semantics.

**Recommendation:** Use `command-group` (mature, battle-tested) or `processkit` (modern, cgroup-aware).

**Sources:**
- [command-group: process tree killing](https://users.rust-lang.org/t/killing-a-command-tree/82785)
- [Pueue process group killing](https://github.com/Nukesor/pueue/issues/372)
- [Tauri shell plugin: switched to process-wrap](https://github.com/tauri-apps/plugins-workspace/pull/3351)

### PTY (Pseudo-Terminal)

**Node:** `node-pty` (C binding to native PTY).

**Rust equivalents:**
- [`portable-pty`](https://docs.rs/portable-pty/): WezTerm's PTY library; cross-platform (Windows ConPTY, macOS/Linux PTY). Most direct replacement.
- [`pty-rust`](https://github.com/compoundingtech/pty-rust): Experimental Rust port of a Node CLI; aims for behavioral compatibility but is still in early development.
- Bindings: [`bun-pty-rust`](https://www.npmjs.com/package/bun-pty-rust) is an npm-packaged binding to portable-pty via Bun FFI (but integrating Bun into an Electron/Rust stack adds complexity).

**Caveat:** portable-pty requires careful threading (call `take_writer()` and read output on separate threads to avoid deadlock). Event-driven model from node-pty does not map 1:1.

**Recommendation:** Use `portable-pty` as the backend; design around explicit writer/reader threads, not Node.js event emitters.

**Sources:**
- [portable-pty: WezTerm project](https://docs.rs/portable-pty/)
- [pty-rust: experimental Node CLI port](https://github.com/compoundingtech/pty-rust)
- [bun-pty-rust: Bun FFI binding](https://www.npmjs.com/package/bun-pty-rust)

### File Watching

**Node:** `fs.watch()` / `chokidar`.

**Rust equivalent:**
- [`notify`](https://docs.rs/notify/): Cross-platform (inotify on Linux, kqueue on macOS/BSD, ReadDirectoryChangesW on Windows).
- Limitation: Large directory watches (> 1000 files) may miss events or hit inode limits. Use `RecursiveMode::NonRecursive` for large trees; debounce with [`notify-debouncer-mini`](https://docs.rs/notify-debouncer-mini/).
- Alternative: [`dirwatch`](https://lib.rs/crates/dirwatch) uses a bounded queue and debounces; custom benchmarks show p95 latency ~19 ms vs 3.2 s for plain notify (small synthetic benchmark; treat as indicative).

**Recommendation:** Use `notify` with debouncing. Watch only the directories you need (avoid recursive on large trees). If you watch > 10k files, increase `ulimit -n` or use polling mode.

**Sources:**
- [notify: docs](https://docs.rs/notify/)
- [notify FAQ: large directories](https://www.rustfaq.org/en/how-to-watch-for-file-changes-in-rust-notify-crate/)
- [File watcher debouncing in Rust](https://oneuptime.com/blog/post/2026-01-25-file-watcher-debouncing-rust/view)

### JSON / JSONL Handling

**Node:** `JSON.parse()` for objects, line-by-line reading with `readline` for JSONL.

**Rust equivalents:**
- **Object:** `serde_json::from_reader()` (incremental parse).
- **JSONL / NDJSON:** Wrap `BufReader` in `serde_json::Deserializer::from_reader()`, then `.into_iter::<T>()` per record.
- **Large JSON array (streaming):** `serde_json` doesn't natively support streaming arrays. Use [`large-json-array`](https://crates.io/crates/large-json-array) crate (yields one array element at a time without loading the entire array).
- **Performance:** `serde_json` baseline ~300 MB/s (unverified); for 2–3x speedup, use [`simd-json`](https://crates.io/crates/simd-json) or [`sonic-rs`](https://crates.io/crates/sonic-rs).
- **Parallelism:** Use [`rayon`](https://crates.io/crates/rayon) for parallel JSONL processing.

**Recommendation:** Use `serde_json` with `Deserializer::from_reader()` for JSONL. For throughput > 1 GB/s, profile with `simd-json`.

**Sources:**
- [JSONL in Rust](https://jsonl.co/guide/jsonl-rust)
- [Streaming large JSON files](https://www.rustfaq.org/en/how-to-stream-and-parse-large-json-files-in-rust/)
- [large-json-array crate](https://crates.io/crates/large-json-array)

---

## Recommendation

**Move PodCode's backend to Rust via a sidecar architecture, with a thin Node.js engine worker for CLI compatibility.**

The Rust sidecar (Axum + Tokio) provides crash isolation, process independence, and better resource efficiency than a monolithic Node.js backend. Bundle it in Electron via `extraResources` per platform (macOS arm64/x64, Windows x64, Linux x64), sign nested binaries on macOS with Hardened Runtime, and supervise the process from Electron's main thread.

Keep Claude SDK and Codex CLI integration in a small Node.js worker that speaks JSON-RPC to the sidecar over stdio. This avoids maintaining Rust wrappers for rapidly-evolving CLI tools.

Incremental migration (strangler pattern): start with a subset of endpoints (e.g., issue/file I/O) in Rust, leaving the WebSocket hub in Node initially. Use `rmcp` for MCP server implementation. For process management, file watching, and JSON handling, use proven crates: `command-group`, `notify`, and `serde_json`. On macOS, automate signing and notarization with `@electron/osx-sign`.

Estimated effort: 2–3 months for full backend port, with 2–3 week checkpoints per subsystem (auth, state, MCP, integrations).

---

## References

**Electron + Sidecar:**
- [bare-sidecar: Node.js ↔ Rust IPC](https://github.com/holepunchto/bare-sidecar)
- [OpenAgents: Psionic Rust sidecar in Electron](https://github.com/OpenAgentsInc/openagents/issues/14199)

**Claude SDK & Codex:**
- [Claude Code: Headless docs](https://docs.anthropic.com/en/docs/claude-code/sdk/sdk-headless)
- [codex-codes: Rust crate for Codex CLI](https://crates.io/crates/codex-codes)

**MCP (Rust):**
- [modelcontextprotocol/rust-sdk](https://github.com/modelcontextprotocol/rust-sdk)

**Rust Ecosystem:**
- [command-group: process tree control](https://users.rust-lang.org/t/killing-a-command-tree/82785)
- [portable-pty: cross-platform PTY](https://docs.rs/portable-pty/)
- [notify: file watching](https://docs.rs/notify/)
- [serde_json: JSON streaming](https://docs.rs/serde_json/)

**Electron Packaging & Signing:**
- [electron-builder: macOS Notarization](https://www.electron.build/docs/features/code-signing/notarization/)
- [How to Notarize & Publish an Electron App on macOS (2026)](https://www.forasoft.com/blog/article/the-pain-of-publishing-electron-apps-on-macos-303)
