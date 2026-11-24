# ACH-98: same-name agents across Macs (demo)

Part of ACH-84. ACH-D134 (the user's rule): where an agent's name shows, a paired Mac's agent whose
name another agent also has reads "Ada · Mac mini". Otherwise, and always for this Mac's agents, it
is just its name. Mentions and references resolve by agent id, never by name. This is the demo for
the user's OK; web/ is not changed until then.

Branch `feat/ACH-98-name-clash`, from main 7751a5f. The demo is drawn on Dee's ACH-99 sidebar
(329d991, ACH-D137): Channels, Agents, Projects, Machines, with each paired Mac's agents nested
under its row. The Mac's name comes from her `friendlyMachineName` (shared/machineName.ts), so the
paired Mac, whose host name is "Mac-mini.local", shows as "Mac mini".

## The build

The user approved the demo with option (b) (ACH-D138); it is built on main 3d9760f, which has
ACH-99's sidebar and friendlyMachineName.

- `shared/agentName.ts`: `nameQualifier` and `agentDisplayName`, the one rule, for the web and for
  the context an agent is sent about its mentions (Hal's part, stacked on this branch).
- `web/agentName.ts`: hooks over every agent this Mac knows. `web/ui/AgentName.tsx`: the name, then
  the Mac in quiet words, as the demo drew it.
- Where it shows: the @ picker, mention chips (resolved by id when sent), tab titles, pane headers,
  transcript turns and approvals, teammate messages, channel posts and members, the member picker,
  Comms, the Issues assignee and its list, the right panel's team rows and the Overview. The
  sidebar's machine groups stay plain; Sidebar.tsx is not touched.
- Tests: tests/agentName.test.ts.

The app's screenshots are in `app/`: the six screens of the patch from a plain vite build of the
branch (variant (a) was a hand-drawn comparison, so it has none). The same rules hold on them.

## How the demo is made

As in ACH-92 (docs/demos/ACH-92): screenshots of the real app, not a drawing.
- `next.patch` is the web/ change this demo proposes. `capture/build.mjs` applies it to 329d991
  (`git archive`) in a temporary folder and runs a vite build.
- `capture/app.mjs` serves that build through Chrome's request interception and answers `/api`
  from `capture/fixture.mjs`; a stand-in WebSocket hands over the snapshot.
- `capture/scenarios.mjs` types into the real composer and opens real panes.

## The change

One helper, `web/agentName.ts`, used where the name shows:
- `nameQualifier(agent, visible)`: the paired Mac's friendly name when another visible agent has the
  same name, case-insensitively, as mentions match names. It is null for this Mac's agents and for a
  unique name.
- `agentDisplayName(agent, visible)`: "Ada · Mac mini", or "Ada".

| Where | Reused as it is | What this adds |
| --- | --- | --- |
| The @ picker (`MentionPicker`, web/composer/Pickers.tsx) | Its agent rows: avatar, the match highlight, the role and project at the right | "· Mac mini" after the name, in quiet words (`text-content/45`, ACH-D99) |
| Mention chips (`ReferenceChip` via `MentionText`, web/ui/MentionText.tsx) | The chip, its glyph, and the same hover card as every chip (ACH-D58); it never shrinks or cuts its label (ACH-D97) | The label reads "@Ada · Mac mini" for the agent the mention resolved to, by id, when it was sent; the card says "Open Ada · Mac mini" |
| Tabs (`describeTab`, web/App.tsx) | The tab | Its title is `agentDisplayName` |
| Pane header (web/panes/AgentPane.tsx) | `PaneFrame`'s title | "· Mac mini" after the name, quiet |
| Sidebar (`AgentRailRow`) | Unchanged in variant (b), drawn; variant (a) would add the words here | See the question below |

No new component.

### A question for the user: the sidebar

D134 lists the sidebar, and its purpose is to tell apart agents that share a name. Under ACH-D135 a
paired Mac's agents always sit under that Mac's row, which already says "Mac mini". So there are two
readings, and the build waits for the user's pick:

- **(a) The rule as written** (screen 06): the nested row reads "Ada · Mac mini" too. It repeats
  the row above it, and in the sidebar's width it cuts the name to "Ada · Mac m…". The words were
  added to that row by hand for the screenshot; they are not in the patch.
- **(b) The machine row is the qualifier** (screen 05, and what the patch does): no suffix inside
  a machine group; the suffix stays wherever rows are not grouped by machine (the picker, chips,
  tabs and pane headers here, and Comms, Issues and channel members in the build). Dee leans to (b),
  but it reinterprets the user's decision, so it is the user's call.

### Two more notes

1. **"Mentioned in this message"** is not drawn anywhere on screen. It is the context the server
   adds to the receiving agent's prompt (`mentionContext` in shared/mentions.ts, called by
   server/manager.ts and server/comms/channels.ts). For Cy's message on screen 03 it would read:
   - today:
     ```
     - @Ada: the agent Ada (agent id ada, Developer, all projects).
     - @Ada: the agent Ada (agent id mach_1a2b3c4d--ada, Developer, project agent-comms-harness at /Users/mini/Workspace/agent-comms-harness).
     ```
   - with ACH-98:
     ```
     - @Ada: the agent Ada (agent id ada, Developer, all projects).
     - @Ada · Mac mini: the agent Ada on Mac mini (agent id mach_1a2b3c4d--ada, Developer, project agent-comms-harness at /Users/mini/Workspace/agent-comms-harness).
     ```
   That change is in shared/ and server/, which Hal owns.
2. **Both Macs have a SuperAgent**, so the rule gives "SuperAgent" and "SuperAgent · Mac mini" in
   the picker (screen 01). The sidebar never lists the paired Mac's SuperAgent (machineRailAgents).

## Screens

Each screen has a dark and a light PNG at 2480x1680 (1240x840 at 2x).

| # | Screen | Dark | Light |
|---|---|---|---|
| 01 | The @ picker on Cy: both Adas and both SuperAgents name the Mac on the paired Mac's; Hal and Kai stay plain | `01-picker-all-dark.png` | `01-picker-all-light.png` |
| 02 | "@Ad": this Mac's Ada, and Ada · Mac mini | `02-picker-clash-dark.png` | `02-picker-clash-light.png` |
| 03 | A sent message: @Ada, @Ada · Mac mini (each resolved by id when sent) and @Hal, plain | `03-message-chips-dark.png` | `03-message-chips-light.png` |
| 04 | The Mac mini Ada's chip, pointed at: the same hover card as any chip | `04-chip-hover-dark.png` | `04-chip-hover-light.png` |
| 05 | Variant (b): both Adas open; the sidebar lists Ada under Agents and Ada under the Mac mini's row, plain; the Mac mini's tab and pane header say Ada · Mac mini | `05-sidebar-header-dark.png` | `05-sidebar-header-light.png` |
| 06 | Variant (a): "· Mac mini" on the nested row too (drawn by hand) | `06-sidebar-literal-dark.png` | `06-sidebar-literal-light.png` |
| 07 | No clash: this Mac has no Ada, so the Mac mini's Ada is plain in the picker, the tab, the header and the sidebar. The message's first @Ada, whose agent is gone here, is greyed: chips resolve by id | `07-no-clash-dark.png` | `07-no-clash-light.png` |

## Rebuild and check

From the repo root, with node_modules, and Chrome headless on port 9398 (or set `CDP_PORT`):

```
# The app (app/): the branch as it is
npx vite build --outDir /tmp/ach98-app-dist --emptyOutDir
ONLY=picker-all,picker-clash,message-chips,chip-hover,sidebar-header,no-clash node docs/demos/ACH-98/capture/shots.mjs /tmp/ach98-app-dist docs/demos/ACH-98/app
node docs/demos/ACH-98/capture/check.mjs /tmp/ach98-app-dist

# The demo as approved: 329d991 with next.patch
node docs/demos/ACH-98/capture/build.mjs /tmp/ach98-demo-dist
node docs/demos/ACH-98/capture/shots.mjs /tmp/ach98-demo-dist    # the 14 PNGs
node docs/demos/ACH-98/capture/check.mjs /tmp/ach98-demo-dist    # the rules
```

`check.mjs` first breaks each rule and confirms it is caught (ALL-N16). It then runs every rule on
the six screens of the patch, dark and light; screen 06, variant (a) drawn by hand, is not held to
them:
- from ACH-88: no shadows, no single-sided coloured border and no shortcut hints, on the picker,
  the chips and the agent rows; every sidebar agent row is one 30px line;
- no name is cut off: picker names, sidebar rows and chip labels show whole, and chips never shrink
  (ACH-D97);
- the Mac is named on a clash, only on its own agent, in quiet words. The rule reads the snapshot to
  find which names clash, then checks every picker row, chip, tab, pane header and sidebar row:
  - a Mac is named only where the name clashes, and by its friendly name;
  - this Mac's agent stays plain, and the paired Mac's does not;
  - sidebar rows stay plain (variant (b), as the patch draws it);
  - the Mac's words are quiet.
