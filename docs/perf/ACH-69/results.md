# ACH-69: renderer CPU with three agents at work

Scenario: `docs/perf/ACH-69/run.mjs`, headless Chrome at 1600x1000. It serves a vite build of web/
with a fixture: three agents working (150 transcript turns each, three panes), the sidebar and the
right panel open, and no PodCode server. "Idle" means the agents are working but nothing new
arrives, which is the usual state while they think. "Busy" means each agent streams a tool call
every 1.2 s, with an activity change and a reply every third call. Each figure is the median of 3
runs of 20 s. Renderer and GPU are the headless Chrome's process CPU (ps); main is TaskDuration
over wall time.

| | main thread | renderer process | GPU process | main-thread frames/s |
|---|---|---|---|---|
| idle, main a87f908 | 17.1% | 24.2% | 14.8% | 60 |
| idle, this branch | 2.8% | 6.7% | 11.6% | 6.5 |
| busy, main a87f908 | 28.4% | 38.6% | 19.9% | 63 |
| busy, this branch | 27.0% | 36.6% | 15.6% | 59 |

## Where the idle time went (main a87f908, each animation alone, 10 s)

- Shimmer (`.shimmer-text`, the working clock and loading lines): 10.3% main thread. Its
  `background-position` sweep repaints on the main thread every frame, so the page runs at 60
  frames/s while any agent works.
- Avatar eyes (blink, glance): 2.9%. Spinners (StatusMark pending): 2.3%. Both already run on the
  compositor, but Chrome wakes the main thread at every loop end (1 s, 4.8 s and 7 s loops; a working
  view has a dozen spinners and up to 19 live avatars).
- With all three off: 0.6%. Relative-time timers, the clock text and React are about 0.1% script
  when idle. The Work graph is not on screen in this layout.

## Fixes

1. Shimmer on the compositor (web/mono/Shimmer.tsx, styles.css): a copy of the text through a
   moving soft-edged window, with the copy moving back by as much. Both are transforms.
2. Longer loops, same motion: the spinner runs 60 turns per 60 s loop, the avatar blink and glance
   repeat ten times per loop, and the shimmer does ten sweeps per loop (a `linear()` timing that
   jumps back between sweeps).

The two only pay off together: the long loops alone leave idle unchanged (19.4% main, 27.6%
renderer) because the old shimmer keeps the 60 frames/s going.

## Busy

Busy is about the same before and after. Most of the cost is rendering each new step, about 60
frames/s:
- Paint 4.2%, PaintArtifactCompositor 3.7%, style 3.3%, compositing inputs 2.6%: these scale
  with the 11k-node DOM.
- Script 4.9%.
- The entrance animations of new steps (zen-step-open, zen-rail-grow, word-fade-in), which are part
  of the look.

I tried `content-visibility: auto` on off-screen turns. It cut busy to about 22%, but it broke
the transcripts' stick-to-bottom, so it is not taken.

## Look

Frozen-clock screenshots (`SHOT=`), with every looping animation held at the same moment:
0, 250, 500 and 750 ms and 5.25, 6.8, 33.4, 46.9 and 59.75 s, in dark and light. Results:
- Avatars, spinners and everything else: identical to the pixel.
- The shimmer labels: the band is in the same place at the same brightness (column profiles within
  a few levels). Glyph edges inside the band differ by up to about 200/255 on single pixels, and
  the highlighted letters come out slightly heavier.
- At rest the edges differ by at most 36/255.

A few frames per run catch a panel-layout race in either build. Rerunning them comes out clean.
Side by side, live: docs/demos/ACH-69/shimmer.html.
