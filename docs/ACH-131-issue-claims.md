# ACH-131: agents claim issues in parallel, with dependencies

The goal: idle agents claim the next ready issue themselves, safely and in parallel, without
waiting for the SuperAgent to hand each one out. This is our own design on PodCode's Issues; talkto.sh's
swarms are the direction only. Decisions: ACH-D166, ALL-D1 (a reviewer before the user), ALL-D15.

## Data model (stable: the UI demo builds on it)

`SuperIssue` (shared/types.ts) gains one optional field:

```ts
claim?: { agentId: string; claimedAt: number; leaseUntil: number };
```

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
| `submit_issue` | `issue_id`, `note?` | The owner only, from `in_progress`. Moves it to `in_review`, keeps the claim, and logs the note as a comment. |

Done comes only from the existing paths: the SuperAgent's `complete_issue` or `update_issue`, a
merge (server/issueLinks.ts), or the user. A `done` or `canceled` issue drops its claim. The review
gate of ALL-D1 is unchanged: the owner still sends the work to a reviewer (report, then delegate a
review), and nothing here marks an issue done.

The SuperAgent's own commands stay as they are, and it does not claim: it hands out issues.
- Like every comms tool, these work only during the agent's turn.
- A plan-only agent (read-only autonomy) may list ready issues but not claim one.
- Every agent but the SuperAgent gets one line in its prompt about the tools: take an issue only when
  it has no work from the user or a teammate.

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
  - `list_issues` marks it `unowned: true` (in review, nobody on it);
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

## The flow

```mermaid
stateDiagram-v2
  [*] --> todo
  todo --> in_progress: claim_issue (ready, in scope)
  in_progress --> todo: release_issue, lease expired, stop, removal
  in_progress --> in_review: submit_issue (claim kept)
  in_review --> done: review passed, then complete_issue, a merge or the user
  in_review --> in_progress: the reviewer sends it back (update_issue)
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
- Project scoping, the SuperAgent's own tools, plan-only agents, and the prompt line.
