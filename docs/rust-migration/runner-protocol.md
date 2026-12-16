# The runner protocol (ACH-269, R10)

This is how PodCode's manager drives an engine host, `podcode-engines` (rust/engine-host), across a
process boundary. It mirrors the TypeScript `Runner` and `RunnerHooks` interfaces
(server/agents/runner.ts), so the manager keeps one model of a runner whether it lives in-process
(today's TypeScript runners) or in Rust:
- in R10, `server/agents/external.ts` speaks it to the Rust host;
- once the manager itself moves to Rust, the same messages pass in-process.

PLAN.md section 4.2 has the context. This file is the contract: change it first, and bump
`protocol` when a change is not backward compatible.

## Framing

- One JSON object per line (ndjson), UTF-8, on the host's stdin (manager to host) and stdout (host
  to manager). stderr is free-form logging; the manager keeps its tail for error messages.
- Every message has `"t"` (its type). Every message about a runner has `"runner"` (the agent id).
  - Today there is one host process per runner, matching today's process model and its crash
    isolation.
  - The `runner` field lets one host serve many runners later without a protocol change.
- Unknown message types and unknown fields are ignored on both sides. Never fail on them.
- The host exits when its stdin ends (the manager closed it, or the manager died).

## Handshake

The manager sends first:

```json
{"t":"hello","protocol":1}
```

The host answers:

```json
{"t":"hello","protocol":1,"host":"podcode-engines","version":"0.0.1","engines":["codex"]}
```

`engines` lists the adapters this build has. A manager that gets a different `protocol`, or that
doesn't see its engine listed, closes the host and uses its in-process runner instead.

## No synchronous pulls

`RunnerContext` has synchronous callbacks: `agent()`, `preparePrompt()`, `instructions()`,
`directories()` and `midTurnMail()`. They never cross the pipe as requests, because a blocking
round trip over stdio stalls a turn or deadlocks. Instead:
- **The manager owns the send queue.** A message sent while a turn runs waits in the manager. When
  its turn starts, the manager applies `preparePrompt` and `instructions` and sends the finished
  prompt.
- **Everything else a turn needs goes in `turn`** (below): the agent's settings, directories,
  environment and MCP servers.
- **Mid-turn mail is pushed** (`mail`). The host keeps it until the next tool result it can attach
  it to.

## Manager to host

| `t` | Fields | Meaning |
| --- | --- | --- |
| `hello` | `protocol` | As above. |
| `turn` | `runner`, `turn` (a turn spec) | Start a turn. The host is idle (the manager queues). |
| `interrupt` | `runner` | End the running turn. The host stops the engine (Codex: SIGINT, then SIGKILL after 4 s) and reports `turnEnd` with `stopped: true`. |
| `approval.result` | `runner`, `id`, `decision` (`ApprovalDecision`) | The answer to an `approval.request`. One for an id that is already gone is ignored. |
| `mail` | `runner`, `text` | Urgent mail for the running turn (ACH-149), attached to the next tool result. |
| `set` | `runner`, optional `id` for an acknowledged access change, any of `autonomy`, `model`, `effort`, `serviceTier` | A live change. Engines that read these per turn (Codex) ignore it, since the next `turn` carries them. |
| `control.result` | `runner`, `id`, `response` or `error` | The answer to a `control` (below). |
| `commands` | `runner`, `id` | The running session's commands (Claude: from `initialize`, then `commands_changed`); answered with `commands.result`. |
| `query` | `id`, `query` (a query spec) | A one-shot engine run beside the runners: a side answer, a dream, or a model listing (below). Answered with `query.result`. |
| `query.cancel` | `id` | Stop that query: the host interrupts it so it still reports its cost, and ends its process after 5 s. It answers `query.result` with `error: "Stopped."`. |
| `close` | `runner` | Retire the runner's engine process, if any, as codex.ts `dispose` does (Codex: SIGTERM, then SIGKILL after 4 s); a running turn ends with `turnEnd` `stopped: true`. The host exits when its stdin ends. |

### The turn spec

