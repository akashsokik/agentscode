# ACH-131: agents claim issues in parallel, with dependencies

The goal: idle agents claim the next ready issue themselves, safely and in parallel, without
waiting for the SuperAgent to hand each one out. This is our own design on PodCode's Issues; talkto.sh's
swarms are the direction only. Decisions: ACH-D166, ALL-D1 (a reviewer before the user), ALL-D15.

## Data model (stable: the UI demo builds on it)

`SuperIssue` (shared/types.ts) gains one optional field:

```ts
claim?: { agentId: string; claimedAt: number; leaseUntil: number };
review?: { agentId: string; claimedAt: number; leaseUntil: number; verdict?: 'passed' };
```

`review` (slice 3) is a reviewer's claim on the review while the issue is `in_review`. It sits beside
the developer's `claim` and never replaces it, and it ends when the issue leaves review.

- A claim always comes with `agentId` set to the same agent; `status` is `in_progress` (being worked)
  or `in_review` (submitted). Freeing a claim clears both `claim` and `agentId`.
- Two new `IssueEvent` kinds go in the activity, so the SuperAgent and the user see them:
  - `claim`: `by` is the agent, `to` its id. A renewal by the owner adds no event.
  - `release`: `by` is the agent, or `podcode` when PodCode frees it. `from` is the agent's id, and
    `text` is why: released, lease expired, stopped, removed, reassigned, or the agent no longer
    exists.

  A claim also logs the usual `status` change (todo to in_progress). A release from in_progress logs
  in_progress to todo.
- issues.json keeps `claim` as it is. The old-format copy in super.json, for older builds, drops it,
  as it does any field it does not know. A malformed `claim` read from disk is removed, not the issue.

## Ready

An issue is ready when all of these hold:
- its `status` is `todo`;
- it has no `claim`, and no `agentId` and no `forUser` (assigned to no one);
- every issue that blocks it is `done` or `canceled`.

Direction of "blocks" (server/superAgent.ts `relationsFrom`, web/issues/view/issueViewModel.ts
`OWN`/`THEIRS`): issue X storing `{ type: 'blocks', issueId: Y }` means **X blocks Y**, and Y shows it
as "Blocked by X". So the blockers of I are the issues whose `relations` hold `{ type: 'blocks',
issueId: I.id }`.
- A blocker that is gone counts as cleared. The store keeps only the latest 50 closed issues, so a
  done blocker can be pruned, and a removed one blocks nothing.
- When a blocker becomes done or canceled, its dependents become ready at once. Ready is computed on
  every read, never stored.
- A canceled blocker still clears, so nothing waits forever. Each open issue it blocked gets a
  comment in its activity, "Blocker ACH-12 was canceled; check scope.", for whoever takes it next.

## Tools (every agent, server/comms/tools.ts COMMS_TOOLS)

| Tool | Input | Does |
|---|---|---|
| `list_ready_issues` | `labels?` (all must match), `limit?` (1 to 50, default 20) | Ready issues in the caller's scope, by priority (urgent, high, normal, low, none), then backlog order. Each issue comes without its activity (`activityCount` instead). Also returns `more`, the ready issues past the limit, and `blocked`, the todo issues in scope held back by a blocker. |
| `claim_issue` | `issue_id` (id or key) | Atomic. When the issue is ready and in scope, it sets `claim`, `agentId` and `in_progress`, and logs `claim`. When the owner calls it again, it renews the lease. Otherwise it refuses: 409 with who holds it or what blocks it, or 403 when out of scope. |
| `release_issue` | `issue_id`, `note?` | The owner only. Back to `todo`, the claim and `agentId` cleared, and `release` logged with the note. |
| `submit_issue` | `issue_id`, `note?` | The owner only, from `in_progress`. Moves it to `in_review`, keeps the claim, and logs the note as a comment. Idle reviewers then hear of it (slice 3). |
| `review_issue` | `issue_id`, `verdict` (passed or failed), `findings` | The reviewer holding the review only. Passed: the issue stays in review with `review.verdict = 'passed'`, and the SuperAgent is told to merge it (take_action) and complete it. Failed: back to `in_progress` with its developer, with a fresh lease and the findings in the activity, and the developer is prompted with them. |

Done comes only from the existing paths: the SuperAgent's `complete_issue` or `update_issue`, a
merge (server/issueLinks.ts), or the user. A `done` or `canceled` issue drops its claim. The review
gate of ALL-D1 is unchanged: the owner still sends the work to a reviewer (report, then delegate a
review), and nothing here marks an issue done.

