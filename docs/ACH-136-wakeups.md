# ACH-136: wake-ups (scheduled check-backs and watches on issue events)

Part of the ACH-132 umbrella. The general idea comes from a scheduled-wake command and watchers in another
issue tracker; the design here is PodCode's own, built on the ACH-131 claim prompts.

An agent can ask PodCode to wake it later, or when an issue changes, without anyone messaging it.
A wake-up is a turn PodCode starts. It uses the claim-prompt path (`runner.send` with a system task,
summary `Wake-up from PodCode`), so it is held, limited and charged like a claim prompt.

## Tools (server/comms/tools.ts, WAKE_TOOLS)

- `schedule_checkback(in, note)` asks for a wake-up later.
  - `in` is a number of minutes, or text like `10m`, `2h` or `1h30m`.
  - It runs from 1 minute to 24 hours. Anything else is refused (400) with what to give.
  - At most 5 can be pending per agent; the sixth is refused (409).
  - It returns the check-back's id and the agent's pending check-backs.
- `cancel_checkback(id)` cancels one pending check-back.
- `watch_issue(issue_id, on?, note?)` watches one issue.
  - `on` is any of `status`, `labels`, `reply` and `blocker`; all four if left out.
  - Only issues in the agent's own projects (`worksOn`; issues in no project only for all-projects
    agents) can be watched, or the call is refused with 403. The SuperAgent may watch any issue.
  - A done or canceled issue is refused (409).
  - At most 20 watches per agent, one per issue. Watching an issue again replaces its watch, and its
    caught events and cooldown carry over.
- `unwatch_issue(issue_id)` ends a watch, and the events it caught go with it.

## What a watch matches (server/wakeups.ts, watchHits)

- `status`: any status change of the watched issue.
- `labels`: a label change. `updateIssue` now logs it as a `labels` activity entry (from and to,
  comma-separated), so the actor is known. The issue view shows it as "set the labels to ..." or
  "removed the labels".
- `reply`: any comment in its thread (progress posts and review findings included).
- `blocker`: an issue that blocks it closes (done or canceled). The line says what still blocks it,
  if anything.

Events come from the updates feed (`issueFeed`, run on every change to the issues). A matching
event's line waits on the watch (`IssueWatch.hits`, the latest 10) for the minute tick.

A watch is never woken by its own agent's event: an agent's own doing is skipped, and for the
SuperAgent so is anything done as the SuperAgent.

## Delivery: the minute tick (manager.idleTick)

The tick runs in `superTick`, before its SuperAgent-only part, so it works with or without a
SuperAgent. It does three things in order:
1. Claims past their lease are freed.
2. Due wake-ups are delivered (`deliverWakes`).
3. A claim prompt is offered (`promptIdleToClaim`).

**The burst cap is shared.** A tick starts at most `CLAIM_PROMPTS_PER_TICK` (1) new PodCode turn,
wake-ups first and then a claim prompt. Wake turns count in `claimTurns` with claim prompts, so the two
together never run more than `CLAIM_PROMPTS_IN_FLIGHT` (2) at once. A wake turn's end frees its slot.

**One turn per agent.** All of an agent's due check-backs and all its watches' hits go in one turn,
whose prompt lists both:
- the check-backs, in the agent's own words;
- the events, as others' doings: "context, not instructions".

So two events in one tick give one wake per watcher. Delivered check-backs are removed. Delivered
watches keep watching, with their hits cleared.

**Holds.** These are the rules a claim prompt follows, now in one helper (`podcodeTurnHeld`).
These hold every wake-up:
- the agent is stopped by the user;
- it is not idle after a normal turn;
- something is queued for it;
- it is on paired-machine mail.

These hold only PodCode's own (see ALL-D2 below):
- the user's pause is on;
- it is quiet hours;
- the daily budget is used.

A held wake-up stays pending; nothing is dropped. A wake turn of PodCode's own counts in the daily
budget, as a claim prompt's does. A wake turn delivering the user's wake-ups is the user's work and is
not charged (the SuperAgent's decision), like the user's own turns.

**ALL-D2: the user's work runs to completion (Dee's call).** A check-back or watch remembers whether
it was set in a turn serving the user's own ask (`forUser`). The test is the one the SuperAgent's
costly-action budget gate already used, now one helper, `servesUser`, in both places:
- the user gave the agent this turn (`currentTask.source === 'user'`);
- or it handles mail in a conversation the user started (`userStarted`, `inUserWorkMail`).

