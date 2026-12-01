# ACH-138: project leads

The user picks at most one lead per project. The lead splits the project's work into claimable issues
(`create_issues`, ACH-133), workers claim them (ACH-131) and report back to the lead, and the lead
reports a rollup to the SuperAgent. A project with no lead, and any issue in no project, has the
SuperAgent standing in as lead, which is how it works today. Decisions: ALL-D18, ALL-D17, ACH-D166.
Built on docs/ACH-131-issue-claims.md; nothing there changes except who hears the updates.

This note covers slices 1 and 2: the data, the route, the routing and the prompts. The picker in the
app is a separate slice (Cy's demo first); "For the app" below says what it can rely on.

## Where the lead is stored

`Project` (shared/types.ts) gains one optional field:

```ts
/** The agent the user picked to lead this project (ACH-138, ALL-D18). None: the SuperAgent stands in. */
leadId?: string;
```

It is saved with the projects in state.json (server/store.ts writes each project whole) and goes out
in the snapshot and in every `project` event, so the app needs no new state. An older build ignores
the field and keeps it on disk. A paired device sees it too, read only: `project` is among the events
and the snapshot a paired device gets (server/remoteRoutes.ts `REMOTE_EVENTS`), and the route that
sets it is not on its surface.

## Who may set it

Only the user, and only on this Mac.

- **The route:** `PATCH /api/projects/:id/lead` with `{ leadId: string | null }`; `null` clears it. It
  answers with the project. It is behind the user's key like every app route (an agent's comms token
  gets 401) and is listed in `LOCAL_ONLY_ROUTES` (server/remoteRoutes.ts), so the remote listener
  never registers it.
- **Why its own path, not `PATCH /api/projects/:id`:** that route renames a project and is on the
  paired-device surface (`REMOTE_ROUTES`). A lead set there could be set from a paired device.
  `renameProject` keeps reading only `name`, so a `leadId` sent to it changes nothing. (The app's
  route helper serves GET, POST, PATCH and DELETE, so the verb is PATCH on the `/lead` path.)
- **One writer:** `manager.setProjectLead(projectId, leadId, by)` is the only code that writes
  `leadId` from a request. It takes who is asking, as the issue operations do (`retryIssue`), and
  refuses anyone but the user with 403: "Only the user picks a project's lead."
- **No tool sets it.** No agent or SuperAgent tool is added. A call to `set_project_lead` through
  `commsTool` (a name an agent could guess) is refused with 403 and the same sentence, for the
  SuperAgent and for any agent, before the "Unknown comms tool" check. `update_agent`, `take_action`
  and `create_agent` never touch a project's lead.

## Who can be a lead

`setProjectLead` checks, in this order:
1. the caller is the user (403);
2. the project exists (404);
3. it is not an agent on a paired machine (`isRemoteId`, 400), so a project's issue updates never
   leave this machine (ACH-D145), and the agent exists (404, "No agent with that id.");
4. it is not the SuperAgent (400: the SuperAgent stands in only when there is no lead, and ALL-D18 says
   the lead is not the SuperAgent);
5. it works on the project (`worksOn`: one of its chosen projects, or an agent on every project)
   (400).

**Decided: picking a lead does not change the agent's role.** The role stays what the user gave it.
- A role is the user's own setting with its own meaning elsewhere: the merge gate counts only reviewers
  the user made, claim prompts go to developers, testers and reviewers, and the role text is a large
  part of the prompt. Changing it as a side effect of the picker, and having to restore it when the
  lead is cleared, would move all of that silently.
- Being the lead of a project is its own fact, read from the project (`leadId`), and gives exactly
  three things: batch create there, the project's updates, and the lead section of the prompt.
- Everything else follows the role, unchanged: `delegate_task` stays with the Lead role and the
  SuperAgent, so a developer the user picks as lead cannot delegate; the user gives it the Lead role
  as well if they want that.
- **No claim prompts in its own project** (decided in review): a lead splits the work and its workers
  claim it, so PodCode never prompts a lead to claim an issue of a project it leads (`promptToClaim`).
  It may still `claim_issue` there by hand, and in its other projects it is prompted like its role.

**Batch create (`create_issues`), the one gate that changes** (server/manager.ts `createIssues`,
where `agent.role !== 'lead'` stood alone):
- in a project with a lead, only that lead creates a batch, whatever its role. Another agent with
  role Lead is refused with 403 naming the lead, so a project has one agent splitting its work;
- in a project with no lead (and for issues in no project), an agent with role Lead creates batches
  as today. This keeps today's leads working until the user picks one;