```json
{
  "engine": "codex",
  "bin": "/opt/homebrew/bin/codex",
  "cwd": "/Users/u/project",
  "env": { "PATH": "...", "GIT_CONFIG_...": "..." },
  "prompt": "the whole text the engine gets, instructions included",
  "images": [{ "path": "/u/.podcode/agents/a1/attachments/x.png", "mediaType": "image/png" }],
  "sessionId": "thread or session id, absent for a new one",
  "autonomy": "readonly | ask | edits | full",
  "model": "",
  "effort": "",
  "serviceTier": "",
  "writableRoots": ["/u/project/.git/worktrees/x"],
  "mcpServers": [{ "name": "podcode", "command": "/path/node", "args": ["mcp.js"], "env": { "PODCODE_TOKEN": "..." }, "toolTimeoutSec": 340 }],
  "previousThreadUsage": { "thread": "id", "usage": { "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0 } }
}
```

- `env` is the complete environment of the engine process. The manager builds it (the push guard's
  variables, `NO_COLOR`), so the host adds nothing.
- Engine-specific fields are ignored by engines that don't use them.
- `claude` (Claude only) is how the long-lived process starts. The host reads it when it starts
  one (the first turn, or the first after a `close` or an exit) and ignores it after:
  `permissionMode`, `allowDangerouslySkipPermissions`, `tools`, `disallowedTools`, `allowedTools`,
  `strictMcpConfig`, `settingSources`, `additionalDirectories`, `appendSystemPrompt`, `hooks` (the
  `initialize` registration) and `settings` (`{"fastMode": true}`). Its `mcpServers` are the turn
  spec's. The prompt is the user message only; the instructions go in `appendSystemPrompt`.
- `previousThreadUsage` is Codex's: the thread totals kept after its last turn, so the host can give
  this turn's own usage (codex.ts `codexTurnUsage`).

## Host to manager

These are `RunnerHooks`, one message per call, in the order the engine produced them.

| `t` | Fields | `RunnerHooks` |
| --- | --- | --- |
| `processStarted` | `runner`, `pid`, `longLived` | `processStarted(pid, longLived)` |
| `session` | `runner`, `id` | `session(id)` |
| `entry` | `runner`, `entry` (`EntryDraft`: `id`, `kind`, `text`, `tool?`) | `entry(draft)` |
| `activity` | `runner`, `text` | `activity(text)` |
| `touched` | `runner`, `paths` | `touched(paths)` |
| `context` | `runner`, `used?`, `window?` | `context(reading)` |
| `approval.request` | `runner`, `id`, `request` (`ApprovalRequest`) | `approval(request, signal)`; the manager answers with `approval.result` |
| `approval.cancel` | `runner`, `id` | Aborts that approval's `signal` (the turn was interrupted or ended) |
| `turnEnd` | `runner`, `result` (`TurnResult` without `pending`) | `turnEnd(result)`; the manager adds `pending` from its queue |
| `closed` | `runner`, `error?` | `closed(error)`: the engine's long-lived process went away (Claude) |
| `control` | `runner`, `id`, `request` | Not a hook: one of the engine's own control requests that PodCode's policy answers (Claude: `can_use_tool`, `hook_callback`), passed as the CLI sent it. The manager answers `control.result`; nothing blocks meanwhile. |
| `control.cancel` | `runner`, `id` | The engine withdrew that request (Claude: `control_cancel_request`); the manager aborts its work and may skip the answer. |
| `set.result` | `runner`, `id`, `ok: true` or `error` | Claude accepted or rejected a live access change. The core waits for this response before saving the mode. Legacy requests without an id get no reply. |
| `commands.result` | `runner`, `id`, `commands` | The answer to `commands`: the engine's list as it sent it, or null when there is no session. |
| `query.result` | `id`, `ok`, `text?`, `error?`, `models?`, `usage?`, `costUsd?` | The answer to `query`. |
| `log` | `level`, `text` | Not a hook: diagnostics, which the manager may print |

The manager itself calls `turnStart(task)` before it sends `turn`, and `ready()` when `turnEnd`
leaves its queue empty, exactly as the in-process runners do.

`turnEnd` may carry `closing: true`: the engine's long-lived process went away mid-turn, and a
`closed` follows. The manager drops its queue first, as the in-process runner does.

The host gives Claude's CLI the environment the Agent SDK would: the manager's, with
`CLAUDE_CODE_ENTRYPOINT=sdk-ts` unless set, and no `NODE_OPTIONS` or `DEBUG`. It does not set
`CLAUDE_AGENT_SDK_VERSION` or `CLAUDE_CODE_SDK_READS_SESSION_STATE`, which describe the SDK itself.
With no CLI found (`bin` empty) the turn fails; the SDK's bundled binary is not used.