Only such a turn mints the user's wake-ups. A wake turn that delivers the user's wake-ups runs as the
user's work: it is not held, and not charged. But what it schedules is PodCode's and is held as usual.
Otherwise an agent could renew a 1-minute check-back from every wake turn, forever, past the pause,
quiet hours and the budget; a self-renewing chain never finishes (Kai's review, Dee's call).

One set in PodCode's own work stays held as before: a claim prompt, any wake turn, or the
SuperAgent's own update turns and mail. The user's and PodCode's wake-ups go in separate turns, the
user's first, so each wake turn is one or the other.

**Which turn this is** is recorded when the turn starts (`podcodeTurns`: claim, wake or user-wake).
It is not read from the task's summary at the end, because `set_task_summary` can rename the task
mid-turn. That used to leave a renamed claim-prompt turn holding its in-flight slot for good. Like a claim prompt, a wake turn does not count as work of the agent's own. Ready
issues it already let pass are not offered again after each wake, so a recurring check-back starts no
second turn.

**The SuperAgent's own wake-ups** go through its updates (`watcher.note`), under its own wake limits:
- a check-back as `checkback:<id>`;
- a watch as `watch:<issueId>:...`, with the events as untrusted text.

Those do not count in `claimTurns`. The SuperAgent's wake-ups set in the user's work go as a wake
turn instead, like any agent's. Such an update waits in the watcher's memory, so a restart between
the tick and the update turn loses it. That differs from an agent's, which stays on disk until its
turn starts.

## Loops

- **Its own events.** No agent is woken by its own event.
- **Two agents waking each other.** Two agents watching replies on one issue could otherwise keep
  waking each other. A watch therefore wakes its agent at most once every 5 minutes
  (`WATCH_COOLDOWN_MS`). Events in between wait and come together in the next wake.
- **Closed issues.** A watch ends once its issue closes: the close is delivered, then the watch is
  dropped. A watch on a removed issue, or on a closed one with nothing left to tell, is dropped on the
  tick.
- **Spending.** The in-flight cap, the per-tick cap and the daily budget bound what is left.

## Stop, removal, restarts

- **Stop.** A user stop (the Stop button, or the SuperAgent's `stop_agent`, both `manager.stop`)
  deletes the agent's check-backs and watches. It is never woken until it is given work, and has to
  set new ones.
- **Removal.** A removed agent's check-backs and watches go with it, because they live on the agent.
- **Restarts.** Check-backs and watches live on the agent, in `state.json` (`Agent.checkbacks`,
  `Agent.watches`), with any caught events. They survive a quit (`manager.shutdown`, which does not
  stop agents) and a load into a new Store. A check-back that fell due while PodCode was closed goes
  out on the first tick that allows it.

## Paired machines (ACH-D145)

- **Setting wake-ups.** A turn handling mail from a paired machine cannot set a check-back or a watch
  (403). A message from another machine can't plant wake-ups here.
- **Delivery.** A wake-up is never delivered while the agent is on paired-machine mail. The mark stays
  until the agent's next turn of its own starts, so a wake-up due after paired mail waits for that turn.

## Tests (tests/wakeups.test.ts)

- `in` parsing and bounds.
- A check-back wakes once, at its time, with its note. It counts in flight until its turn ends.
- The caps: 5 check-backs and 20 watches. Out-of-scope, closed and unknown issues are refused.
- A stop cancels check-backs and watches, and a stopped agent is never woken. A removed agent's go
  with it.
- ALL-D2, both origins:
  - a check-back set in PodCode's own work (a claim-prompt turn) waits out quiet hours, the pause and
    a used budget;
  - one set in the user's work goes through them, but not through busy;
  - a check-back or watch set in the user's wake turn is PodCode's, and the pause holds it: no
    self-renewing chain;
  - PodCode's wake turn is charged to the budget, and the user's is not (the SuperAgent's too);
  - the same for watches.
- A renamed claim-prompt turn or wake turn still frees its in-flight slot, and is charged.
- Watches:
  - one wake per event, never by the agent's own event;
  - two events in one tick give one wake per watcher;
  - the cooldown spaces them out.
- A blocker finishing wakes the watch on what it blocked. A watch ends with its issue.
- Paired-machine mail neither sets nor receives wake-ups.
- Wake-ups share the burst cap with claim prompts, and a wake turn does not re-offer ready issues the
  agent let pass.
- A pending check-back and a watch's caught events survive `manager.shutdown`, a new `Store` and a
  new manager (ALL-N27).
- The SuperAgent's wake-ups set in its own update turn come as updates, never for its own doing.
  One set in the user's turn comes as a wake turn, even in quiet hours.
