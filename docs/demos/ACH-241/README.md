# ACH-241: more ASCII backgrounds (demo, ACH-D200 follow-up)

> Removed from the app in ACH-244 (ACH-D202): the user found the backgrounds too distracting. Home keeps
> its own faint logo halftone, as before ACH-240. This folder stays as the record; its scripts refer to
> code that no longer exists.

A look demo for the user's OK. Nothing in `web/` changes until it is approved.

Five new ASCII backgrounds, beside ACH-240's ASCII orb. All are our own procedural designs: brightness
fields through the same ramp (` .:-=+*#%@`), in the app's mono font, grey only, at the app's ASCII
opacity (8% on dark, 7% on light). None copies backgrounds.supply.

Open `index.html` from disk with `?theme=dark|light`. The style switch at the top redraws both frames
live. Other parameters:
- `&style=` picks the style;
- `&t=<s>&freeze=1` holds every canvas at one moment (`window.__asciiAt(t)` redraws);
- `&reduce=1` reports Reduce Motion on.

## The styles

| Style | What it is | Kept? |
|---|---|---|
| Orb | ACH-240's orb in characters, the Moon light sweeping round | Kept, listed first |
| **Contours** (recommended) | topographic lines of a slow, warped height field, drifting | Kept |
| Drift | sparse characters, each fading in and out on its own slow clock | Kept |
| Tunnel | broad rings receding into the middle and moving toward you, with faint spokes | Kept |
| Field | the same terrain filled in through the ramp | Set aside |
| Gateway | an arched portal in perspective: nested arches, a bright opening, a floor and rays | Set aside |

- **Contours is the recommended style.** It covers the whole centre with a quiet texture that still
  reads as a design, and sits calmly behind both a conversation and Home.
- **Drift** is the quietest of all, almost not there.
- **Tunnel** is the most striking, but busier behind text.
- **Gateway** reads as an object behind the words.
- **Field** turns into broad bands that look smudged at this opacity.

## Settings

When Background is ASCII, an **ASCII style** row appears under it, using the existing Group, Row and
Segmented. It lists Orb first, then Contours, Drift and Tunnel.

## How it draws

Each style draws exactly as ACH-240's ASCII painter does:
- 11 px mono, one `fillText` per row, the theme's text colour at the ASCII opacity;
- through `runHalftone`: 15 fps, paused while hidden or unfocused, and a still frame under Reduce Motion;
- a frame at once and on every resize.

Unlike the orb, the new styles fill the whole centre rather than a centred square. In the build, the
ASCII painter would take a style's frame function instead of only the orb's. That is the one change to
the ACH-240 code.

## Cost

`cost.json`, from the capture script: the average over 60 draws of a frame about 680 x 460 CSS px at
2x.

| Style | ms per frame |
|---|---|
| Orb | 0.27 |
| Field | 0.62 |
| Contours | 0.55 |
| Gateway | 0.65 |
| Drift | 0.34 |
| Tunnel | 0.32 |

At 15 fps, the most expensive style (Gateway) costs about 1% of a core.

## Captures

All captures were taken offscreen, in headless Chrome from the capture kit (ALL-D20). The PNGs are
kept small: 128 colours.

| Files | What they show |
|---|---|
| `png/{style}-conversation-{dark,light}.png` | each style behind a conversation |
| `png/{style}-home-{dark,light}.png` | each style behind Home |
| `png/card-{style}-{dark,light}.png` | each style at 45%, so the design shows |
| `png/settings-{dark,light}.png` | the Background and ASCII style rows |
| `clips/{style}-dark.webm` | 4 s at 15 fps, both frames |

```sh
node docs/demos/ACH-241/build.mjs     # assets/
node docs/demos/ACH-241/capture.ts    # png/, clips/, cost.json (needs ffmpeg)
```
