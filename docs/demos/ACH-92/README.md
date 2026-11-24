# ACH-92: create and delete agents on a paired Mac, from this Mac (demo)

Part of ACH-84. Under ACH-D128 (full parity, which replaced ACH-D127), an agent on a paired Mac is
made and removed from this Mac like one here. This is the demo for the user's OK; web/ is not
changed until then.

Branch `feat/ACH-92-remote-create-delete-ui`, on Hal's contract commit ad30f18
(`feat/ACH-92-remote-create-delete`): shared/remote.ts, shared/machines.ts and
docs/ACH-88-client-api.md.

## How the demo is made

These are screenshots of the real app, not a drawing. The ACH-86 demo was hand-written HTML; this
one uses the ACH-88 harness instead, because almost every screen is an existing component:

- `next.patch` is the web/ change this demo proposes. `capture/build.mjs` applies it to the app as
  committed (`git archive HEAD`) in a temporary folder and runs a vite build. Once the demo is
  approved, the build applies the same patch to web/.
- `capture/app.mjs` serves that build through Chrome's request interception and answers `/api`
  from `capture/fixture.mjs`. A stand-in WebSocket hands over the snapshot, and the events a real
  server sends after a create (`project`, `agent`) or when a Mac goes away (`machines`).
- `capture/scenarios.mjs` replays each screen through the real flow: New agent, the Machine row,
  Add project, Create. Nothing is put on screen by hand.

No PodCode server runs, and nothing listens on 4320.

## What changes, and what is reused

No new component. Each change is a prop or a row on an existing one:

