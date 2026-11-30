# ACH-123: the awareness level "off" reads "Own project, this machine" (ACH-D160)

Since ACH-122, awareness `off` no longer means nobody. Agents still see, message and delegate to
teammates on their own projects on this machine (server/comms/mailbox.ts `visible()`). Only `off`
hides the paired machines' agents (`sees()`). So Settings > Messaging now names the level
"Own project, this machine", and the row's line says what the level picked lets an agent reach.

What changed:
- **Labels:** "Nobody" becomes "Own project, this machine". "Same project" and "All projects" are
  unchanged.
- **Stored values:** they stay `off`, `project` and `all`, so a saved setting still works.
- **Row line:** one per level, in place of the index's single line.
  - Own project, this machine: "Teammates on their own projects, on this machine only; replies and
    shared channels always get through"
  - Same project: "Teammates on their own projects, plus your other machines' agents; replies and
    shared channels always get through"
  - All projects: "Every agent, here and on your other machines; replies and shared channels always
    get through"
- **Server:** the refusal for an unknown level names the three levels as Settings does.
- **README and search:** the README's two Settings lines now name the levels this way. Search finds
  the row by "own project" or "this machine", and no longer by "nobody".

## Shots

The shots come from vite builds of main 5750d64 (`before`) and of this branch (`after`), with
ACH-121's harness and demo data. The row is clipped at 2x. `page-*` is the whole Messaging page.

| Shot | What it shows |
|---|---|
| `row-before-off-dark.png` / `row-after-off-dark.png` | The row with "off" picked: "Nobody" and the old line, then "Own project, this machine" and its line |
| `row-before-off-light.png` / `row-after-off-light.png` | The same, in light |
| `row-before-project-dark.png` / `row-after-project-dark.png` | "Same project" picked |
| `row-before-all-dark.png` / `row-after-all-dark.png` | "All projects" picked |
| `page-before-off-dark.png` / `page-after-off-dark.png` | Settings > Messaging, with "off" picked |

## Retake

From the repo root, with node_modules, and Chrome headless on CDP_PORT (default 9421) with its own
profile. No PodCode server runs.

```
npx vite build --outDir /tmp/ach123-after --emptyOutDir     # and main's build as /tmp/ach123-before
node docs/demos/ACH-123/capture/shots.mjs /tmp/ach123-before before
node docs/demos/ACH-123/capture/shots.mjs /tmp/ach123-after after
```
