# ACH-99 Sidebar sections: demo

Demo only, no app code. The left sidebar as four peer sections, in this order: Channels, Agents, Projects, Machines (ACH-D135). There are three options with four states each, in dark and light, for the user to pick before the build.

- **Open it:** `index.html` (`?theme=light` for light).
- **Rebuild from the repo root:**
  - `node docs/demos/ACH-99/capture/build.mjs` regenerates app.css and assets.js.
  - `node docs/demos/ACH-99/capture/shots.mjs` regenerates the PNGs. Start headless Chrome first, on port 9399.

## Sample data

| Section | Contents |
|---|---|
| Agents (this Mac) | 8 |
| Projects | 5 |
| Channels | 3 |
| Mac mini (connected) | 4 agents; Dee is working and selected |
| Studio (offline) | 2 agents |

The machine names are friendly versions of the real ones, with ".local" dropped: Office-Mac-mini.local shows as "Mac mini".

## Options

| | Option | Pitch |
|---|---|---|
| A | Fold and focus (recommended) | Every section folds by its chevron; an expand button beside + gives one section the whole list, with the rest folded at the foot, and the same button brings them back. |
| B | Segmented switch | A switch under Comms (All, #, Agents, Projects, Machines) picks one list to fill the sidebar; All shows every section, each folding on its own. |
| C | Preview and drill in | Long sections show four rows and "Show all 8"; drilling in replaces the lists with that section under a back row. |

## Screens

Each screen has `-dark.png` and `-light.png`.

| # | File | State |
|---|---|---|
| 01 | 01-a1-overview | A, all open, with the expand button shown on hover |
| 02 | 02-a2-folded | A, Channels and Projects folded, Mac mini folded |
| 03 | 03-a3-full | A, Agents expanded to the full sidebar |
| 04 | 04-a4-machines | A, Machines full: Mac mini open with Dee working, Studio offline and folded |
| 05 | 05-b1-overview | B, All |
| 06 | 06-b2-folded | B, sections folded |
| 07 | 07-b3-full | B, Agents segment |
| 08 | 08-b4-machines | B, Machines segment |
| 09 | 09-c1-overview | C, previews |
| 10 | 10-c2-folded | C, sections folded |
| 11 | 11-c3-full | C, Agents drilled in |
| 12 | 12-c4-machines | C, Machines drilled in |

## Reused primitives

All from web/sidebar/Sidebar.tsx unless noted:

- RailSection header: chevron, title, count, the folded-state mark, and the size-5 ghost button for +.
- AgentRailRow (ACH-D66): one line with one right slot.
- ChannelRailRow and ProjectRailRow.
- RailAction.
- SummaryMark, NeedsYouDot, and the pending StatusMark (web/ui/StatusMark.tsx).
- Segmented, for option B (web/mono/settings.tsx).

## What's new

- **Expand and back button (A):** the same ghost button as +, with the Maximize2 and Minimize2 icons from web/mono/icons.tsx.
- **Machine row:** an agent-row-sized header showing the Computer icon, the name, "offline" as quiet words (never a mark, ACH-D99), the count and a chevron. Its agents are nested at agent-row height.
- **"Show all N" row (C):** a quiet 26px row.

## Rules followed

- Flat, no shadows, no single-sided accents.
- No shortcut hints.
- One-line agent rows with quiet marks on the right.

## References

- **MonoCode:** RailSection already follows MonoCode's sidebar (ACH-D23).
- **Option A:** like VS Code's view containers, where views fold and one can be maximised.
- **Option B:** like a segmented scope switch.
- **Option C:** like Slack and Linear, which drill into a full list from a section.
