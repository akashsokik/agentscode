# ACH-240 in the app: the centre background (ACH-D199, ACH-D200)

> Removed from the app in ACH-244 (ACH-D202): the user found the backgrounds too distracting. Home keeps
> its own faint logo halftone, as before ACH-240. This folder stays as the record; its scripts refer to
> code that no longer exists.

The approved dotted orb (Moon) is the background of the whole centre area, behind every pane. It is
never behind the sidebars or the right panel. Settings > Appearance > Look > Background picks Orb (the
default), ASCII, Logo (today's halftone) or None. The choice is kept in this browser like the avatar
settings (`podcode:background`).

## How it is drawn

- One canvas behind the panes. A split view draws one orb across both panes.
- The canvas sits in `web/App.tsx`, inside the panes' own stacking context (`data-centre`, `isolate`).
  It is at `-z-10`, so it paints under every pane, and it takes no pointer events.
- `web/ui/HalftoneBackground.tsx` draws the chosen background. Home no longer draws its own.
- `web/orb.ts` is the pure part, from the approved demo.
- The loop is `runHalftone`:
  - 15 frames a second, 10 on large canvases;
  - nothing while the page is hidden, the window is not focused, or Settings cover the panes;
  - one still frame under Reduce Motion.
- A frame is drawn at once and after every resize, so a paused canvas is never blank.
- The orb and ASCII fill a centred square: 78% of the centre's shorter side, at most 760 px. On a large
  window the canvas stays small.

## Opacity

The approved Home demo used 26% on dark and 30% on light. Behind transcripts and Issues that was too
strong, so the background is fainter behind every pane:

| Background | Dark | Light |
|---|---|---|
| Orb | 13% | 12% |
| ASCII | 8% | 7% |
| Logo | 15% | 17% (today's values) |

Every shot below keeps pane text clearly readable.

## Cost

`cost.json`, measured with `bench.mjs` in headless Chrome. It uses the app's own painters at the largest
size the background draws, a 760 px square at 2x:

| Background | ms per frame |
|---|---|
| Orb | 0.75 |
| ASCII | 0.66 |

At 15 frames a second that is about 1.1% of a core.

## Shots

The real app, offscreen through the capture kit (ALL-D20), with agents seeded. The shots are in `png/`,
named `{transcript,issues,split,home}-{orb,ascii}-{dark,light}.png`. Each was taken at 2x, then kept
small for the repo: 1440 px wide, in 128 colours.

| View | What it shows |
|---|---|
| `transcript` | Bo's finished turn with a long reply |
| `issues` | the Issues pane with eight issues and one open |
| `split` | Ada's working transcript beside Bo's, with one orb behind both |
| `home` | Home |

`shots.mjs` makes a /tmp build of the app with `shim.html` added. The shim is never in the app. It:
- sets the Background choice from `?bg=`;
- adds sample issues through the app's own API (`?issues=1`);
- clicks the panes open (`?open=`).

```sh
node docs/demos/ACH-240/app/shots.mjs   # png/
node docs/demos/ACH-240/app/bench.mjs   # cost.json
```