### Policy stays with the manager

PodCode's permission policy (who may use which tool, the own-file, push and credential guards,
mid-turn mail, AskUserQuestion and plan approval) lives with the manager, in one place for every
runner. So the host never decides a `can_use_tool` or a `hook_callback` itself: it passes each one
up as `control` and writes the manager's `control.result` back to the CLI as its
`control_response`. The manager registers the hooks: the turn spec's `claude.hooks` is the
`initialize` request's `hooks`, ids included.

### Entry formatting

The host formats entries itself (tool summaries, details and activity lines). It uses a port of
server/agents/describe.ts, checked against the TypeScript functions by a golden table
(tests/fixtures/engines/describe-golden.json), so a tool row reads the same from either runner.

### The query spec

The turn spec's fields, plus:
- `kind`: `"turn"` (one turn, its result; a dream or a side answer), `"models"` (only `initialize`;
  `query.result.models` is its `models` list), or `"run"` (OrcaCode and agy model listing: `args`
  run with stdin closed, within `timeoutMs`; `query.result` has `ok`, `code`, `stdout`, `stderr`).
- `forkSession`, `persistSession: false`: a side answer's copy of the session (`--fork-session`,
  `--no-session-persistence`).
- `onlyTools`: the tools a side answer may call. Every other tool is refused by a PreToolUse hook,
  and every `can_use_tool` is refused, with `refusal` as the message.
- `maxTurns`, `systemPrompt`: a dream's (`--max-turns`, and a system prompt that replaces Claude
  Code's). `textPrompt`: the prompt goes as the Agent SDK sends a one-shot string prompt (one text
  block, `session_id: ""`).

## Errors

- **A host that cannot start the engine** (a missing binary or a spawn error) ends the turn with
  `turnEnd` `{ ok: false, error }`. It never drops the turn silently.
- **A host that crashes or exits:** the manager ends any running turn with an error and calls
  `closed`. The next `send` starts a new host.
- **A malformed line** from either side is logged and skipped.

## Engines

| Engine | Adapter | Status |
| --- | --- | --- |
| Codex | `codex exec --json` per turn, `exec resume <thread>` after. MCP servers get `default_tools_approval_mode="approve"`. | R10 part A |
| Claude | `claude --output-format stream-json --input-format stream-json --verbose --permission-prompt-tool=stdio`, the arguments in the Agent SDK's order. `initialize` registers the manager's hooks; `can_use_tool` and `hook_callback` go up as `control`; `interrupt` (an 8 s fallback ends a turn the CLI never reports, and drops its late result, ACH-162); `set` becomes `set_permission_mode`, `set_model` and `apply_flag_settings`; `--resume`. One long-lived process, `longLived: true`. The supported CLI range is checked once per binary (below the minimum: the turn fails; above the range: a warning). | R10 part B |
| OrcaCode | `orcacode --json --prompt-file <0600 file> --max-steps N [--mcp-config <0600 file>] [--resume]` per turn, the folder removed with the turn. An `approval_request` goes up as `control` (`request`: the event); the manager answers `{ decision: allow \| deny \| always }`, written to stdin. Stop: SIGINT (interrupt) or SIGTERM (close), KILL after 4 s. The turn spec's `orcacode` carries `maxSteps` and the context `windows` the manager has listed. | R10 part C |
| Antigravity | `agy acp [--sandbox]` per turn: initialize, `session/resume` (a missing session starts over) or `session/new`, the mode, model and thought level, `session/prompt` with images. A `session/request_permission` goes up as `control` (`request`: its params); the manager answers `{ kind: allow_once \| allow_always \| reject_once }`, and the host picks the option. Stop: `session/cancel`, then TERM after the cancel grace, KILL 4 s later; a no-progress watchdog, paused while the user is asked. The turn spec's `antigravity` carries `mode`, `thoughtLevel`, `freshPrompt` (the prompt if the session turns out new) and the timings. | R10 part C |

Switch: in `<data dir>/rust.json`, `"engines": { "codex": "rust" }` (or `claude`, `orcacode`,
`antigravity`) makes the manager use the external runner for that engine; its dreams and model
listing go through the host too. Absent or `"ts"`: the in-process TypeScript runner, as before.
