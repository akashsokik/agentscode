# ACH-116 Sidebar look pass: demo

This is a demo only; web/ is unchanged. The left sidebar today, then three options for the user to pick from before the build.

- **Every screen is the real app** (main a87f908) at the default 200 px sidebar, dark and light.
- **Each option** is a small patch to web/sidebar/Sidebar.tsx (`options/a.patch`, `b.patch`, `c.patch`). The options are cumulative: B includes A, and C includes B.
- **No new component:** the options change class strings on today's primitives (RailSection, RailAction, railRow, railSlotRow and railRowState) and remove two shortcut hints in C.
- **Open it:** `index.html` puts every variant side by side (`?theme=light`).
- **Rules kept:**
  - ACH-D143: the top order.
  - ACH-D149 and ACH-D150: the accordion and its order.
  - ACH-D142: the Machines row.
  - ACH-D146: "machine".
  - Flat, with no shadows, no single-sided coloured borders, and one-line rows.

Sources: MonoCode at github.com/hardbeat920/monocode (09d0443). "Native" means its shipped GPUI app, under `crates/monocode-gpui/src/`. "React" means `src/`, which PodCode's sidebar was first ported from.

## The build

The user picked option A only (ACH-D151): `options/a.patch` is applied to web/sidebar/Sidebar.tsx on
`feat/ACH-116-sidebar-a`; B and C are not built. Pinned by tests/sidebarLook.test.ts, with
tests/sidebarAgents.test.ts and tests/sidebarSections.test.ts updated to the new values.

`app/` holds the built sidebar at 200 px, dark and light, from a plain vite build of that branch
through the same harness (`shots.mjs built <dist>`, files renamed from `built-*`). web/ and shared/
match this demo's base (a87f908) apart from the patch, and the light screens are byte-identical to
`a-*-light.png`. The dark ones differ only where the working spinners turn; a second capture of the
same build differs from the first in the same places.

## What is weak today (web/sidebar/Sidebar.tsx at a87f908)

1. **The folded headers rest at the foot.**
   - The open section takes all the room left (`flex-1`, :467). With Agents open, Projects, Channels and Machines sit about 400 px below the last agent, next to About you.
   - With Machines open, all four headers are at the top. So the headers move between the foot and the top as the open section changes.
   - MonoCode folds sections in place; nothing stacks at its foot except fixed footers (native sidebar_list.rs:324, session_groups.rs:1320-1326).
2. **Hover and selected look alike.**
   - Selected is `bg-selection-strong` (:521): 12% in dark but only 7% in light. Hover is `bg-content/5` and also brightens the text.
   - In the screenshots the hovered Bo and the selected Cy are hard to tell apart, most of all in light.
3. **The section header is light and its count runs into its mark.**
   - The header is `text-xs font-normal` (:476) over a 30 px block (`pb-1.5 pt-1`, :468).
   - The count (`text-content/30`, :481) is followed at once by the folded mark (:482). Agents with one waiting reads "8 1".
   - Three folded headers in a row each show a spinner.
4. **The top items outweigh the lists.**
   - SuperAgent, Issues, Pull requests and Comms are `text-content/75` (:357), brighter than the list rows (content/65). They read as the main content.
   - At 200 px the shortcut hints ⌘N (:778) and ⇧⌘Space (:792) take about a third of their rows.
5. **The sections start right under Comms.**
   - The top block ends with `pb-2` (:790), and the first header begins at once (:802). With no break, the Agents header reads like a fifth top item.
   - MonoCode leaves 12 px there (native sidebar_list.rs:635; React `pb-3`, Sidebar.tsx:4321).
6. **Rows are 30 px** (:505, :517), slightly denser than MonoCode's 32 px rows (native shell.rs:6437-6443; React ProjectRail.tsx:981 `h-8`).

## Options

### A. MonoCode values (layout as today)