| Where | Reused as it is | What this adds |
| --- | --- | --- |
| New agent (`web/dialogs/NewAgentDialog.tsx`) | `Modal`, `Group`, `Row`, `Select` (option `icon`, `hint`, `disabled`), `SecondaryButton`, `PRIMARY`; every row it has today | A **Machine** row (`Row` + `Select`): This Mac, or each paired Mac. A Mac that can't take an agent stays listed but can't be picked, with a quiet word why: its state ("unreachable"), or "update needed" when its PodCode has no `agents:create` capability. With a paired Mac chosen, the projects, engines (path and version "on <machine>") and models are that Mac's. **Every other row stays**: Role, Access, Workspace (worktree, MCP), Soul, First task (ACH-D128, ACH-D129). If that Mac goes away while the dialog is open, the footer's problem line (where the engine's problem shows today) says so, and Create agent waits. |
| Projects picker (`web/dialogs/ProjectsPicker.tsx`) | The picker: All projects or Choose, chips, the search-and-tick list, the agent counts | `addLabel`, so its last row reads "Add project on <machine>…", matching "Add project…" here. All projects (no project) works on a paired Mac too. |
| Add project (`web/dialogs/AddProjectDialog.tsx`) | The same dialog: the path field (type a path and press Enter), the folder list, Up one folder, Display name, Open this folder, the error line | A `machineId` prop. The list comes from `GET /api/machines/:id/folders` (`RemoteFolderListing`). It starts at that Mac's home, never goes above it, shows folders only (no code-project marks: the listing has none), and says when it is `truncated`. A refused folder shows the server's reason in the existing error line, and Open this folder waits. There is no Create this folder in this slice (Dee: it can come in ACH-93). |
| Sidebar (`web/sidebar/Sidebar.tsx`) | `RailSection` and its `+` (`onAdd`), `AgentRailRow` (one 30px line, ACH-D66), `AgentMenu` with `MenuRow` | The Mac's section gets the `+` that the Agents section has: "New agent on <machine>", only while that Mac is connected and can do it. The section shows even before that Mac's first agent. Its agents' menu gets **Remove agent…**, the local row, while that Mac has `agents:delete`. It is never shown for that Mac's SuperAgent. |
| Remove (`web/dialogs/RemoveAgentDialog.tsx`) | Unchanged: the same confirm, the worktree `Segmented` Keep (the default), Remove, Discard | Nothing. |
| `web/api.ts`, `web/remote/machines.ts`, `web/App.tsx` | | `createAgent` and `addProject` take `machineId`; `machineFolders`; `canDo`, `targetHint`, `machineEngines`; `MACHINE_WORDS` moved from Sidebar.tsx; the dialogs carry the machine. |

Two wording choices, both to match what is here today:
- the menu row is "Remove agent…", the local one, rather than "Delete", because it opens the same
  confirm;
- the picker row is "Add project on <machine>…", like the local "Add project…".

The paired Mac's agents still hide Dream now and Agent settings in their menu. Those come with their
own tickets (ACH-D129, ACH-D130), not this slice.

The machine is called "Office Mac mini", a made-up friendly name with no ".local" (ACH-D135), so
the screenshots carry no personal name. Paths are `/Users/demo` here and `/Users/mini` there.

The sidebar here is the ACH-88 one: the Mac's section sits between Agents and Projects. ACH-D135
moves paired Macs under a Machines section after Projects, each machine nested and collapsible.
That is its own work; this flow's two sidebar parts (the machine's `+` for New agent, and Remove
agent… in its agents' menu) move with the rows.

## Screens

Each screen has a dark and a light PNG at 2480x1680 (1240x840 at 2x).

| # | Screen | Dark | Light |
|---|---|---|---|
| 01 | New agent: the Machine list. This Mac, the Mac mini; an iMac on an older PodCode and a Mac mini that is away, listed but not offered | `01-machine-list-dark.png` | `01-machine-list-light.png` |
| 02 | The Mac mini chosen, with All projects (no project), its engine and its default model | `02-no-project-dark.png` | `02-no-project-light.png` |
| 03 | Choose: the Mac mini's projects, and "Add project on Office Mac mini…" | `03-machine-projects-dark.png` | `03-machine-projects-light.png` |
| 04 | Add project on the Mac mini: its folders, from its home | `04-add-folder-dark.png` | `04-add-folder-light.png` |
| 05 | Add project by path: `/Users/mini/Workspace/scratch` typed in | `05-add-by-path-dark.png` | `05-add-by-path-light.png` |
| 06 | Back in New agent with scratch chosen: name, engine, and the Mac mini's models | `06-name-engine-model-dark.png` | `06-name-engine-model-light.png` |
| 07 | Created: Nia in the Mac mini's sidebar section, open, "scratch on Office Mac mini" | `07-sidebar-dark.png` | `07-sidebar-light.png` |
| 08 | A Mac mini agent's menu: Remove agent… | `08-agent-menu-dark.png` | `08-agent-menu-light.png` |
| 09 | The same confirm as here: the worktree Keep (the default), Remove or Discard | `09-remove-confirm-dark.png` | `09-remove-confirm-light.png` |
| 10 | The Mac mini goes away with New agent open: the footer says so, Create agent waits, its section dims and loses its `+` | `10-error-unreachable-dark.png` | `10-error-unreachable-light.png` |
| 11 | A folder the Mac mini refuses (`~/Library`): its reason, and Open this folder waits | `11-error-folder-refused-dark.png` | `11-error-folder-refused-light.png` |

## Open with Hal (none blocks the demo)

- **`engines` on MachineView.** The other Mac's `snapshot.engines`, beside `models`, for the
  Engine row and its "Not installed on <machine>" problem. The demo reads `machine.engines`, and
  treats null as unknown: no claim either way.
- **Error codes.** The refused folder (the demo uses `folder-refused` and shows the server's message
  as is), and a create or delete while that Mac is away or too old.

## Rebuild and check

From the repo root, with node_modules, and Chrome headless on port 9392 (or set `CDP_PORT`):

```
node docs/demos/ACH-92/capture/build.mjs /tmp/ach92-demo-dist
node docs/demos/ACH-92/capture/shots.mjs /tmp/ach92-demo-dist    # the 22 PNGs
node docs/demos/ACH-92/capture/check.mjs /tmp/ach92-demo-dist    # the rules
```

`check.mjs` first breaks each rule and confirms it is caught (ALL-N16), then runs every rule on all
11 screens, dark and light:
- from ACH-88: no box, text or drop shadow; no single-sided coloured border; no shortcut hints; every
  sidebar agent row is one 30px line; a machine's state word is quiet; no text is cut off in the
  dialogs, lists and menus;
- New agent on a paired Mac has every row it has here (ACH-D128);
- a Mac that can't take an agent is listed with a word why and can't be picked; Create agent waits
  while the chosen one is away; an away Mac's section offers no New agent;
- the projects listed are that Mac's, with "Add project on <machine>…";
- a paired Mac's folders: from its home, folders only, no Create this folder, and a refused folder
  can't be opened;
- a paired Mac's agent is removed like one here: Remove agent… in its menu, and the same confirm with
  Keep, Remove and Discard, starting at Keep.
