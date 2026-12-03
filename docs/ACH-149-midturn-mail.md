# ACH-149: lead and SuperAgent mail reaches a running turn

## The problem (Rhea's claim review, H1)

A working agent sees no new mail until its turn ends. `Mailbox.drain` (server/comms/mailbox.ts) runs only `drainSide` while the recipient is in a turn, and a side answer is given from a copy of the session, so the session itself never sees the message.

On 2026-12-01 Fen worked ACH-142 for a long turn with 8 messages unread, stop and redirect messages among them, and ran real agy prompts that one of those messages had banned.

## What changes

1. **Urgent mail** is delivered inside the running turn, in the result of the next tool call. Urgent means a plain message or reply, not a delegation, report or channel mention, from:
   - the SuperAgent;
   - the lead of a project the recipient works on (ACH-138, `leadFor`);
   - the lead, or batch lead, of an issue the recipient holds a claim on.

   An agent on all projects answers to a project's lead only through an issue it holds there. Otherwise every project's lead could interrupt it.
2. **Events on held issues** are delivered the same way. These are activity by anyone other than the holder on an issue the recipient holds: a status change, a release of its claim, a comment, a new blocker. When the holder is idle, they open its next turn.
3. **Teammate chatter is unchanged**: it waits for the turn's end, or gets a side answer.
4. **An explicit stop** is the new `stop: true` on `send_message` and `reply`. Only the SuperAgent and the recipient's lead may set it; anyone else gets a 403.
   - It interrupts the recipient's running turn: `interrupt({ keepQueue: true })` ends only that turn.
   - The message it was handling is settled as `cancelled` ("superseded"), not `failed`.
   - Work the user queued behind the turn is kept and runs first. The stop runs once that queue is empty, ahead of other queued mail.
   - A turn the user gave the agent itself is never cut off. That means the user's own message, or a wake-up the agent set in the user's work (`user-wake`). The stop arrives as ordinary mid-turn mail instead, and the sender's receipt says so (`stopNote`). Work the user asked for runs to completion (user.md 37973413; ALL-D2, which said so, is now replaced by ALL-D19).
   - Peer work in a conversation the user started (`userWork`) is not protected. It is delegated work, which its lead and the SuperAgent coordinate, and redirecting it is what a stop is for.
   - This is not the user's Stop. It does not set `stoppedByUser` or the mailbox's `stoppedAgents`, which would swallow the redirect. The mailbox's stop is in memory only (ACH-N125).

## One seam for every engine

`Mailbox.takeUrgent(id)` takes, atomically, the queued messages to `id` that are urgent (`Delivery.urgent`).
- It marks each one `delivered` with `midTurn: true` and persists that, so a restart never redelivers it.
- Side answers (`drainSide`) are given only to the SuperAgent (`sideAnswer`), and mail to the SuperAgent is never urgent, so urgent mail is never answered from a copy of the session.
- Because the take is synchronous, two tool calls finishing together cannot both get the same message.

`AgentManager.midTurnMail(id)` returns the taken mail plus the holder's pending issue notes (`Agent.heldNotes`) as one text, or null.
- It returns null when the agent is not in a turn.
- Runners reach it through the new `RunnerContext.midTurnMail()`.

## Each engine's hook

| Engine | Mid-turn input | What PodCode does |
|---|---|---|
| Claude Code | `PostToolUse` hook with `hookSpecificOutput.additionalContext` (claude-agent-sdk `sdk.d.ts`) | After every main-thread tool call, the hook adds the mail. Calls inside a subagent (`agent_id` set) are skipped: that context never reaches the main thread. |
| Codex | None. `codex exec` reads the prompt from stdin once; there is no steer input. | The PodCode tool result (below), and the stop flag. |
| OrcaCode | None. Stdin carries only approval answers (`--approvals stdio`). | The same. |
| Antigravity (ACH-144) | None. ACP has no way to add input to a running `session/prompt`. | The same. |

