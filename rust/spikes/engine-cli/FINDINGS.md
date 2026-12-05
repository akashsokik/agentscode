# ACH-254: driving the claude and codex CLIs from Rust

Spike for ACH-251. The question: can a Rust server run the engines without the Node SDKs?

**Answer: yes, for both.**
- **Codex.** PodCode already drives the `codex` CLI directly (server/agents/codex.ts spawns `codex exec --json` and `codex exec resume`). Rust does the same with nothing lost.
- **Claude.** The Agent SDK is a client of the `claude` CLI's stream-json control protocol, and Rust can speak that protocol directly. This spike exercised every interactive feature PodCode uses from Rust: tool permission prompts (`canUseTool`), PreToolUse hooks, interrupt, resume, and the commands list from `initialize`. No Node code was involved.

## What was run

The crate is `rust/spikes/engine-cli`. It is a standalone crate with its own workspace root, so it is not part of `rust/`'s workspace and never ships.

```sh
cargo build --release
SPIKE_DIR=/tmp/scratch target/release/engine-cli-spike claude tool|permission|hook|resume <id>|cancel
SPIKE_DIR=/tmp/scratch target/release/engine-cli-spike codex tool|resume <id>|cancel
cargo test --release      # parser tests on sample events
```

- **The stub MCP server is the spike binary itself** (`engine-cli-spike stub-mcp`): one tool, `echo`. It logs each call to `$SPIKE_DIR/stub-calls.jsonl`, which proves a call really reached it. The whole path is Rust.
- **Isolation.** Every run is in a scratch project (`$SPIKE_DIR/project`), with no git and nothing of PodCode's. Each CLI keeps the user's existing login; the spike logs in to nothing.
  - Claude runs with `--setting-sources project` (the user's settings, hooks and plugins stay out), and with `--strict-mcp-config --mcp-config <file>` (only the stub; none of the user's MCP servers).
  - Claude also uses `--model haiku` and `--max-budget-usd 0.25`.
  - Codex runs with `--ignore-user-config` (the user's `~/.codex/config.toml` stays out; the login is still read) and `sandbox_mode="read-only"`.
  - All config is set for the run only, with `-c`. Nothing global was edited.
- **Scratch HOME.** The brief asked for one, but with it Claude answered `Not logged in · Please run /login`: its credentials live in the macOS keychain and user config, and a scratch HOME hides them. So these runs use the normal HOME with the isolation above, as the SuperAgent agreed.

## Results (2026-12-05, claude 2.1.321, codex-cli 0.167.0, arm64 macOS)

All events parsed into the typed structs (`src/claude.rs`, `src/codex.rs`), with zero unparsed lines in every run. Unknown event and item types parse as `Other`, so a newer CLI does not break the stream.

| Run | What it proves | Outcome |
|---|---|---|
| claude `tool` | Stream parsing, MCP tool round-trip, usage, cost | 9/9 events parsed. The stub logged `echo SPIKE-254`; the result text was `echo: SPIKE-254`. The result event has `usage` (input, output, cache read and write), `modelUsage`, `total_cost_usd` (0.00227), `num_turns` and `duration_ms` (2936). |
| claude `permission` | The SDK's `canUseTool`, without the SDK | With `--permission-prompt-tool stdio` and no pre-approval, the CLI sent `control_request{subtype:"can_use_tool", tool_name:"mcp__stub__echo"}`. Rust answered `allow`, and the call ran. |
| claude `hook` | The SDK's hooks (PodCode's PreToolUse guard) | Rust sent `control_request{subtype:"initialize", hooks:{PreToolUse:[{matcher, hookCallbackIds}]}}`. The CLI called back with `hook_callback`, and Rust answered `permissionDecision:"deny"`. The stub was never called; the tool result was `PreToolUse:mcp__stub__echo hook error: Blocked by ...`. The `initialize` response also carries `commands` (the SDK's `supportedCommands()`), `models` and the account. |
| claude `resume <id>` | Resume by session id | `--resume <session>` answered `SPIKE-254` from the earlier turn. Same `session_id`; cost 0.00248. |
| claude `cancel` | Interrupt | `control_request{subtype:"interrupt"}` on the open stdin got `control_response success`. The result came 10 ms later with `subtype:"error_during_execution"`, `terminal_reason:"aborted_streaming"` and its cost (0.00013). The process then exits 1. |
| codex `tool` | Stream parsing, MCP tool round-trip, usage | 7/7 events parsed. `item.started` then `item.completed` of type `mcp_tool_call` `stub.echo` with result `echo: SPIKE-254`; the stub logged the call. `turn.completed.usage`: input 90,932 (67,712 cached), output 94. |
| codex `resume <id>` | Resume by thread id | `codex exec resume <thread> --json -` answered `SPIKE-254`. Its usage is the thread's running total (input 121,369), as codex.ts already accounts for. |
| codex `cancel` | Cancel | SIGINT 3 s into the turn: the process exits (code 1) within 225 ms. There is no `turn.completed`, so no usage for the cancelled turn. |
| codex `resume` after cancel | A stopped thread can go on | Resumes normally (the cancelled turn left nothing in the thread). |

Process hygiene: every CLI is spawned with `kill_on_drop` and waited for, and the stub exits when its stdin closes. No process was left after any run.

## Two things that made the runs work

1. **Codex refuses MCP calls under `approval_policy="never"`** with "MCP tool call requires approval, but approval policy is never". This is what stopped the earlier attempt. For one server, set per run: `-c mcp_servers.<name>.default_tools_approval_mode="approve"`. PodCode's comms server will need the same (codex.ts today configures it through `codexCommsConfig`).
2. **Claude stream-json needs `--verbose`** together with `-p --output-format stream-json`. Input is one JSON object per line on stdin: `{"type":"user","message":{"role":"user","content":...}}`, and stdin stays open for control requests. Closing stdin ends the process after the current turn.

## What the CLI path lacks, compared with today's runners

### Claude: server/agents/claude.ts uses `@anthropic-ai/claude-agent-sdk`

| SDK feature claude.ts uses | CLI path in Rust | Status |
|---|---|---|
| `query()` streaming messages | `-p --output-format stream-json --input-format stream-json --verbose` | Proven |
| `canUseTool` (PodCode's approval prompts) | `--permission-prompt-tool stdio`, then `can_use_tool` control requests | Proven |
| `hooks: { PreToolUse }` (soul, memory and dream guard) | `initialize` with `hookCallbackIds`, then `hook_callback` | Proven |
| `q.interrupt()` | `control_request interrupt` | Proven |
| `resume` | `--resume <id>` | Proven |
| `q.supportedCommands()` | the `initialize` response's `commands` (also `system/init.slash_commands`) | Proven (seen) |
| `mcpServers` and `strictMcpConfig` | `--mcp-config <json>` and `--strict-mcp-config` | Proven |
| `allowedTools`, `tools`, `disallowedTools` | `--allowedTools`, `--tools`, `--disallowedTools` | `--allowedTools` proven; the others are flags (exist, untested) |
| `q.setPermissionMode()` (live autonomy change) | `control_request set_permission_mode` (the SDK sends this) | Not tested; same channel as interrupt |
| `permissionMode`, `allowDangerouslySkipPermissions` | `--permission-mode`, `--allow-dangerously-skip-permissions` | Flags exist, untested |
| `model`, `effort` | `--model`, `--effort` | `--model` proven; `--effort` exists |
| `settings: { fastMode }` | `--settings '{"fastMode":true}'` | **Open.** `system/init` reports `fast_mode_disabled_reason: "sdk_opt_in_required"`, so fast mode may need an opt-in the SDK sends. Find it before porting. |
| `systemPrompt: { preset, append }` | `--append-system-prompt` | Flag exists, untested |
| `additionalDirectories`, `cwd`, `env` | `--add-dir`, the process cwd and env | Flags exist; cwd proven |
| `settingSources: ['user','project','local']` | `--setting-sources` | Proven (with `project`) |
| Side questions: `resume` plus fork, `persistSession: false` | `--resume <id> --fork-session`, `--no-session-persistence` | Flags exist, untested |
| Images in a user message | The same content blocks (base64 `image`) in the stream-json user message | Untested; it is the same JSON the SDK writes |
| `spawnClaudeCodeProcess`, `pathToClaudeCodeExecutable`, `stderr` | Rust spawns the binary itself and reads stderr | Proven (simpler than today) |
| `q.close()` / `q.return()` process retirement | Close stdin, then wait; kill after a grace period | Proven (`kill_on_drop` plus wait) |
| SDK TypeScript types for every message | Our own serde types (`src/claude.rs`) | **We own them.** Unknown types parse as `Other`. |

What we must build ourselves on the CLI path:
- **A control-protocol client:** request ids, correlating `control_response`, and answering `can_use_tool` and `hook_callback`. That is about 150 lines.
- **Our own message types.** The protocol is not documented as a stable API; the SDK is its only official client. **Risk:** a CLI update can change it without notice. Mitigations:
  - pin the supported CLI version range and check `claude --version` at start;
  - run a contract test like this spike in CI against the pinned version;
  - parse leniently (unknown types become `Other`, unknown fields are ignored).
- **The claude binary itself.** The SDK npm package ships its own platform binary (`@anthropic-ai/claude-agent-sdk-<platform>-<arch>`). A Rust server needs a binary from somewhere: either the user's installed `claude` (what `ctx.binPath` already prefers) or one we bundle per platform.
- **Not used by PodCode, so not needed:** in-process SDK MCP servers (`createSdkMcpServer`, carried as `mcp_message` control requests). PodCode's comms server is a stdio server, which works unchanged.

### Codex: server/agents/codex.ts already spawns the CLI (no SDK)

The Rust path has full parity with today's runner. The gaps below belong to `codex exec` itself, in either language:
- **No control channel mid-turn.** Cancel means killing the process (SIGINT). A cancelled turn reports no usage.
- **Only completed items.** There are no text deltas, so a long answer arrives in one piece.
- **Usage is the thread's running total** (codex.ts already subtracts), in tokens only. There is no cost field.
- **MCP tools need the per-server approval setting** described above.
- **Worth evaluating before the port:** `codex app-server`, Codex's JSON-RPC mode, may offer interrupts and deltas. Not tested here.

## Recommendation for ACH-251

1. Port both runners to Rust as CLI drivers. Codex is a straight port. For Claude, build a small control-protocol client (`initialize`, `can_use_tool`, `hook_callback`, `interrupt`, `set_permission_mode`, `set_model`) on the typed events above.
2. Keep a contract test, this spike's scenarios against stand-in prompts, for each pinned CLI version. That is the guard against protocol drift.
3. Before switching Claude over:
   - find the fast-mode opt-in;
   - test `set_permission_mode`, images and `--fork-session`;
   - decide where the claude binary comes from (the user's install or a bundled copy).
