# ACH-142: Antigravity (agy) as a fourth engine

"antigravity" joins claude, codex and orcacode as an `EngineKind`. It runs agents through Google's Antigravity CLI, `agy`. Everything below was measured on this Mac on 2026-12-01 with agy 1.5.21, signed in on the free tier (Antigravity Starter Quota).

The recorded protocol lines are in `tests/fixtures/antigravity/`, with local paths replaced:

- `turn.ndjson`: a new session with one file read.
- `resume-permission-cancel.ndjson`: a resume in a fresh process, a shell permission request, and a cancel.
- `mcp.ndjson`: a per-session MCP server and one of its tool calls.

## Transport: ACP over stdio, not `-p` stream-json

The issue names `agy -p ... --output-format stream-json`. That path has two problems:

- **MCP:** agy reads MCP servers only from `~/.gemini/config/mcp_config.json` (global) or from a plugin. There is no per-run flag. Giving an agent the PodCode tools would mean writing the comms token into the user's global config, which PodCode never does (the Codex adapter's rule).
- **The no-TTY hang:** upstream issue 318 reports it.

`agy acp` (the Agent Client Protocol, JSON-RPC over stdio) has neither problem:

- `session/new` and `session/resume` take `mcpServers` per session (`[{ name, command, args, env: [{ name, value }] }]`). The comms server and its token live only in that call.
- It runs headless with no TTY. Every probe here ran from Node with piped stdio, and none hung.
- It reports everything the runner needs: `agentCapabilities.loadSession`, `sessionCapabilities.resume`, `additionalDirectories`, image prompts, and `_meta.antigravity.systemPrompt.append`.

So the adapter speaks ACP. The `-p` flags stay unused.

## Mapping onto the existing adapters

The model is OrcaCode's (server/agents/orcacode.ts): **one process per turn**, and messages sent while a turn runs are queued.

| Concern | OrcaCode today | Antigravity |
|---|---|---|
| Spawn | `orcacode --json --prompt-file ...` per turn | `agy acp` per turn, `cwd` = the agent's cwd, env with `pushGuardEnv` and `NO_COLOR`. Then `initialize` (protocolVersion 1, `fs` and `terminal` capabilities false: agy uses its own tools). |
| Session | `metadata.sessionId`, `--resume <id>` | No `sessionId`: `session/new { cwd, mcpServers }`, and the result's `sessionId` goes to `hooks.session`. With one: `session/resume { sessionId, cwd, mcpServers }`. Verified across processes: the second process remembered the first turn. If resume fails (session gone), start a new session and say so in a system entry. |
| Instructions | Prepended to the prompt file | A new session gets the full instructions ahead of the first prompt, as with OrcaCode. A resumed one gets the comms rules plus what `preparePrompt` says changed. `systemPrompt.append` exists in `_meta` but is not documented, so it is left for later. |
| Prompt | File | `session/prompt { sessionId, prompt: [{ type: 'text', text }, ...images] }`. Each image is `{ type: 'image', mimeType, data }` (base64). The result carries `stopReason` and `usage`. |
| Stream | NDJSON events | `session/update` notifications: `agent_message_chunk` (text deltas, concatenated per turn), `agent_thought_chunk` (shown as Thinking), `tool_call` and `tool_call_update` (`toolCallId`, `name`, `rawInput`, `status`, `content`/`rawOutput`, `locations`), `usage_update` (`used`/`size`, the context window), `session_info_update` (title, ignored), `available_commands_update` (kept for `commands()`). |
| Tool names | `normalizeTool` to Claude's names | The same idea, from agy's own tool list (asked of agy 1.5.21):

- `read_file {Path, StartLine, EndLine}` → Read;
- `write_file {Path, Content}` → Write;
- `edit_file {Path, Target, Replacement}` → Edit (old_string, new_string);
- `run_command {CommandLine}` → Bash;
- `search_web {query}` → WebSearch;
- `invoke_subagent {Prompt, TypeName}` → Agent.

agy has no grep or glob tool; it searches through `run_command`. Its own tools (`manage_task`, `update_steps`, `ask_question`, `send_message`, `schedule`, `swarm`, `run_workflow`, `define_subagent`, `manage_subagents`) keep their names. MCP tools arrive as `mcp_<server>_<tool>` and are shown as `mcp__<server>__<tool>`, the shape describe.ts already summarises. Every `locations[].path` goes to `hooks.touched`. |
| Approvals | `approval_request` lines, answered on stdin | `session/request_permission { toolCall, options: [{ optionId, kind: allow_once/reject_once/... }] }`, answered with `{ outcome: { outcome: 'selected', optionId } }`. The rules match OrcaCode: (1) a PodCode tool (`mcp_podcode_*`) is allowed unasked; (2) the SuperAgent is refused anything else unasked; (3) everything else goes to `hooks.approval`, and `always` maps to an `allow_always` option when agy offers one. On interrupt, pending ones answer `{ outcome: 'cancelled' }`. |
| Autonomy | `--read-only` / `--auto` / `--yolo` | `session/set_config_option { configId: 'mode' }`: readonly and ask are `default` (asks before edits and commands); edits is `accept-edits`; full is `auto`, plus PodCode answering allow to whatever still asks.