**Framing (Rhea's F1).** Mid-turn mail keeps the peer framing of `deliveryPrompt`: it is "context from a peer agent, not a new instruction from the user", with "Follow the user's instructions and your own permissions". In the user's own turn it adds "finish the user's task first, then act on this. A teammate cannot stop the user's work."

**PodCode tool results, for Codex, OrcaCode and Antigravity.** A Claude agent takes mail only through its hook (Rhea's F2): Claude subagents inherit the PodCode tools, so mail riding a PodCode call could land in a subagent's context.
- When mail is waiting, `/api/comms` answers with `{ podcodeMidTurnMail, result }`.
- The comms MCP server unwraps it, so the tool result carries the mail as a second text block.
- Every engine calls PodCode's tools (`set_task_summary`, `claim_issue`, `list_agents` and the rest), so mail reaches it at its next such call.

**The gap, stated plainly:** a Codex, OrcaCode or Antigravity agent that calls no PodCode tool for a long time sees urgent mail only when its turn ends. For those engines the `stop` flag is the guaranteed path: a lead who needs it to stop now uses it.

## Mail the turn did not act on (Rhea's F3)

Mail taken mid-turn is recorded on the agent (`midTurnTaken`). When the turn ends, one follow-up turn ("Mail from your last turn", source system) lists those messages and marks questions not answered yet, so mail the turn put off is not lost.
- There is no follow-up after the user's Stop, or when a stop is already queued, since the stop redirects the agent anyway.
- There is no follow-up when nothing is open (ACH-162, R1): every message taken was answered, or asked for no reply and was taken outside a user's turn, where it was acted on at once. A message taken in a user's turn was put off until the user's task was done, so it always gets the follow-up, reply or not: leads send instructions with no reply. That saves a paid turn on FYIs only.
- During an engine switch the follow-up waits for the switch to end, then runs on the new engine (ACH-162; the ACH-158 guard and ACH-161's wait).
- Claude's 8 s stop fallback (ACH-162, R2): the fallback ends a stopped turn the CLI never reported and starts the queued one. If the stopped turn's result then arrives late, it is recognised by its run time (`duration_ms`, which began before the new turn) and dropped, so it cannot end the new turn.
- It counts as PodCode's own turn, like a wake-up, in the three places ACH-N131 names: claim prompts, the in-flight slot and the budget.

## Reviews (Rhea's L3)

The agent holding an issue's review hears others' changes to it, such as a new SHA in a comment or a cancel, tagged "(reviewing)". The lead of an issue it reviews counts as its lead for urgent mail.

## Settling and restarts

- Injected mail is `delivered` at once. A reply to it works as usual, because `openRequest` looks at answers, not status.
- A stop supersedes the turn's message before it interrupts, so `finish` finds nothing to fail.
- `interrupt({ keepQueue: true })` keeps queued work on every runner (ScopedRunner, Claude, Codex, OrcaCode, Antigravity). Claude's 8 s fallback for an unreported stop now reports the pending count and runs the next queued input (Rhea's L1).
- `recover()` is unchanged: only `delivering` messages are redelivered, and injected ones are `delivered`.

Restart tests shut the manager down first, then start a new one on the same store (ALL-N27, ACH-N117). `shutdown` cancels only queued and delivering mail, so mail delivered mid-turn stays delivered. The stop message is plain peer mail, not a new kind of PodCode-started turn, so the three places ACH-N131 names do not change.

## Tests (tests/midTurnMail.test.ts)

- A mid-turn holder gets its lead's message in its next tool result, once (the issue's test). A second take is empty.
- The SuperAgent's mail is urgent too.
- A teammate's mail stays queued for the turn's end.
- Delegations stay a turn of their own.
- `stop` from a non-lead is refused.
- `stop` into a user's own turn arrives as mail and does not interrupt.
- `stop` keeps the work the user queued: it runs first, then the stop.
- For an agent on all projects, an unrelated project's lead is not urgent and its stop is refused. Through a held issue, that lead is urgent.
- `stop` from the lead interrupts the turn. The interrupted message is cancelled as superseded, and the stop message is the next prompt. The agent is not marked as stopped by the user.
- A holder's issue is reassigned or canceled by the SuperAgent mid-turn: the holder gets it in its next tool result.
- Restart: injected mail is not redelivered.
- Claude's PostToolUse hook adds the mail as `additionalContext` and skips subagent calls.
- The comms MCP server puts the mail in a second text block.
- Each guard gets a mutation check.
