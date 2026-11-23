# ACH-79 build: the terse Overview, option B

Built from the approved demo (docs/demos/ACH-79 at a87a30c on feat/ACH-79-terse-overview-demo;
ACH-D110, ACH-D111). Branch feat/ACH-79-terse-overview-build, base local main 54084df (same as
origin/main).

Not touched: Issues, Comms, Work, the tab strip, RightPanel.tsx, the top bar (ACH-D104, ACH-D105).

## What changed

The team view (the SuperAgent's Overview)
- "Needs you" first, and only when something waits.
- "Team" with its count. Agents at work are listed, one line each: avatar, name, issue chip, task,
  and how long (longest first). An agent stopped with an error is listed too. The idle ones fold
  into one line, "Idle 6", which unfolds on a click (most recently active first).
- An agent that waits on you is named under "Needs you" and not again in the list.
- "Produced today": one line per kind with its count. Reports say how they ended ("8 passed ·
  1 failed", the failure in red). A kind unfolds to its latest five, then "N more in Work" (or in
  Comms, for reports). The team's uncommitted work unfolds to whose it is.

One agent's Overview
- The state on one line ("Working · 14m", "Waiting for you · 6m", "Idle · finished 26m ago").
- The task on one line with its issue chip; it opens to the whole task and what it is doing now.
  An idle agent shows how its last report ended, or "Last result", which opens to the text.
- Message, Stop while it works, Open branch: one line, also at 280px.
- "Produced", counted by kind as above.

Every row opens in place for the full text. Nothing in a closed row is a sentence.

Report rows and the issue key
- The server now gives each produced report the issue of the handoff it answers
  (`AgentProduced.reports[].issueKey`, server/produced.ts). It is read from the handoff's own record
  (`Delegation.issue`, ACH-D41) through the report's `replyTo`. No git call is involved, and nothing
  is guessed from the words of the task or the report.
- A report whose handoff named no issue, or whose handoff is no longer kept, has no key: its row
  says "Passed · report to SuperAgent".

Files
- web/right/AgentOverview.tsx (rewritten), overviewModel.ts (rewritten: `producedGroups`,
  `reportCounts`, `teamSplit`, `agentIssue`, `startOfDay`), overviewPresentation.ts, overviewData.ts.
- server/produced.ts and shared/types.ts: the report's `issueKey`.
- Removed with the old Overview: its two-line member rows and report paragraphs, `outputRecords`,
  `overviewOutputRecords`, `producedSummary`, `memberStatus`, `teamCounts`, and
  web/right/overviewText.ts (`emptySections`, which nothing used any more).

Primitives used, none new: `PanelSection`, `PanelRow`, `AgentAvatar`, `StatusMark`, `IssueKeyChip`,
`ChipButton`, `TextButton`, and the real `QuestionPrompt` and `ApprovalRow`. No exported component
was added, and PanelList.tsx is unchanged.

## Where the build differs from the demo

1. An approval keeps the real approval row (who, "needs your OK", the command, Allow and Deny),
   not the demo's one line. What you are asked to allow must be in view before you allow it.
2. A question shows "Another answer" (the real question's own custom answer) and no "Not now":
   an agent's question has no such action.
3. Opening a short question shows nothing more: a real question has no extra detail text. A
   question longer than two lines opens whole.
4. The link under an unfolded kind says "N more in Work" or "N more in Comms", not "Show all N in
   Work": it leads to where that kind lives.
5. The "Needs you" label is the Overview's own, with PanelSection's geometry: PanelSection has no
   warning colour and no "2 waiting".
6. The team's uncommitted work unfolds to whose it is when it is in more than one folder (the demo
   drew it as a line that did not open).
7. An idle agent with no report shows "Last result" and the time; the text opens on a click.
8. The SuperAgent's header says "All projects": it is what the real header says.
9. The server returns at most ten of each kind for an agent, so one agent's count stops at 10.
   The team's "today" is since local midnight.

## Checks

- npm run typecheck: passes.
- npm test: 1215 pass, 0 fail. tests/overviewOutputRows.test.ts (the counts, the fold, the
  needs-you ordering, the issue of an agent), tests/overviewData.test.ts (the report's issue key),
  tests/tabContent.test.ts (the markup), tests/overviewPresentation.test.ts.
- npx vite build: passes.
- Browser check on the built UI (check.mjs, the demo's check ported): 32 checks, all pass. Ten
  self-tests first break a copy of the Overview and expect each rule to be caught. Then the rules
  hold in 100 views (team and agent, four states, what opens; dark and light; 360 and 280px):
  one line per item (only a waiting question may take a second), no prose in a closed row, names,
  states, counts, chips and buttons never cut, chips whole with their mark, flat, nothing outside
  the panel, no model names, no step bars, "Needs you" first and only when something waits. And
  the behaviour through the real API: the fold opens and closes, the counts per state, a failure
  red in the count, report rows by issue, a report and a member opening in place, the task text
  dropping out at 280px, answering a question and allowing an approval.

## Screenshots

From the built UI on a temp data dir (OSI-N5), dark and light (`-light`).

- compare/: the approved demo above the built app: team-360, team-280, agent-360, agent-280,
  on-demand, each as -dark.png and -light.png.
- shots/: team-idle, team-busy, team-needs, team-day, agent-idle, agent-working, agent-task-open,
  agent-needs-you, agent-day (each at -360 and -280); open-member, open-idle-unfolded,
  open-question, open-reports (360).

## Running it again

    npx vite build --outDir /tmp/ach79-dist --emptyOutDir
    ACH79_INFO=/tmp/ach79.json node docs/demos/ACH-79/build/fixture.mts /tmp/ach79-dist
    # headless Chrome with --remote-debugging-port=9333, then, each on a fresh fixture:
    node docs/demos/ACH-79/build/shots.mjs /tmp/ach79.json /tmp/ach79-shots
    node docs/demos/ACH-79/build/check.mjs /tmp/ach79.json

The fixture uses a temp HOME and data dir and a fake runner; it never touches real PodCode data.
A second loopback port switches the team's state (idle, busy, needs, day), in that order.
