# Stub engines for contract tests (ACH-259, R0b)

The stubs stand in for the four engine CLIs, so a server under test can run turns with no model, no
login and no network. It can be the TypeScript server or the Rust one, and it runs unchanged.

| Part | Role |
|---|---|
| `bin/claude`, `bin/codex`, `bin/orcacode`, `bin/agy` | Each runs `node ../stub.mjs <engine> ...`. The server finds them first on PATH (server/config.ts `findBinary`) and spawns them as the real engines. |
| `stub.mjs` | Answers the probes, and speaks each engine's own protocol to the server. |
| `hub.ts` | The test's side: a control socket the stubs connect to, plus the `StubTurn` API. |

The plan is docs/rust-migration/PLAN.md, row R0b. The design is inputs/tests.md c.3, with Ivy's corrections 6 and 7 in inputs/tests-check.md.

## Wiring a server to the stubs

```ts
const hub = await startEngineHub({ dir: runDir });            // policy: 'hold' (default) or 'auto'
// A child server (ts or rust target):
spawn(cmd, args, { env: { ...baseEnv, ...hub.env, PATH: hub.path() } });
// An in-process server: hub.engines() is AgentManager's engines map, and runners spawn with process.env:
Object.assign(process.env, hub.env);
```

- **PATH:** `hub.path()` is the stub `bin`, then node's own folder, then `/usr/bin:/bin`.
  - All four engine names are stubbed. findBinary searches PATH before its extra install folders, so a real CLI is never found.
- **Environment:** `hub.env` sets three variables.
  - `PODCODE_FAKE_ENGINE_CTL` is the socket. It sits in a short `/tmp/pce-*` folder made with `mkdtemp`, because macOS caps socket paths at 104 bytes. The temp folder is never listed (ALL-N39).
  - `PODCODE_FAKE_ENGINE_LOG` is the invocation log.
  - `PODCODE_FAKE_ENGINE` is `stub`.
- **Trace:** set `PODCODE_FAKE_ENGINE_TRACE=<file>` to log every protocol line in (`>`) and out (`<`).

## Probes

The probes the server gives only 15 s (`--version`, and orcacode `--help`) are answered by the wrapper itself in sh (`probe.sh`, ACH-301), with the same output and log line as `stub.mjs`, so a loaded machine never has to start node in time for them. A contract run links to `bin/` from its own folder instead of writing scripts (target.ts `makeRun`): macOS takes seconds to start a freshly written executable when the machine is busy.

The stubs answer these at once, with no socket:

| Probe | Answer |
|---|---|
| `<engine> --version` | `99.0.0-podcode-stub (<engine>)`. detectEngine reads 99.0.0, which is above every engine's minimum (shared/engines.ts). |
| `orcacode --help` | Lists `--add-dir`. |
| `agy models` | `stub-model` |
| `codex debug models` | `stub-model` |
| `orcacode --list-providers --json` | Provider `stub` |
| `orcacode --provider stub --list-models --json` | Model `stub::stub-model` |
| Claude models (Agent SDK `supportedModels()`) | The `initialize` control response: `default` and `stub-model`. |
| `codex app-server` (usage, ACH-304) | A JSON-RPC session: `initialize`, then `account/rateLimits/read` answered from `t.engines.usage({ codex })`. It can ask for the clock first, fail either step, or exit early. With no fixture: exit 64. |
| `agy usage --json` (ACH-304) | The stdout, stderr and exit code `t.engines.usage({ agy })` gives; exit 64 with none. |
| `security find-generic-password -s <service> -w` (ACH-304) | The Keychain item `t.engines.usage({ keychain })` gives for that service, or exit 44, as the real tool does for a missing item. Anything else: exit 64. |
| orcacode turns, unknown argv | Exit 64 with one stderr line. |
| A Claude dream (the session's system prompt is the dream prompt) | An error result. Dreams never reach the hub. |

`hub.invocations()` lists every call (engine, argv, cwd, pid and env names), so a test can assert that nothing real ran.

## Driving turns

`await hub.nextTurn({ engine, sessionId, token, text })` resolves with the oldest unclaimed turn that matches. Each turn is handed out once.

A turn carries:
- `prompt`, the text the engine received;
- `fresh`;
- `sessionId`, which the stub makes; the server stores it as `agent.sessionId`;
- `token`, the agent's comms token from the MCP config, for `/api/comms`;
- `cwd`, `options` and `process`.

| Call | agy (ACP) | claude (stream-json) |
|---|---|---|
| `say(text)` | `agent_message_chunk` | An assistant text block |
| `think()` | `agent_thought_chunk` (activity "Thinking") | A thinking block |
| `tool(name, input, {output, ok})` | `tool_call`, then `tool_call_update` | A `tool_use`, then the PreToolUse hooks (a deny ends the call), the PostToolUse hooks, and the `tool_result`. PostToolUse `additionalContext` is mid-turn mail, returned as `mail` and kept in `turn.mail`. |
| `ask(name, input)` | `session/request_permission`. Resolves `{allowed, option}`. | `can_use_tool`. Resolves `{allowed, option, message}`. |
| `usage({used, size, input, output})` | `usage_update`, and the prompt result's usage | An assistant usage, plus the result's `usage` and `modelUsage` |
| `complete(reply?)` | `stopReason: end_turn` | Result `success` |
| `fail(message?)` | A JSON-RPC error | Result `error_during_execution` |
| `crash(code?)` | The process exits | The process exits |
| `cancelled` | Resolves `'cancel'` on `session/cancel` | `'interrupt'` on the interrupt control request; `'closed'` when the server closes stdin mid-turn |

- **Tool names:** give PodCode's (Claude Code's) names: Read, Write, Edit, Bash, WebSearch, `mcp__podcode__*`. The agy stub maps them to agy's names, so one test drives either engine.
- **When a call resolves:** after the stub has written the call to the server. The server reads it asynchronously, so wait for the state you expect (`waitFor`, or the harness's `idle()`).
- **`policy: 'auto'`:** ends every turn at once with a short reply, for tests that don't drive turns.

### How each engine behaves, as the TS server drives it

- **agy:** one process per turn. Each turn after the first resumes the session (`fresh: false`, the same `sessionId`). A user's stop sends `session/cancel`.
- **claude:** one process per session, across turns. A user's stop retires the process: ScopedRunner closes stdin, so `cancelled` resolves `'closed'`. The next turn starts a new process with `--resume` (`process.resumed`), on the same `sessionId`.
- **Mid-turn mail (ACH-149):** only Claude has it. It arrives through the PostToolUse hook. Mail taken during a user's turn is also followed up in a turn of its own once that turn ends.

## Not stubbed yet

- **orcacode `--json` turns.** No contract test depends on their behaviour yet. Add them when one does: a per-turn JSONL writer in `stub.mjs` and the same `StubTurn` calls, as codex has.
- codex `exec --json` turns are stubbed (ACH-281): `say`, `think`, `tool` (Bash, Write, Edit, `mcp__<server>__<tool>`), `usage`, `complete` (with the thread's running totals, kept across resumed processes), `fail` and `crash`; `ask` is refused, since codex exec has no approvals; SIGINT ends the turn as `interrupt` and SIGTERM (the server retiring codex, as a user's stop does) as `closed`.
- **Level 1 replays.** These are recorded ndjson per engine, which R10 owns. `agy acp` with `FAKE_AGY_FIXTURE` set already replays a recording through `tests/fixtures/antigravity/fake-agy.mjs`.