| # | Change (Sidebar.tsx) | From → to | MonoCode source |
|---|---|---|---|
| A1 | Top items (RailAction, :357) | `text-content/75` → `text-content/50`, bright on hover or when active | native sidebar_list.rs:760-766 (ink 0.5, 1 on hover or selected); React RailAction.tsx:61 |
| A2 | Section header (RailSection, :468, :476) | a 30 px block, `font-normal` → one 28 px row (`h-7`), `font-medium` | native theme.rs:418-428 `section_label`: 28 px, 12 px medium, ink 0.5 |
| A3 | Gap before the sections (:802) | 8 px → 12 px (`pt-1` added) | native sidebar_list.rs:504 (12 px gap), :635 (pb 12); React Sidebar.tsx:4321 `pb-3` |
| A4 | Row height (railRow :505, railSlotRow :517) | `h-[30px]` → `h-8` (32 px) | native shell.rs:6437-6443 (h32); React ProjectRail.tsx:981 (`h-8`) |
| A5 | Hover and selected (railRowState, :521) | selected `bg-selection-strong` → `bg-content/10`; hover keeps `bg-content/5` but no longer brightens the text | native shell.rs:6464-6466: active fill 0.10, hover fill 0.05, no text change |

### B. Headers in place (A, plus)

| # | Change | From → to | MonoCode source |
|---|---|---|---|
| B1 | The open section (RailSection, :467) | `flex-1` → no grow. The folded headers follow the open list in their order. The empty room falls below them, above About you. A long list still scrolls on its own. | native sidebar_list.rs:324 and session_groups.rs:1320-1326 (folders fold in place; nothing stacks at the foot); React MonoRailSection.tsx:99, :110 (sections in flow, `mb-2` apart) |

The ACH-115 demo the user approved showed folded headers resting at the foot. B changes that picture, so it is the user's call. The accordion itself is unchanged (ACH-D149): one section open, a header click opens it, and + stays.

### C. Quiet (B, plus)

| # | Change | From → to | Source |
|---|---|---|---|
| C1 | Shortcut hints in the rail (:778, :792) | ⌘N and ⇧⌘Space are removed from the rows. The Search button's tooltip already names its shortcut. | ACH-D81 asked for no shortcut hints in Settings; C carries that to the sidebar. This is the user's call. |
| C2 | Count and folded mark (:481-482) | The count follows the title. → The folded header's one mark and its count sit together at the header's right end, before +, the count in 11 px content/40. The mark is at 70% opacity, so three spinners in a column read quieter. | native session_groups.rs:1326, React Sidebar.tsx:4634 (a folder's count at its right, 11 px, ink 0.4) |

## Screens

Each screen has a dark and a light PNG, 400x1680 (200x840 at 2x), cropped to the sidebar.

| Variant | Agents open: Cy selected, Bo pointed at, Max needs you, Jun unread | Machines open: Dee selected, Hal pointed at, Studio offline and folded |
|---|---|---|
| Today | `today-agents-{dark,light}.png` | `today-machines-{dark,light}.png` |
| A | `a-agents-{dark,light}.png` | `a-machines-{dark,light}.png` |
| B | `b-agents-{dark,light}.png` | `b-machines-{dark,light}.png` |
| C | `c-agents-{dark,light}.png` | `c-machines-{dark,light}.png` |

## Also seen, not proposed

- **MonoCode's default sidebar is 260 px** (native workspace.rs:327; min 200, :573). PodCode's is 200 px (Sidebar.tsx `useColumnWidth('nav', 200, 168, …)`). At 200 px the top items and the hints are what crowd.
- **MonoCode fades its list at the edges** (28 px at the top and 40 px at the bottom, native sidebar_list.rs:150-152). It is not in these options.
- **Zed** has no fixed row height either: its project panel rows are `rounded_sm` with 12 px indent steps (crates/ui/src/components/list/list_item.rs).
- **Linear** publishes no sidebar measurements. Its 2025 refresh made the sidebar "a few notches dimmer" so the content leads (linear.app/now/behind-the-latest-design-refresh). A1 does the same here.

## Rebuild

From the repo root, with node_modules, and Chrome headless on port 9416 (or set CDP_PORT), with its own profile:

```
for v in today a b c; do node docs/demos/ACH-116/capture/build.mjs $v /tmp/ach116-$v-dist; done
for v in today a b c; do node docs/demos/ACH-116/capture/shots.mjs $v /tmp/ach116-$v-dist; done
```

`build.mjs` extracts main a87f908's web/ into a temporary folder (`git archive`), applies the option's patch there, and runs vite. The repo's web/ is never touched. `capture/app.mjs` serves the build through Chrome's request interception with the data in `capture/fixture.mjs` (no PodCode server), as the ACH-96 demo does.