- plan-only agents are refused as before, lead or not;
- **needs:** a need on an existing issue writes a blocks relation into that issue. Where that issue's
  project has a lead, only its lead may do that; anyone else's batch is refused with 403 naming the
  lead, before anything is written. With no lead, the ACH-133 rule holds (an issue in one of the
  maker's own projects).

A plan-only agent can be picked (the user may want a lead that only plans); it hears the updates but
cannot batch-create until its autonomy changes.

## Routing

One rule decides who hears about an issue (`manager.leadFor(issue)`):

> the lead of the issue's project, if the project has one, the agent still exists, still works on the
> project and is not stopped; otherwise nobody, and the SuperAgent stands in.

```mermaid
flowchart LR
  W[Worker: claim, progress, submit, fail, done, report_result] --> F{issue's project has a lead?}
  F -- yes --> L[Lead: issueUpdates, opens its next turn]
  F -- no, or no project --> S[SuperAgent: watcher.note]
  B[batch_finished] --> F
  L -- rollup: send_message --> S
```

What follows the rule (all in `issueFeed`, server/manager.ts, the one place every issue change
reaches through `publishSuper`):

| What | With a lead | With no lead, or no project |
|---|---|---|
| Feed lines: claim, progress post, submit, failure, done | the lead's `issueUpdates` (`tellLead`); not the SuperAgent | the SuperAgent (`watcher.note`), as today |
| `batch_finished` | the lead: a line, plus one turn if it is idle (`wakeForBatch`); not the SuperAgent | the SuperAgent, and the agent that made the batch (a line and one turn), as today |
| A `report_result` logged on an issue (`logReportOnIssue`, ref `report:`) | a new feed line to the lead, unless the report was sent to the lead itself, or came from a paired machine | as today: no feed line; the report goes to whoever delegated |

- **No echo**, as before: nothing is sent to the agent that caused it.
- **A batch's creator** (`batch.leadId`) still hears its own batch when it is not the project's lead
  (a batch made before the lead was picked), as ACH-133 promised it. In a project with no lead that
  is today's behaviour unchanged.
- **Feed lines never start a turn.** Only `batch_finished` wakes anyone, and exactly one agent per
  batch: the project's lead, or with no lead the agent that made the batch. A creator that is not the
  lead gets its line unread, not a turn.
- **Paired machines (ACH-D145).** Nothing here crosses machines: a lead is always a local agent, mail
  from a paired machine is never passed to a lead, and a report a paired machine's agent sent back on
  a delegation is logged on the issue as before but makes no line for the lead.
- **The lead's rollup goes to the SuperAgent.** The turn `batch_finished` gives the lead now asks for
  it: a `send_message` to the SuperAgent with what was done, what failed or was canceled and what is
  left. The SuperAgent also still sees the lead's turn end (`turn:<id>`), like any agent's.

**What still goes to the SuperAgent in a led project.** It keeps the overview (ALL-D17), so these are
unchanged: a passed review ("merge it with take_action": only the SuperAgent merges), an issue in
review with nobody on it, turns that end or hit a problem, stalls and long turns, and the open-issues
list in its update turn. Only the per-issue chatter moves to the lead.

## Removal and fallback

`leadId` is cleared, and routing falls back to the SuperAgent at once, when the lead can no longer
lead:

- **Removed:** `remove` (the user, or the SuperAgent's undo of a create) clears every project it led.
- **Leaves the project:** a change to its projects (`setProjects`) that takes the project away.
- **The project is removed:** the setting goes with it.
- **Start:** a `leadId` naming an agent that is gone, or one that no longer works on the project, is
  cleared when the manager starts (`init`).

Removal, leaving and the start go through `reconcileLeads`, which tells the SuperAgent once per
project (`watcher.note`, key `lead-cleared:<projectId>`): "Dee led agent-comms-harness and was
removed. agent-comms-harness has no lead now, so you stand in: its issue updates come to you. Only the
user picks a lead."

**Unread updates are handed over at the switch** (`handOverUpdates`). A lead hears its lines at its
next turn, so some may be waiting when it stops leading. The ones it heard as a project's lead are
kept by project (`Agent.ledUpdates`, beside `issueUpdates`), and when it is stopped, removed, taken off
the project, or replaced or cleared by the user, they go to whoever leads the project from then on:
the new lead, else the SuperAgent (`watcher.note`, one entry per line, after the notice, keyed
`lead-update:<agentId>:<handedAt>:<n>` by the claim clock). They leave
its own list, so when a stopped lead is restarted it gets only what happens from then on, and nothing
is told twice. A line of a project it still leads comes straight back to it. Lines it holds as the
maker of a batch in a project it does not lead stay its own.

**Decided: a Stop does not clear the lead; the SuperAgent stands in while it lasts.**
- PodCode has no "stopped for good" other than removal. A Stop (the user's, or `stop_agent`) holds
  only until the user gives the agent a new task (`stoppedByUser`). Clearing `leadId` on every Stop
  would make the user pick the lead again each time they interrupt it.
- So the pick stays, and `leadFor` skips a stopped lead: updates go to the SuperAgent from that moment,
  and back to the lead when the user restarts it. The SuperAgent is told once per stop (key
  `lead-stopped:<agentId>:<stoppedAt>`, so a later stop is told again): "Dee, lead of
  agent-comms-harness, was stopped. You stand in as its lead until the user restarts Dee."
- A stopped lead is not woken for `batch_finished` (as today); the SuperAgent hears that batch instead.

The SuperAgent can never set a lead. It can stop a runaway lead, as it can stop any agent, and then
stands in; that is its existing power, and the user sees it in the decision log.

## Prompts

Before and after are quoted in full in the slice 2 report. The changes:

1. **A `leads` section** in every agent's changeable instructions (server/agents/runner.ts
   `CONTEXT_SECTIONS`, next to projects, soul, autonomy, memory, user and refs). The manager builds
   it per agent (`promptContext`), so it follows a pick at the agent's next turn through the path that
   already refreshes a changed section mid-session ("Since this session started, the following
   changed"). It says:
   - to a lead: which projects it leads, that it splits their work with `create_issues`, that its
     workers' updates and `batch_finished` come to it, that it reports a rollup to the SuperAgent, and
     that it does not merge;
   - to a worker: who leads each of its projects ("its lead hears your claims, progress and results;
     bring blockers to it"), or that the SuperAgent stands in;
   - to the SuperAgent: who leads which project, which ones it stands in for, and that only the user
     picks a lead.
2. **The Lead role text** (shared/roles.ts): one sentence on the chain: workers report to their
   project's lead, a lead reports to the SuperAgent.
3. **The SuperAgent's role text** (shared/roles.ts, after the monitoring paragraph) and **its update
   turn** (server/superAgent.ts `updatePrompt`, the closing paragraph): leads split and follow their
   projects and report a rollup; it stands in where there is none; only the user picks a lead. The role
   text has a size budget (tests/superPrompt.test.ts), so it gains one sentence of 161 characters with
   no decision id (role 5240 to 5402, a fresh whole prompt 13065 to 13227, budgets raised to 5460 and
   13270); the leads section carries the rest, only when a project has a lead.
4. **The `batch_finished` turn** (`wakeForBatch`): "report to whoever asked for the work" becomes the
   rollup to the SuperAgent.

## For the app (not built here)

- Read `project.leadId` from the snapshot and `project` events.
- Set or clear with `PATCH /api/projects/:id/lead` and `{ leadId }` or `{ leadId: null }`; the answer is
  the project, and a `project` event follows.
- Offer only agents that work on the project and are not the SuperAgent; the server refuses the rest
  with 400 and a sentence the app can show.
- A cleared lead (removed, left the project) arrives as a `project` event without `leadId`.

## Files and functions

- shared/types.ts: `Project.leadId`.
- server/app.ts, server/remoteRoutes.ts: the route and its local-only line.
- shared/types.ts: also `Agent.ledUpdates`.
- server/manager.ts: new `setProjectLead`, `leadFor`, `reportWentTo`, `reconcileLeads`,
  `noteLeadStopped`, `handOverUpdates`, `leadsText`; small edits in `commsTool` (the refusal),
  `createIssues` (the gate, and needs), `issueFeed` and `wakeForBatch` (routing and the rollup),
  `feedLine` (a report), `tellLead` and `withIssueUpdates` (the led lines), `promptToClaim` (one
  condition), `remove`, `update`, `stop` and `init` (one or two calls each), and `promptContext` (one
  field). `removeProject` needs nothing: the setting goes with the project.
- server/agents/runner.ts: the `leads` section.
- shared/roles.ts, server/superAgent.ts (`updatePrompt`'s closing paragraph only): the texts.
- tests/superPrompt.test.ts: the role text's budget, with the measured sizes.

## Tests (tests/projectLeads.test.ts)

- The user sets and clears a lead over HTTP; it is saved and comes back from a new store.
- The SuperAgent or an agent setting it gets 403 (`setProjectLead` by them, and `set_project_lead`
  through `commsTool`); an agent's comms token on the route gets 401; the route is local only.
- An invalid lead is refused: an agent not on the project, the SuperAgent, an unknown agent or
  project, a malformed id.
- A report logged on an issue is told to the project's lead, not when it was sent to the lead itself,
  and makes no feed line where there is no lead.
- The prompts: the leads section for the lead, its workers and the SuperAgent, and each fixed wording.
- With a lead, a worker's update and `batch_finished` reach the lead and not the SuperAgent; with no
  lead they reach the SuperAgent; an issue in no project goes to the SuperAgent.
- A removed lead clears `leadId` and falls back to the SuperAgent, which is told once; the same when
  the lead leaves the project; a stopped lead keeps the pick while the SuperAgent stands in.
- The batch gate: the project's lead creates a batch whatever its role; in a led project another
  role-Lead agent is refused; with no lead a role-Lead agent creates one as today.
- From Kai's review: an agent on a paired machine is refused; a stopped or removed lead's unread
  updates pass to the SuperAgent, a replaced lead's to the new lead, and a restarted lead gets nothing
  twice; one wake per `batch_finished`, with a line for a creator that is not the lead; no claim
  prompts for a lead in its own project; the needs rule; paired-machine mail and reports are never
  routed to a lead.
- Each new guard is checked by removing it and seeing its test fail (reported with slice 2).
