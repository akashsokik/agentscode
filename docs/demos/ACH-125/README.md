# ACH-125: Home's background gathers into the new logo head (demo)

Approved as solid (ACH-D162), and built in the same branch: `web/halftone.ts` and
`web/ui/HalftoneBackground.tsx`. `before-after/` shows Home in the real app before and after. The
demo was made on main 5750d64.

Home's halftone background (ACH-D68) is a faint field of dots that drifts. Every 24 seconds it
gathers into the logo at the top right, holds, and dissolves. ACH-124 changed the logo to the
SuperAgent's head (ACH-D161), but the background still gathers into the old Block. This demo shows the
same background gathering into the new head instead.

**What stays the same:** everything except the shape.
- The drift, the 24 s loop, the 14 px grid, the opacity (15% dark, 17% light), the reach (the top 55%
  of the pane) and the frame rate all come from `web/halftone.ts`, unchanged.
- The mask and the draw code are the component's own (`web/ui/HalftoneBackground.tsx`).
- Only the shape the mask is drawn from changes, to `logoSolidPath()` from `shared/logo.ts`. Nothing
  is drawn by hand.
- Flat: one colour at low opacity.

## Which version of the head: solid

The background draws the head as a mask on its 14 px grid: one halftone dot per cell, sized by how
much of the head covers that cell. On a real Home pane (1040 x 800, the pane beside the sidebar in a
1240 x 840 window) the head is **22.5 cells (315 px) across**. The halftone is a 22-dot screen, the
same resolution as a 22 px icon, so ACH-D161's rule for that size applies: use the solid cells.
- **Solid:** the halftone supplies the dots. The head's outline and its two eyes read clearly, as
  the Block did.
- **Dots** (shown for comparison): a 9-dot grid inside a 22-dot screen beats against it. Each of the
  head's dots covers about 2.4 cells, so the halftone samples them unevenly, and the head breaks up
  into scattered dots with no clear face (`png/new-dots-held-*.png`).

## Files

- `index.html`: the demo, live. It runs the 24 s loop as the app does, and shows the still frame under
  Reduce motion. Open it from disk. `assets/demo.js` is the bundle that `build.mjs` makes from `page.ts`
  and `demo.ts`.
- `comparison-held.png` and `comparison-gather.png`: every pane, held and half-gathered.
- `png/`: each pane at 2x, in dark and light:
  - `drift-<theme>.png`: drifting, before any shape (the same for every shape);
  - `today-gather-*` and `new-solid-gather-*`: half-gathered (t = 8.5 s);
  - `today-held-*`, `new-solid-held-*` and `new-dots-held-*`: held (t = 12 s);
  - `today-reduce-motion-*` and `new-solid-reduce-motion-*`: the frame the page draws itself with
    Reduce motion on. It is the held frame, as in the app.

## In the app (after approval)

`web/halftone.ts` holds the mark (`HALFTONE_MARK`, the logo's solid cells) and where it sits
(`markPlacement`, unchanged). `web/ui/HalftoneBackground.tsx` fills the mask from them; the face's gaps
are holes in the path, so the pill cut-out is gone. `tests/halftone.test.ts` pins the shape and checks
that on a real Home pane the eyes leave bare dot cells. The old Block's geometry pin in
`tests/brandMarkPinned.test.ts` existed for this background, so it went.

`before-after/home-dark.png` and `home-light.png` show Home in vite builds of main bb89469 and this
branch, at the still frame Reduce motion shows. `raw/` holds each side, and `capture.mjs` retakes them.

## Rebuild

```
node docs/demos/ACH-125/build.mjs   # assets/demo.js
node docs/demos/ACH-125/shots.mjs   # png/, comparison-*.png; Chrome headless on CDP_PORT (9426)
```