The SuperAgent's own commands stay as they are, and it does not claim: it hands out issues.
- Like every comms tool, these work only during the agent's turn.
- A plan-only agent (read-only autonomy) may list ready issues but not claim one.
- The line in agents' prompts about these tools has one source: `CLAIM_WHEN_IDLE` in
  shared/roles.ts (Hal's prompt slice). The tool descriptions follow the final rule: `submit_issue`
  puts it in review; a reviewer picks it up.

**Atomicity.** Every MCP call reaches PodCode's one server process (`manager.commsTool`). The store
reads, checks and writes in one synchronous call with no await in between, so two claims can never
interleave. Exactly one of two racing agents wins, and the other gets 409 naming the winner.

The paths that write `agentId` keep that guarantee:
- **The store:** any change to `agentId` or `forUser` on a claimed issue (by `update_issue`,
  `delegate_task`, the app) drops the claim and logs `release` with "reassigned". A claim never sits
  beside another agent's assignment, whatever path wrote it.
- **`delegate_task`:** it reads the issue, may await (sending to a paired machine), then writes.
  - Before sending, a lead handing out an issue that someone else claimed is refused (409, naming the
    holder). Only the SuperAgent reassigns a claimed issue.
  - After the await, the claim is checked again, with no await before the write. If an agent claimed
    the issue meanwhile, a lead's handoff leaves the claim standing. The handoff is logged on the
    issue, unassigned, and the lead is told. The SuperAgent's handoff still reassigns.
  - As before, only `implementation` sets `agentId`. Review, testing and validation are logged on the
    issue and leave its assignee and claim alone.

## Lease

- 30 minutes from the claim (`leaseUntil`).
- **Renewed** while the owner works: at the start and end of each of its turns, on its activity
  updates (at most once a minute, so issues.json is not rewritten on every line), and when the owner
  calls `claim_issue` again. An owner mid-turn is never expired, even past `leaseUntil`, up to
  `STUCK_WORKING_MS` (45 minutes in one turn). Past that, the turn counts as stuck: it stops renewing
  and protecting its claims, so they expire like any lease.
- **Expired** (only `in_progress` claims, with the owner not mid-turn and `now > leaseUntil`):
  freed back to `todo`. This happens lazily on `list_ready_issues` and `claim_issue`, and in the
  SuperAgent's minute tick, which runs whether or not there is a SuperAgent.
- **In review** a claim does not expire: the review can take longer than a lease, and the owner fixes
  what the reviewer finds.
- **Stop or removal:** a stop (the user's Stop, or the SuperAgent's `stop_agent`) or removing the
  agent frees its claims at once. An `in_progress` claim goes back to `todo`.
- **Stopped or removed in review:** an `in_review` claim keeps its status and loses the claim and
  assignee, with `release` logged and the reason. The SuperAgent reassigns it:
  - `list_issues` marks it `unowned: true` (in review, nobody on it), and its line in the SuperAgent's
    update turn says "unowned in review";
  - its next update says "ACH-12 ... is in review with nobody on it (Ada: stopped); reassign it".
- **Boot:** claims by agents that no longer exist are freed. Others keep their lease. The restart
  cut their turns, so they expire after 30 minutes unless the owner picks the work back up.
- The clock is injectable (`now`) in the store, for tests.

## Scope

- An agent sees and claims only issues in its own projects (`worksOn`).
- An all-projects agent sees and claims everything.
- Issues with no project can be claimed only by all-projects agents.
- The SuperAgent cannot claim.

## The SuperAgent

- Its direct assignment counts as a claim. `update_issue` or `add_issue` with an assignee, or
  `delegate_task` with an issue, sets `agentId`, so the issue is not ready and nobody else can claim
  it. The assigned agent may claim it itself, which makes the claim formal and starts a lease.
- It can still reassign. Giving the issue to another agent, or to the user, ends the old claim, and
  `release` (reassigned) is logged. `list_issues` shows `claim` on each issue, and `unowned` on one in
  review with nobody on it. The activity shows every claim and release.
- `delegate_task` sets `agentId` only for `implementation`, as before.

## Slice 3: idle agents claim on their own (ALL-D17)

The SuperAgent no longer hands out issues; it watches, and merges after a review passes.

**Role fit.** An issue's role comes from its labels: `role:review`, `role:test`, else dev
(`role:dev`, or no role label). The fit for each agent:
- **Developers** (role `dev`): ready `todo` dev issues.
- **Testers:** ready `todo` `role:test` issues.
- **Reviewers the user made** (not `createdBy` or `roleSetBy` the SuperAgent, as for the merge gate):
  - issues `in_review` waiting for a reviewer (no `review` yet; never their own work), first;
  - then ready `todo` `role:review` issues.

  A review claim is taken with `claim_issue` on the issue in review. It never replaces the
  developer's claim, and a passed review keeps its `verdict`.
- **Other roles** (lead, planner, scout, custom) are never prompted. `list_ready_issues` and
  `claim_issue` give them any ready todo issue.

`list_ready_issues` and `claim_issue` apply the same fit. A developer is refused a `role:test` issue,
and only a reviewer the user made can claim a review.

**The prompt.** PodCode sends one prompt, through the same path as the SuperAgent's updates:
`runner.send` with a system task (`wakeSuper`'s path), with the summary `CLAIM_PROMPT_SUMMARY`
("Ready issues from PodCode"). It names the issue that fits best and says how to take it. It fires
when an agent's turn ends normally with nothing queued, and whenever work may have appeared: every
issue change ends in `publishSuper`, which schedules one pass over the idle agents (a new todo, a
blocker finishing, a release, an expiry, a submit), plus the minute tick. One fitting idle agent is
prompted for each newly ready issue. It goes only if all of these hold:
- the agent is a developer, a tester or a reviewer the user made, and not plan-only (never the
  SuperAgent);
- it is idle after a turn that ended normally (`done`, or `idle` without a stop), with nothing queued
  (runner, prompts or mail);
- it is not stopped by the user, and its last turn was not paired-machine mail. A stop (the user's
  Stop, or `stop_agent`) is kept on the agent (`stoppedByUser`) across restarts, until the user gives
  it a new task or a new session, or approves the SuperAgent restarting it;
- the user has not paused the SuperAgent, it is not quiet hours, and the daily budget is not used.
  A prompt's turn counts in the daily budget, as autonomous work (ALL-D2);
- it holds no work: no claim in progress, no review under way;
- at least one fitting issue is ready.

**Once per idle spell, and no loop.** The prompt starts a turn, which ends the idle spell. PodCode
remembers the ready issues it last prompted each agent about, by id and last change. The same set
never prompts that agent again, so a prompt it lets pass leads nowhere. Work of its own (a user or
teammate turn) clears that memory. Agents prompted together are pointed at different issues: a
suggestion holds for the agent it named until its prompt's turn ends, or for at most 5 minutes.
Nothing ready means no prompt.

**The budget burst rule (decided by Dee).** A prompt turn's cost lands only when it ends, so the
budget check alone cannot stop a burst. So:
- at most `CLAIM_PROMPTS_IN_FLIGHT` (2) claim-prompt turns run at once across all agents, counted
  from the prompt to the end of its turn;
- the minute tick starts at most `CLAIM_PROMPTS_PER_TICK` (1) new one;
- a pass after an issue change fills up to the cap.

After a restart with many idle developers and ready issues, at most two start at once. The prompt to
a developer after a failed review goes even at the cap, because it answers that developer's own
submit, but it counts toward the cap.

**Restarts (accepted as is, Dee).** A prompt sent to an idle agent starts its turn at once, so a
restart only cuts that turn. The prompt to a developer after a failed review can queue behind a
running turn, in the runner, not in the durable prompt queue (ACH-106), so a restart drops it.
Nothing is lost: the issue is in progress with its claim, and the findings are in its activity. If
the developer does not pick it up, its lease runs out and it goes back to the queue with the
findings, for the next developer.

**Reviews flow on their own.** The developer calls `submit_issue`, an idle reviewer the user made is
prompted, and the reviewer calls `claim_issue` (the review claim), then `review_issue`.
- Passed: the SuperAgent's next update asks it to merge with take_action and complete the issue.
  The merge's closing paths drop the claim and the review.
- Failed: the issue goes back to its developer with the findings, and the developer submits again;
  the reviewer is prompted again for it.

Review claims lease, renew and free like the developer's claim. A stopped, removed or expired
reviewer's review goes back to waiting for a reviewer.

**The merge gate (security).** The code is `takeApprovedAction` in server/manager.ts, the
`kind === 'merge'` branch: `passed` (the review delegation path) and `passedByClaim` (this path).
Every check that held before still holds. A merge needs all of these:
- **The branch is still at the commit:** it exists and its tip is the commit `take_action` names
  (`rev-parse`); a branch that moved since is refused.
- **A pass, by one of two paths:**
  - (as before) a passing report to a review delegation that names the branch and the commit;
  - (new) a review claimed on the issue, where all of these hold:
    - the issue is in the merge's project, `in_review`, with `review.verdict = 'passed'`;
    - the reviewer is one the user made, checked at merge time. That is the same provenance check as
      the delegation path: role reviewer, not `createdBy` the SuperAgent, its role not set by the
      SuperAgent. A reviewer the SuperAgent created cannot claim a review at all, and one it re-roled
      no longer counts;
    - the pass's findings (`review_issue`) name the branch and the full 40-character SHA the branch
      is at now. A pass on an earlier commit never counts, nor one that names only a short SHA.

A failed review sends the issue back, so it never counts. Reviews can start without the SuperAgent
(ALL-D17). `review_issue` and the review prompt ask reviewers to name the branch and the full SHA.

**The SuperAgent's "is free" note.** An agent coming free while issues wait in Todo was news for the
SuperAgent to hand one out. It now is only for agents that do not claim for themselves (leads,
planners, scouts, custom roles, plan-only agents, and reviewers the SuperAgent made). The others are
prompted instead, so the same issue is never handed out twice.

## ACH-133: claim hardening

**claim_lost.** Every write by a claimant checks it still holds the claim: `post_progress`,
`submit_issue`, `release_issue`, `fail_issue`, `cancel_issue`, and `review_issue` for a review. An agent
that held it before (its `claim` event is in the activity) but no longer does gets 409 starting
`claim_lost:`, with why: the latest release of its claim (lease expired, stopped, failed, released),
or reassigned. Two agents can never finish the same issue. An agent that never held it gets the plain
"You do not hold a claim".

**Failed: a flag on `needs_you`, not a new status.** `SuperIssue.failed = { at, agentId, reason }`
with the status `needs_you`. That fits `IssueStatus` and every existing view as they are: "Needs you"
is already open, not ready and shown, and the reason is in the status change's text (`failed: ...`).
- Being open, a failed issue still blocks what it blocks. Failed is not done (ALL-D1).
- `fail_issue` (the owner) sets it and frees the claim, the review and the assignee.
- **Retry:** the user (the app) or the SuperAgent (`update_issue`) moves it back to `todo`. That
  clears `failed`, logs "retried", and it is ready again. Any move off `needs_you` clears the flag.
- **Cancel:** `cancel_issue` (the owner) cancels it with a reason and frees the claim; the issues it
  blocked are told, as with any cancel.
- **Reopen:** `reopen_issue` puts back to `todo` an issue the caller canceled itself. It does not
  reopen a failed issue (409): only a retry by the user or the SuperAgent clears a failure, so an
  agent cannot take its own failure off the user's needs_you list.

**The Board's row actions (ACH-134).** `POST /api/super/issues/:id/retry`, `/release` and `/cancel`
(server/app.ts, `manager.issueAction`) are thin routes, done as the user. Each calls the store
operation the claim tools use, never a raw status change, so the claim rules, who may clear a
failure, and the activity entries live in one place (server/superAgent.ts):
- `retryIssue`: the user or the SuperAgent only (an agent is refused, 403), and a failed issue only.
- `releaseIssue` (release_issue): an agent needs its own claim; the user or the SuperAgent frees any.
- `cancelIssue` (cancel_issue): an agent needs its own claim; the user or the SuperAgent cancels any
  open issue. The claim's release is logged, so its old owner gets claim_lost (canceled).
- `updateIssue` refuses an agent any change that clears a failure (403), on every path.
They sit behind the user's key like every app route (an agent's comms token is refused) and are
local only (server/remoteRoutes.ts), so no agent and no paired machine calls them. `superView().issueActions` lists them, so the Board offers only what the server serves.
- `retry`: a failed issue goes back to todo (the failure cleared, "retried" logged; failing freed its
  claim already). Anything not failed is refused (409); a stalled claim is freed with Release.
- `release`: a claim is freed (in progress back to todo; in review keeps its status), or a review
  under way is let go. With nothing to release, it is refused (409); a failed issue has no claim
  left, so it offers Retry.
- `cancel`: the issue is canceled through updateIssue, so a claim ends and the issues it blocked are
  told. Refused if it is already closed.

**Progress posts.** `post_progress` (the claim's owner, or the reviewer holding the review) adds a
comment by the agent to the issue's activity, the thread that also holds the brief and the result.
Its `ref` starts with `progress:`. Each post renews the lease (or the review's).

**Batch create.** `create_issues` (leads only, not plan-only; in one project the lead works on)
makes 1 to 25 issues in one call, all or nothing. Each item has `ref` (its name in the batch), `text`,
and optionally `title`, `labels`, `priority`, `assignee` and `needs`.
- `needs` are refs in the batch or keys of existing issues; each needed issue blocks the new one
  (`{ blocks }` stored on the needed issue). Unknown needs, circles, duplicate refs, and more than the
  open-issue cap are refused.
- An existing issue named in `needs` must be in one of the lead's own projects (`worksOn`); one from
  another project is refused with 403, before anything is written, so no relation lands on it.
- Each issue gets `batch = { id, leadId }`. Its `by` stays `'super'` (not the user's), and the
  `created` event names the lead.
- **batch_finished:** when every issue in a batch is done, failed or canceled (canceled counts, or a
  batch with one canceled issue would never finish), the batch is marked `finished` on its issues, so
  it is told exactly once: to its lead (a line, plus one turn if it is idle) and to the SuperAgent.

**The updates feed.** `issueFeed`, run from `publishSuper`, which every issue change reaches, turns
new activity into lines: a claim, a progress post, a submit, a failure (`needs_you` with `failed`)
and a completion (`done`). It counts what it has seen per issue, so the clocks of the events don't
matter.
- **The SuperAgent:** `watcher.note`, the path its updates already take, one entry per issue and kind.
  It wakes only within the watcher's limits (debounce, quiet hours, hourly and daily budgets), and the
  watcher drops events the SuperAgent caused itself.
- **The batch's lead:** the line is added to `Agent.issueUpdates` (the latest 30, kept across
  restarts). Its next turn opens with them through `preparePrompt`, the same per-turn path as
  side-answer notes (`withSideNotes`), and they are then cleared. Feed lines never start a turn;
  only `batch_finished` wakes a lead, once per batch, so the feed cannot loop.
- **No echo:** an event is not sent to the agent that caused it (the lead claiming in its own batch,
  or the SuperAgent completing one).

## ACH-147: the ACH-142/143 conflicts

On 2026-12-01 a design note was written twice and its review handed out three times. Five gaps in
the claim rules let that happen; each is closed here. Tests: tests/claimConflicts.test.ts.

1. **A handoff takes the claim.** `delegate_task` naming an issue gives its local recipient what a
   claim would (`SuperStore.takeDelegatedClaim`):
   - an `implementation` handoff on a todo or in-progress issue makes it in progress, with the
     recipient's claim and a fresh lease. It skips an issue someone else holds, one assigned to the
     user, and a parent split into open sub-issues;
   - a `review` handoff on an issue in review with no review under way takes the recipient's review.
     It skips the issue's own builder: no one reviews its own work.

   The claim is logged (`claim`, text `delegated` or `review`), and the handoff note is kept as
   before. A queued handoff keeps its recipient's lease: an agent with mail waiting counts as working
   (`claimWorking`), unless the user stopped it. A handoff to a paired machine's agent takes no claim.
2. **A split parent isn't claimable.**
   - `create_issues` takes `parent`, the issue the batch splits. Each new issue gets it as `parentId`.
   - Any way an issue gains an open child releases a developer's claim on it, back to todo, with
     "split into A, B; claim one of those instead" (`releaseSplitParents`). The ways are
     `create_issues` with a parent, `add_issue` with a parent, and `update_issue` setting a parent.
   - While a sub-issue is open, the parent is not ready, and `claim_issue` refuses it naming the parts.
3. **A given review isn't offered again.**
   - A delegated reviewer that holds the review gives its verdict with its `report_result`.
     `passed` waits for the merge; `failed` goes back to the developer with the findings, as
     `review_issue` does (`AgentManager.reviewed`).
   - A review handed to a named reviewer since the issue last went into review is not offered to
     idle reviewers, even when no review claim could be taken (`readyIssues`' `reviewTaken`).
   - A resubmission waits for a review again.
4. **A reviewer gives a review back.** `release_issue` drops the caller's own review when it has no
   verdict yet. The issue stays in review, the developer keeps the claim, and the activity logs
   `release`, `review <note>`. A passed review can't be given back.
5. **Status changes stay consistent.** Cancel, reopen, release and `update_issue` status changes
   already end a claim or review that no longer fits. The test walks ACH-143's own sequence and
   checks at every step:
   - a claim only while in progress or in review, and only the assignee's;
   - a review only while in review;
   - nothing held by a closed issue.

  The sequence: claim, cancel, reopen, claim, submit, release, moved back to review, review
  delegated, moved to todo.

### ACH-147: Rhea's review of the claim logic (review-claim-logic-335fdc8.md)

- **H3: a handed-out review holds until its report.**
  - The latest review handoff on an issue counts as open until its reviewer reports (`openReviewHandoff`). It doesn't matter when the issue went into review around it: before the handoff, after it, or flipped back by hand.
  - Whenever issue state is published (`settleClaims`), an issue in review with no review under way gives its open handoff's reviewer the review.
  - An unchanged resubmit or a flip by hand never frees it for others. A report, passed or failed, ends it.
- **M1: no ownerless states from the SuperAgent.**
  - Its assignment (`update_issue` assignee, or `delegate_task`) is a claim with a lease, and a todo issue becomes in progress.
  - Its `update_issue` refuses, with 409, to put an issue nobody holds into review, unless the same call names the developer.
  - The user's own assignments stay plain assignments, with no lease to run out. Git's and PodCode's moves are unchanged.
- **M3: one offer per submission.**
  - The idle-prompt dedupe is keyed on the issue and, for a review, the number of developer submits. It used to be keyed on `updatedAt`.
  - Status flips by hand are not new offers; a new `submit_issue` is.
- **M4: a duplicate cancel keeps dependents blocked.**
  - `cancel_issue` takes `duplicate_of`, which records the `duplicate_of` relation, as `update_issue` already could.
  - The canceled issue's `blocks` relations move to the issue it duplicates, and each dependent is told which one blocks it now.
  - A plain cancel still frees its dependents, as before.
- **H2, the claim part: the holder of a split parent is told.**
  - Once per release, as its next turn, the holder hears it was split, with the sub-issues to read before going on, since their briefs may set limits the parent did not.
  - Reaching it mid-turn is H1, a separate issue.

## The flow

```mermaid
stateDiagram-v2
  [*] --> todo
  todo --> in_progress: claim_issue (ready, in scope)
  in_progress --> todo: release_issue, lease expired, stop, removal
  in_progress --> in_review: submit_issue (claim kept)
  in_review --> in_review: a reviewer claims the review (claim_issue), then review_issue passed
  in_review --> done: passed, then the SuperAgent merges (take_action) and completes it, or the user
  in_review --> in_progress: review_issue failed (findings to the developer), or update_issue
  todo --> in_progress: delegate_task implementation (the recipient's claim, ACH-147)
  done --> [*]
```

## Tests (tests/issueClaims.test.ts)

- Two agents race for one claim through their own MCP servers, and exactly one wins each of 12.
- A claim made while a handoff awaits a paired machine:
  - a lead's handoff leaves the claim standing;
  - the SuperAgent's reassigns it, and the claim ends.
- A lead cannot hand out an issue someone else claimed; a review on it is still allowed.
- A blocker done or canceled makes its dependents ready. A canceled one leaves a comment on each.
- Lease expiry with an injected clock:
  - an owner mid-turn is not expired;
  - one stuck past STUCK_WORKING_MS is;
  - a claim sent back from review gets a fresh lease.
- Stop and removal free claims. In review, the issue keeps its status, shows `unowned` in
  `list_issues`, and the SuperAgent gets an update.
- Claims survive a real shutdown and a new Store loaded from disk (the raw issues.json is checked
  too). Claims by agents that are gone are freed.
- Project scoping, the SuperAgent's own tools, plan-only agents, and the "unowned in review" update line.
- Slice 3 (tests/issueClaimPrompts.test.ts):
  - an idle developer is prompted once and claims;
  - a stopped agent is not prompted;
  - nothing ready means no prompt and no loop over idle ticks, and a prompt let pass is not repeated;
  - two idle developers are pointed at different issues and both claim;
  - role fit;
  - a reviewer the user made picks up a submitted issue, a fail goes back to the developer, and a
    pass asks the SuperAgent to merge;
  - a SuperAgent-made reviewer is not prompted;
  - quiet hours, pause and budget hold the prompt, and a prompt turn counts in the budget;
  - a developer coming free is prompted, not reported for hand-out;
  - a stop holds across a restart until the user gives the agent a new task.
  - work appearing (two new issues, a blocker finishing) wakes one fitting idle agent per issue, nobody
    twice;
  - the budget burst rule: after a restart with 5 idle developers and 5 ready issues, at most 2 run at
    once and a tick starts one; a change-driven pass fills only up to the cap; the rest follow one by
    one as turns end, until every developer has been offered work;
  - an agent handling a message from a paired machine is never prompted, at turn end, on the tick or on
    a change-driven pass, until its own next turn (ACH-D145); nor is one whose queue holds paired mail,
    at the end of the turn before it or after it;
  - the merge gate (tests/superAutonomy.test.ts) refuses:
    - a fail;
    - a pass without the full SHA, or without the branch;
    - a SuperAgent-made reviewer's pass;
    - a reviewer the SuperAgent re-roled;
    - a stale commit (the branch moved, or the pass names an earlier SHA).

    It allows a user-made reviewer's pass on the current commit, with no review delegation.
- ACH-133 (tests/issueClaimHardening.test.ts):
  - a stale owner's submit after expiry gets claim_lost, as do its other writes, and after a
    reassignment;
  - fail, retry (the user and the SuperAgent), cancel and reopen; the retried issue is ready again;
    the owner's reopen of its own failed issue is refused;
  - a progress post moves leaseUntil;
  - batch needs create blocks relations, and the batch's checks; a need on another project's
    issue is refused with 403 and writes nothing;
  - batch_finished fires exactly once and wakes the idle lead once;
  - the feed reaches the lead and the SuperAgent, never echoes to its author, and wakes nobody.
  - the Board's row actions: retry (failed, and a stalled claim), release, cancel over HTTP, and their refusals;
    each one's effect and log (retried, the claim and assignee freed, the blocked issue told);
  - they are the user's: without the user's key (an agent's comms token included) each is refused with
    401, they are local only (never on a paired machine's surface), and a done issue has none to offer;
  - one store operation each for the row actions and the tools: no agent clears a failure (retry or
    any status change), the SuperAgent retries like the user, and the user's cancel logs the release
    as cancel_issue does.

## ACH-150: follow-ups from the claim review

- Split (H2): the notice to the parent's holder carries each open sub-issue's brief (up to ten), so limits set only on a sub-issue reach the holder. A batch that splits an issue records it as `batch.parentId`.
- Renewal per claim (M2): an agent holding one claim keeps it while it works, as before. With several, only the claims its turns work on are renewed and kept past their lease: a claim tool or handoff naming the issue, the key in a tool call or in the agent's words, or a branch carrying the key. Keys match whole (ACH-15 is not in ACH-150). Five minutes before a lease ends, a holder not working on it is warned once, as a turn of its own; that turn alone renews nothing, `claim_issue` does. A claim is warned of again only after progress on it (ACH-159): a finished tool call naming its key, or the holder's own event on it, such as post_progress. One only re-claimed is left to lapse. A claim that lapses is told to its holder once, after its turn.
- Delegated reviews (L2): a review handed with `delegate_task` to the issue's builder, or to an agent that is not a reviewer the user made, is still sent, with a note in the receipt. It takes no review, keeps no one else from being offered it, and its report gives no verdict.
- Restart (L3): claims and reviews held by agents that still exist get a fresh lease at startup, so time PodCode was down does not lapse them. Each holder is asked once, when PodCode may start a turn for it, to resume or release.

## ACH-164: a new verdict after a passed issue's branch moves

A pass is given at one commit. When the branch moves afterwards (a merge of main, a conflict resolved), the pass can be renewed or withdrawn three ways:
- The reviewer who passed it calls `review_issue` again with a new verdict, or first `claim_issue`s it for a delta review: the pass no longer stands until the new verdict. Any other reviewer is still refused while it stands.
- A review handed out with `delegate_task` on a passed issue is a delta review: its recipient takes the review (the usual checks apply), and its report is the new verdict.
- Its developer calls `submit_issue` again with a note saying what changed: the pass is dropped and the review is offered to reviewers again, as a new submission.
