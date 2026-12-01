# ACH-142: Antigravity (agy) as a fourth engine

"antigravity" joins claude, codex and orcacode as an `EngineKind`. It runs agents through Google's Antigravity CLI, `agy`. Everything below was measured on this Mac on 2026-12-01 with agy 1.5.21, signed in on the free tier (Antigravity Starter Quota).

**Provenance (Kai's MAJOR on ACH-143, open):** the fixtures and the probe results below come from real, signed-in agy turns (real session ids, tier "Antigravity Starter Quota", a handful of real prompts). agy was already signed in on this Mac before ACH-142 started (the SuperAgent). Whether real prompts were authorized, and whether to keep the recorded fixtures, is for Dee and the user to decide. No email, token or real path is in them. This note adds no new recordings: since then, only `--version` and `--help` were run.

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
| Session | `metadata.sessionId`, `--resume <id>` | No `sessionId`: `session/new { cwd, mcpServers }`, and the result's `sessionId` goes to `hooks.session`. With one: `session/resume { sessionId, cwd, mcpServers }`. Verified across processes: the second process remembered the first turn. If resume fails (session gone), start a new session and say so in a system entry: agy answers a session it does not have (deleted, or another app's) with JSON-RPC `-32002`, which is that signal (Ada). **New session** (`Manager.newSession`) drops the sessionId, so the next turn calls `session/new`. **Folder moves** (`moveToWorkspace`): a session runs in one `cwd`, so a move starts a fresh session, as for Claude. |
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

- **Always set a mode (Ada):** since 1.5.7 agy's own default, with no mode set, is `auto`, which runs many actions without asking. The runner sets the mode on every new and resumed session, before the first prompt, and the turn fails if agy refuses it, so readonly and ask can never silently run in `auto`.

