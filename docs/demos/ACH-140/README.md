# ACH-140: the project lead picker, built (ACH-D169)

The approved ACH-138 demo (feat/ACH-138-lead-picker-demo, walkthrough 20261201-861642a7) built into
the app, on main 40ac523, which holds ACH-138's server side (Project.leadId and
PATCH /api/projects/:id/lead).

- **Lead row:** a new row in `ProjectMenu` (`web/sidebar/Sidebar.tsx`), which opens from the workspace
  column's ..., the project's rail row and its rail icon. It shows its value quietly: the lead, or
  SuperAgent. It opens a submenu (`SubmenuRow`/`Submenu` from `web/issues/issueParts.tsx`, ACH-D46)
  with None and then every agent that may lead it by the server's rule (worksOn): the project's own
  agents first, then all-projects agents, on this Mac. Never the SuperAgent or a paired machine's
  agent (Kai's MINOR 1). The value in force has the `current` fill.
  Picking sends `PATCH /api/projects/:id/lead {leadId}`, and None sends `{leadId: null}`. The server
  broadcasts the project, which the store upserts, so the sidebar updates with no reload.
- **"Led by" line:** one quiet line above the project's agents, in the group label's type:
  "No lead: the SuperAgent leads <project>" or "Led by <name>". These are words, not a status mark
  (ACH-D99).
- **"leads" tag:** on the lead's card, in its role slot ("Developer · leads <project>"). The slot
  gives way first, so the name line stays one line (ACH-D87). Its hover title has the full words.

The logic is in `web/sidebar/projectLead.ts`, tested in `tests/projectLeadPicker.test.ts`.

## Shots (780 x 560 at 2x, the demo's width)

| File | What it shows |
|---|---|
| `png/before-agents-{dark,light}.png` | main 40ac523: the project's agents, with no lead line |
| `png/before-menu-{dark,light}.png` | main 40ac523: the project menu, with no Lead row |
| `png/after-1-no-lead-{dark,light}.png` | "No lead: the SuperAgent leads agent-comms-harness" |
| `png/after-2-choosing-a-lead-{dark,light}.png` | The menu's Lead row (SuperAgent), with its submenu pointing at Gus |
| `png/after-5-all-projects-agent-{dark,light}.png` | The submenu lists the project's own agents (Gus, Ivy, Lux), then the all-projects agents (Fen, Ada, ...), pointing at Fen |
| `png/after-6-short-window-scrolled-{dark,light}.png` | A 420 px window: the Lead submenu stays inside it (its own `constrainHeight`, off by default for every other submenu) and scrolls; scrolled to the end, the last row (Mo) is reachable |
| `png/after-3-lead-set-{dark,light}.png` | After Gus is picked and the server's broadcast is fed: "Led by Gus", and Gus's card reads "Developer · leads …" (truncated at this width; the hover title has it whole) |
| `png/after-4-clearing-the-lead-{dark,light}.png` | The submenu with Gus in force, pointing at None |

`shots.log` holds the script's checks: the requests sent and the line and roles read after each
broadcast.

Retake: build main 40ac523 and this branch (`npx vite build --outDir /tmp/ach140-{before,after}-dist --emptyOutDir`), then
`CDP_PORT=<port> node docs/demos/ACH-140/shots.mjs /tmp/ach140-before-dist before` and the same with
`after`.
