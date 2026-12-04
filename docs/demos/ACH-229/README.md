# ACH-229: the loading mark in place (before and after shots)

The build of ACH-D192, whose look was approved in the ACH-227 demo (384dba6). The app's loading mark is
the dots engine's thinking motion, in the neutral text colour.

PNGs are in `png/`. The capture kit took them offscreen at 2x, frozen at one moment (ALL-D20). Each shot
also comes as a crop per context: `-comms`, `-list`, `-buttons`, `-statusbar`, `-sizes` and `-agents`.

| Shot | What it is |
|---|---|
| `before-dark`, `before-light` | main at 3175662: the radial-tick spinner. |
| `after-dark`, `after-light` | This branch. |
| `before-reduce`, `after-reduce` | Reduce motion on, so each mark shows its still glyph. |

At 12 px under Reduce motion (`*-reduce-agents.png`), the coarse still glyphs change for agent marks too.

| Motion | Before | After |
|---|---|---|
| Thinking | blank | the centre dot |
| Reading | blank | two lines |
| Editing | a ragged block | a ragged block, sampled from the inner dots |
| Running | the centre 2x2 | the diagonal cross |

The coarse field now samples each glyph's inner dots. A glyph that still comes out blank shows the
centre dot. That keeps all four distinct (ACH-171), and none of them blank (ACH-D192).

The page (`page.tsx`) uses only the real components that both main and this branch export:
- `DelegationRow`, for a delegation at work;
- `InboxCard` with `StatusText` pending;
- `SecondaryButton` and `HeaderButton` with `busy`;
- the status bar's refresh slot;
- `StatusMark` pending at `size-3`, `size-3.5` and `size-4`;
- the four agent motions at 12 px in an agent colour.

So the same page builds against each.

## Build and shots

```sh
node docs/demos/ACH-229/build.mjs                       # after: assets/, from this branch's web/
# before: copy this folder into a worktree of main, then build it from there into before/ here
OUT_DIR=<this folder>/before/assets node docs/demos/ACH-229/build.mjs
cp index.html before/index.html
node scripts/capture-kit/shot.ts <options.json>
```

The options:
- `path`: `/demos/ACH-229/index.html` (or `before/index.html`), with `?theme=dark|light&freeze=1`, plus
  `&reduce=1` for the Reduce motion shot;
- `crops`: `section:nth-of-type(1..6)`;
- size: 820 x 800 at scale 2.

The bundles are not committed (they are about 1 MB each); the PNGs are the record.