- **`plan` is not read-only:** probed, it still runs shell commands (it asked first). So read-only is `default` mode plus PodCode refusing `write_file` and `edit_file` unasked and asking before every `run_command`, as OrcaCode does.
- **The sandbox (Kai's MINOR):** `agy acp --sandbox` exists on 1.5.21 (`agy acp --help`: "Run in a sandbox with terminal restrictions enabled"). It is a process flag, not an ACP option, so it is passed when `agy acp` starts for a read-only agent, on top of the tool gate above.
- **The SuperAgent is not offered on agy:** default mode asks "per your permission settings", so a rule the user saved in agy can let a tool run without reaching PodCode, and the SuperAgent's never-edit rule cannot be enforced. `createSuper` refuses the engine and says why. |
| Model and effort | `--model`, `--effort` | `agy models` lists `gemini-4-hydrogen-high`, `-xhigh`, `-medium` and `-low`, but these are one model at four thinking levels: probed, `set_model …-low` sets `thought_level` to low. So the model picker offers the base model (`gemini-4-hydrogen`, the `model` config option's value, named "Gemini 4 Hydrogen"), and effort is `thought_level` (low, medium, high, xhigh), both through `set_config_option`. Discovery runs `agy models`, skips the "Fetching…" line, and folds the suffixed ids into base models with their levels. An empty model keeps agy's default. |
| Stop | SIGINT, then SIGKILL after 4 s | `session/cancel` notification. Probed: agy ends the prompt with `stopReason: 'cancelled'` and kills the running shell command. Killing `agy acp` alone does not stop it: agy runs commands in their own process group, so a SIGTERM left `sleep 45` orphaned, while the MCP child exited. So Stop, close and dispose always send `session/cancel` first and wait up to 10 s for the prompt to end, before SIGTERM, then SIGKILL after 4 s. Open permission requests are answered `cancelled` first. |
| Extra folders | `--add-dir` | `additionalDirectories` (advertised in `sessionCapabilities`) on `session/new` and `session/resume`, read every turn. An agent on several projects or all projects works, with no version gate. |
| Worktrees | Generic | Nothing engine-specific: `cwd` is the worktree. |
| Usage | `summary.usage` | The prompt result's `usage`: `inputTokens`, `outputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`, `totalTokens`. In all three recorded turns, `totalTokens = inputTokens + outputTokens + cachedReadTokens` (for example 16788 + 99 + 12535 = 29422), so the input already excludes cached reads and `thoughtTokens` is already inside `outputTokens`. They map straight onto TurnUsage, with no subtraction or addition, and a test asserts this arithmetic. `usage_update.size` is the context window and `used` the last prompt, for the context meter. There is no dollar cost. The footer's subscription windows (`/api/usage/:engine`) are left out: agy shows only its tier name (`_meta.antigravity.tier`) and has no quota API over ACP. |
| Auth | Pattern-matched errors | `initialize` lists `authMethods`. An unauthenticated run fails `session/new` or `session/prompt` with an error. Text matching auth, sign in or login becomes "Antigravity is not signed in. Run `agy` in a terminal once and sign in with Google, then send the message again." PodCode never calls `authenticate` itself, never runs `agy acp --login` (the flag exists: "Log in with Google interactively, then exit") or an interactive `agy`, and never reads or writes the keyring where agy keeps its login (Ada). Signing in is the user's step; PodCode only says what to do. |
| Not installed | `binPath` null | "The Antigravity CLI (agy) was not found on this machine." with the install page. `detectEngine('agy')` uses findBinary, which already looks in `~/.local/bin`. |
| Side answers, skills, dreams | Engine-specific | Out of scope for the first cut. `side` returns null, as for engines without forks. Skills: agy's own roots are not read yet. Dreams: an agy agent does not dream yet, and says why. They are never quietly sent to Claude, which would spend on another provider's account. |
| agy's own agents and scheduler | n/a | agy has its own `schedule`, `swarm`, `run_workflow` and subagent tools. Probed: `schedule` ran without a permission request and left the turn open, waiting for its timer. These start work outside PodCode's turns, budget and autonomy, so the runner ends the turn when agy calls `schedule` or `swarm`, and the prompt tells agy agents not to use them (PodCode runs their turns). `invoke_subagent` (one helper inside the turn, like Claude's Agent tool) is allowed. |

## The no-TTY hang (issue 318)

**History (Ada):** #318 reports `agy -p` hanging with no output without a TTY, on 1.0.6 (Windows). It was closed in 2026-09 as not seen in recent versions, but later comments report the same "print timeout after 5m0s with turn in progress (printed=0)" on 1.2.0, 1.2.3 (Linux) and 1.4.10 (Windows). The changelog fixes an exit hang with piped output (1.1.24, FD_CLOEXEC) and makes `-p` exit with code 3 when `--print-timeout` cuts a turn (1.5.0); nothing names a fix for the in-turn stall. All reports are about print mode; none are on macOS or about ACP.

It is not reproduced on 1.5.21 over ACP: every call returned within 5 s with piped stdio. The runner still guards against it:

- a 60 s timeout on `initialize` and on `session/new` or `session/resume`. Past it the process is killed and the turn fails with "agy did not answer (see google-antigravity/antigravity-cli#318); update it with `agy update`.";
- no fixed timeout on `session/prompt`: turns may run long, and Stop cancels them. A **no-progress watchdog** (Ada) covers a stalled turn: no `session/update` for N minutes (a setting, 10 to start) sends `session/cancel` and fails the turn with that reason;
- **print mode, if ever used** (for example a later dream engine on agy, which runs one-shot `agy -p`): always pass `--print-timeout`, and treat exit code 3 or `finished_reason: print_timeout` as a failed turn with a clear message, never as success;
- a pty only if the smoke check reproduces the stall. ACP stays pty-free.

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

Run on this machine once the adapter is in, and only with the user's OK (a real prompt is ask-first): a real `agy acp` turn through the runner with the real PodCode comms server, one tool call, and a resume.

## Touch-points for the adapter (ACH-144) and the UI (ACH-145)

From Ada's note (a2958bd), adjusted to this design:

- `shared/types.ts`: `EngineKind`, `ENGINES`, `ENGINE_LABELS` (`antigravity`: "Antigravity").
- `shared/engines.ts`: `engineProblem`, with a minimum version for the ACP contract used here (1.5.21 for now).
- `server/config.ts`, `server/index.ts`: `detectEngine('agy')` under the id `antigravity`.
- `server/agents/antigravity.ts`: the runner, with its own `normalizeTool`; a tool-name map in `server/agents/describe.ts` if needed.
- `server/manager.ts`: `createRunner`, the models map, discovery, `cwdOf` and resume; `createSuper` refusing the engine.
- `server/models.ts`: agy model discovery.
- `server/comms/tools.ts`: the ACP-shaped PodCode MCP server entry.
- `server/dream.ts`, `server/skills.ts`, `server/whereabouts.ts`: agy cases (dreams refused for now; tool paths for whereabouts).
- Web, after the demo: `web/ui/EngineIcon.tsx`, `web/format.ts`, `web/composer/modelMenu.ts` and `ModelPicker.tsx`, `web/dialogs/NewAgentDialog.tsx`, the Settings engine row.

**Docs read:** https://antigravity.google/docs/cli/headless, …/cli/reference, …/cli/acp/, …/mcp/, …/cli/conversations/, …/models/, …/settings/, …/permissions?tab=cli, and https://github.com/google-antigravity/antigravity-cli/issues/318. Where the docs and the installed CLI disagree, the installed CLI (its `--help`, its changelog, and the recordings) wins.

## Open questions

1. **Provenance (Kai's MAJOR):** keep the recorded fixtures, or re-record them once the user allows real prompts? For Dee and the user.
2. **The usage line (Ada):** agy shows its quota through the `/usage` slash command. Can `agy -p /usage --output-format json` be read for the footer's meters, and does it ever count against quota? It needs one run, which is ask-first. Until then the footer shows no meter for agy.
3. **Business accounts (Ada):** `auto` needs the terminal sandbox and is not available on business or enterprise accounts. PodCode always sets the mode explicitly, so read-only, ask and edits never depend on it, but full autonomy maps to `auto`: on such an account it must fall back to `accept-edits` plus PodCode answering allow, and say so.
4. **A signed-in probe:** is there a call that tells signed in from signed out without a model turn (for example `initialize`'s `authMethods`)? Until then PodCode learns it at the first turn.
5. **The watchdog's default:** 10 minutes without an update, to be tuned by the live smoke check.