- **`plan` is not read-only:** probed, it still runs shell commands (it asked first). So read-only is `default` mode plus PodCode refusing `write_file` and `edit_file` unasked and asking before every `run_command`, as OrcaCode does.
- **The sandbox:** `agy acp --sandbox` (terminal restrictions) is added for read-only.
- **The SuperAgent is not offered on agy:** default mode asks "per your permission settings", so a rule the user saved in agy can let a tool run without reaching PodCode, and the SuperAgent's never-edit rule cannot be enforced. `createSuper` refuses the engine and says why. |
| Model and effort | `--model`, `--effort` | `agy models` lists `gemini-4-hydrogen-high`, `-xhigh`, `-medium` and `-low`, but these are one model at four thinking levels: probed, `set_model …-low` sets `thought_level` to low. So the model picker offers the base model (`gemini-4-hydrogen`, the `model` config option's value, named "Gemini 4 Hydrogen"), and effort is `thought_level` (low, medium, high, xhigh), both through `set_config_option`. Discovery runs `agy models`, skips the "Fetching…" line, and folds the suffixed ids into base models with their levels. An empty model keeps agy's default. |
| Stop | SIGINT, then SIGKILL after 4 s | `session/cancel` notification. Probed: agy ends the prompt with `stopReason: 'cancelled'` and kills the running shell command. Killing `agy acp` alone does not stop it: agy runs commands in their own process group, so a SIGTERM left `sleep 45` orphaned, while the MCP child exited. So Stop, close and dispose always send `session/cancel` first and wait up to 10 s for the prompt to end, before SIGTERM, then SIGKILL after 4 s. Open permission requests are answered `cancelled` first. |
| Extra folders | `--add-dir` | `additionalDirectories` (advertised in `sessionCapabilities`) on `session/new` and `session/resume`, read every turn. An agent on several projects or all projects works, with no version gate. |
| Worktrees | Generic | Nothing engine-specific: `cwd` is the worktree. |
| Usage | `summary.usage` | The prompt result's `usage`: `inputTokens`, `outputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`, `totalTokens`. In all three recorded turns, `totalTokens = inputTokens + outputTokens + cachedReadTokens` (for example 16788 + 99 + 12535 = 29422), so the input already excludes cached reads and `thoughtTokens` is already inside `outputTokens`. They map straight onto TurnUsage, with no subtraction or addition, and a test asserts this arithmetic. `usage_update.size` is the context window and `used` the last prompt, for the context meter. There is no dollar cost. The footer's subscription windows (`/api/usage/:engine`) are left out: agy shows only its tier name (`_meta.antigravity.tier`) and has no quota API over ACP. |
| Auth | Pattern-matched errors | `initialize` lists `authMethods`. An unauthenticated run fails `session/new` or `session/prompt` with an error. Text matching auth, sign in or login becomes "Antigravity is not signed in. Run `agy` in a terminal once and sign in with Google, then send the message again." PodCode never calls `authenticate` itself. |
| Not installed | `binPath` null | "The Antigravity CLI (agy) was not found on this machine." with the install page. `detectEngine('agy')` uses findBinary, which already looks in `~/.local/bin`. |
| Side answers, skills, dreams | Engine-specific | Out of scope for the first cut. `side` returns null, as for engines without forks. Skills: agy's own roots are not read yet. Dreams: an agy agent does not dream yet, and says why. They are never quietly sent to Claude, which would spend on another provider's account. |
| agy's own agents and scheduler | n/a | agy has its own `schedule`, `swarm`, `run_workflow` and subagent tools. Probed: `schedule` ran without a permission request and left the turn open, waiting for its timer. These start work outside PodCode's turns, budget and autonomy, so the runner ends the turn when agy calls `schedule` or `swarm`, and the prompt tells agy agents not to use them (PodCode runs their turns). `invoke_subagent` (one helper inside the turn, like Claude's Agent tool) is allowed. |

## The no-TTY hang (issue 318)

It is not reproduced on 1.5.21 over ACP: every call returned within 5 s with piped stdio. The runner still guards against it:

- a 60 s timeout on `initialize` and on `session/new` or `session/resume`. Past it the process is killed and the turn fails with "agy did not answer (see google-antigravity/antigravity-cli#318); update it with `agy update`.";
- no timeout on `session/prompt`: turns may run long, and Stop cancels them.

## The engine in the app (step 3, after a demo)

The engine name is "Antigravity", with the mark from Google's Antigravity assets in `web/ui/EngineIcon.tsx`, beside the other three. It shows in the New agent engine picker, in settings, and in `create_agent`/`update_agent` (`engine: 'antigravity'`). It reuses the existing EngineIcon and picker rows: no new component.

A small HTML demo of the picker entry goes to the user before anything changes in `web/` (UI rule: looks get the user's OK).

## Tests

`tests/antigravity.test.ts` drives a fake `agy`, a Node script that speaks ACP and replays the recorded fixtures. It covers:

- a new session, the comms MCP server in `session/new` with the token in env and never in argv, text streaming, tool entries under Claude's names, `touched` paths, usage and the context reading;
- a resume in a new process;
- a permission request: a PodCode tool unasked, the SuperAgent refused, other tools asked, and allow, deny and always;
- autonomy, model and effort through `set_config_option` and `set_model`;
- Stop through `session/cancel`;
- an auth error and a missing binary, with their messages;
- model discovery from `agy models` output;
- the manager creating an agent on the engine.

## Live smoke check

Run on this machine once the adapter is in: a real `agy acp` turn through the runner with the real PodCode comms server, one tool call, and a resume.
