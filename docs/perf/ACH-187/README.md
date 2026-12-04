# ACH-187: cheaper activity marks and per-second clocks

Part of the performance track (ACH-D182), measured with the ACH-185 method
(`docs/perf/baseline-2026-12-03.md`). The look is unchanged (ACH-D176 to ACH-D179): every frame
and still glyph is pixel-identical (see "Same frames" below).

## What changed

- **Activity marks run on the compositor.**
  - Before, one window-wide 50 ms timer redrew every mark's canvas. Each tick forced a full
    main-thread frame for the whole page (style, compositing inputs, pre-paint, paint), and raster
    in the GPU process, 20 times a second.
  - Now each mark's canvas holds its whole sprite strip: the frames side by side, then the still
    glyph. It sits behind a window one frame wide (StatusMark), and a transform animation with
    `steps(n)` moves it one frame every 50 ms. That needs no script, style, layout or paint per
    frame.
  - Every animation starts on the document clock (`startTime = 0`), so all marks stay in step, as
    on the one shared timer. A mark shows `frameAt(motion, t)`, the same frame the timer drew.
  - Off screen (IntersectionObserver on the window) and while the page is hidden, a mark pauses.
    Under Reduce Motion it shows its still glyph. A theme or display-scale change redraws the
    strip.
  - Files: `web/activityMarks.ts`, `web/activityMotion.ts` (`markAnimation`, `stillTransform`,
    `markPlay`), `web/ui/StatusMark.tsx` (the window).
- **One clock per interval for `useNow`.**
  - Every label on the same interval moves on one shared timer, so React updates them in one pass.
    Before, each label had its own timer at its own phase.
  - The clocks stop while the window is hidden. When it shows again, every label gets the current
    time at once.
  - The transcript's working row ("working for 12s") now uses the shared one-second clock instead
    of its own timer. This is a 5-line change in `web/panes/Transcript.tsx` (`useElapsedFrom`).
  - Files: `web/ui/useNow.ts`, `web/panes/Transcript.tsx`.
- **Decisions.**
  - ACH-D179 asks for "one shared 50 ms scheduler", and ACH-D176 (since replaced) for a 50 ms
    timer.
  - Kept: a frame every 50 ms, every mark in step on one clock, and the same stopping rules.
  - Changed: the timer is now compositor steps on the document clock, not a JS interval.
- **Memory.**
  - Each mark's canvas now holds its whole strip, not one frame. That is about 32 KB for a 14 px
    running mark at 1x and about 340 KB for a 20 px thinking mark at 2x.
  - Each playing mark is its own composited layer.
  - The baked sprites are still shared, capped at 32 strips.
- **The fourth baseline case** (`token-stream-no-css-motion`) was not run. Its
  `animation: none !important` stops CSS animations but not Web Animations, so after this change
  the marks keep playing in it and before/after would not compare like for like.

## CPU: before and after

- **Builds:**
  - Before: `975ea51` (main, v0.4.2).
  - After: this branch, rebased on it. Its `build.json` says `c138e5b`, the same tree as the
    commit.
- **Method:**
  - `profile-all.mjs --plain --case=<case>`, one case per run.
  - Before and after alternate, 3 rounds each.
  - Same machine, Chrome, viewport and fixture as the baseline. No profiler or tracing.
- **Units:** percentages are of one CPU core.
- **Load:** the machine was busy during the session (load average 4 to 11), so compare pairs, not
  these numbers with the 2026-12-03 baseline.
- **Checks:** every run showed 3 populated panes and 150 turns, with zero page errors. Stream runs
  counted 843 to 846 feed events.
- **Raw data:** the raw lines are in `recorded/cpu/`, and the medians and runs are in
  `recorded/summary.json`.

### Medians

| Case | Build | Renderer | GPU process | Main thread | Script | Layout | Style | Layouts | Style recalcs | Heap MB | Nodes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Static working | before | 12.3% | 16.4% | 6.9% | 0.5% | 0.1% | 1.4% | 30 | 243 | 14 | 11,566 |
| | after | **4.0%** | **8.6%** | **0.8%** | 0.1% | 0.0% | 0.1% | 10 | 28 | 14 | 11,582 |
| Tool updates | before | 25.3% | 14.1% | 17.1% | 1.6% | 0.5% | 3.0% | 305 | 720 | 20 | 11,901 |
| | after | 26.4% | **12.6%** | 18.1% | 1.4% | 0.5% | 3.3% | 291 | 695 | 21 | 11,919 |
| Token stream | before | 56.2% | 7.2% | 42.8% | 22.9% | 7.7% | 1.9% | 247 | 544 | 56 | 26,698 |
| | after | 54.6% | **4.5%** | 41.8% | 22.2% | 7.6% | 2.0% | 240 | 578 | 47 | 26,714 |

### Pairs (renderer / GPU process / main thread)

| Case | Round 1 before → after | Round 2 | Round 3 |
| --- | --- | --- | --- |
| Static working | 13.2 / 17.8 / 7.4 → 7.0 / 15.8 / 1.5 | 12.3 / 16.4 / 6.9 → 3.6 / 7.8 / 0.7 | 7.6 / 10.5 / 4.0 → 4.0 / 8.6 / 0.8 |
| Tool updates | 25.3 / 14.1 / 17.1 → 23.6 / 10.7 / 16.0 | 26.5 / 15.2 / 18.0 → 26.4 / 12.6 / 18.1 | 24.3 / 13.7 / 16.4 → 27.4 / 13.1 / 18.9 |
| Token stream | 54.6 / 7.2 / 42.2 → 53.9 / 4.5 / 41.6 | 56.2 / 6.8 / 42.9 → 58.9 / 4.5 / 45.6 | 56.2 / 7.2 / 42.8 → 54.6 / 4.2 / 41.8 |

Reading:

- **With agents working and little else changing** (static working), the marks cost nothing
  measurable any more.
  - Renderer and main-thread CPU fall to about what a build with the marks switched off showed:
    3.9 to 4.2% renderer and 1.4% main thread, in the earlier same-session runs.
  - Style recalculations drop from 243 to 28 in 10 s.
- **GPU-process CPU is lower in every pair of every case.**
- **In the busy and streaming cases, main thread and renderer are unchanged within noise.**
  - The pairs split both ways, and the load average rose during the tool-update series.
  - There the page renders frames for its own updates anyway, and the transcript's own work
    dominates (ACH-185, ACH-186).

### Switching motion

In real use an agent's mark changes motion every few seconds. With this change, a switch redraws
the whole strip on the canvas and starts a new animation; before, it drew one frame.

**Method:**

- A probe feeds each of the three working agents a new activity every 800 ms, cycling through
  reading, editing, running and thinking. That is 45 switches in a run, each changing about five
  marks.
- Each run was 10 s idle, through `run-current.mjs` directly, because `profile-all.mjs` drops
  probes. Before and after alternated, 3 pairs.
- Logs are in `recorded/switch/`.

| Run | Renderer before → after | GPU process | Main thread | Script | Style recalcs |
| --- | --- | --- | --- | --- | --- |
| 1 | 23.6% → 15.5% | 26.5% → 24.6% | 13.8% → 6.3% | 3.4% → 3.6% | 235 → 73 |
| 2 | 24.5% → 15.2% | 26.0% → 23.9% | 14.6% → 6.1% | 3.5% → 3.5% | 241 → 71 |
| 3 | 24.2% → 14.5% | 26.5% → 23.4% | 14.3% → 6.1% | 3.6% → 3.4% | 233 → 81 |

Redrawing a strip on a switch does not show in script time. The marks are still cheaper while
they switch.

## Alternatives measured and not taken

These were measured on the earlier base `ca1b6b4` with the same runner and alternating pairs, on
the static-working case:

| Variant (runs) | Renderer | GPU process | Main thread |
| --- | ---: | ---: | ---: |
| Before: a timer repaints the canvases (6) | 17.3 to 19.8% | 25.4 to 27.1% | 10.2 to 12.1% |
| Marks drawn in a worker with OffscreenCanvas (6) | 14.7 to 15.7% | 34.9 to 38.9% | 1.6 to 1.9% |
| Only the shared clock, old marks (3) | 18.4 to 19.2% | 26.4 to 27.8% | 10.6 to 11.2% |
| **Compositor strip, this change (3)** | **9.2 to 9.6%** | **23.4 to 24.4%** | **1.6 to 1.9%** |

- **The worker variant was rejected.** It freed the main thread, but each mark became its own
  surface, submitting frames 20 times a second. That raised GPU-process CPU by about 10 points,
  more than the renderer saved.
- **Two ideas made no difference or made it worse:**
  - promoting each canvas to its own layer (`will-change: transform`) made it worse;
  - skipping off-screen marks saves nothing in this fixture, because all 16 marks are on screen.
    The rule is kept.

## Same frames

`capture.mjs` captures every mark as the screen shows it, on the same fixture:

- **Still glyph:** with Reduce Motion, each mark is captured twice and must be steady.
- **Animation:** chosen marks are sampled until their whole set of distinct frames is seen.

`compare.mjs` then compares two builds mark by mark. In each config every comparison was `SAME`.
That covers all 16 marks' still glyphs, at their exact places, including fractional positions such
as 337.4, 50.5. It also covers the animated frame sets of the sampled marks:

- the 14 px sidebar row and pane header: 20 distinct frames;
- the 12 px coarse tab corner and status bar: 4;
- the 20 px transcript row: 20.

| Config | Motions | Still glyphs | Animated marks |
| --- | --- | --- | --- |
| Dark, 1x | running | 16/16 identical | 5 sampled, all the same set |
| Light, 1x | running | 16/16 identical | 3 sampled, all the same set |
| Dark, 2x | running | 16/16 identical | 3 sampled, all the same set |
| Dark, 1x | reading, editing, thinking | 16/16 identical | 9 sampled, all the same set |

**The other three motions.** The fixture's agents all run tools, so a probe gives them other
activities: Ada reading, Cy editing, Fen thinking. One sidebar row, one tab corner and one
transcript row of each were sampled.

- The distinct frame counts were 40, 41 and 52 for the 14 px and 20 px marks, and 40, 41 and 43
  for the 12 px coarse marks.
- The 20 px reading mark on the old build showed 39 of its 40 frames when sampled after the other
  marks, even over 1142 samples.
- Sampled first, it showed all 40, the same set as after (`before-975ea51-motions-dark1-mark7.json`).
  That is the old timer's skipped frame, described below.

**To compare:**

```sh
node docs/perf/ACH-187/compare.mjs docs/perf/ACH-187/recorded/frames/before-975ea51-motions-dark1.json docs/perf/ACH-187/recorded/frames/after-motions-dark1.json \
  --resample=docs/perf/ACH-187/recorded/frames/before-975ea51-motions-dark1-more.json --resample=docs/perf/ACH-187/recorded/frames/before-975ea51-motions-dark1-mark7.json
```

The captures are in `recorded/frames/`. Reproduce:

```sh
node docs/perf/ACH-187/compare.mjs docs/perf/ACH-187/recorded/frames/before-975ea51-dark1.json docs/perf/ACH-187/recorded/frames/after-dark1.json
```

**Stopping rules, checked in the real bundle with headless Chrome.**

- **Window hidden:** with `document.hidden` set and `visibilitychange` sent, all 16 mark animations
  are `paused`.
- **Off screen:** with every mark window moved out of view, all 16 are `paused`.
- **CPU:** in both cases, renderer and GPU-process CPU fell to the level of a build with no marks.
- **Unit tests:**
  - `tests/activityMarksPlay.test.ts` covers the same rules against a fake page: off screen,
    hidden, Reduce Motion, theme, scale, and detaching.
  - `tests/activityMarks.test.ts` checks that the `steps(n)` timing on the document clock shows
    `frameAt`'s frame.

**Finding (already present before this change).** On the old timer, the 20 px transcript mark
sometimes went a whole 20-second sample without showing one of its 20 frames. A 50 ms
`setInterval` that drifts against 50 ms frames can skip one. Compositor steps follow the clock, so
they do not drift like that.

## Reproduce

```sh
# Builds, outside the checkout, as in ACH-185
./node_modules/.bin/vite build --outDir /tmp/ach187-before-dist --sourcemap   # on main
./node_modules/.bin/vite build --outDir /tmp/ach187-after-dist --sourcemap    # on this branch

# CPU: one case per run, alternating before and after
LC_ALL=C node docs/perf/ACH-185/profile-all.mjs /tmp/ach187-before-dist /tmp/ach187-b1 --plain --case=static-working
LC_ALL=C node docs/perf/ACH-185/profile-all.mjs /tmp/ach187-after-dist /tmp/ach187-a1 --plain --case=static-working

# Frames: dark 1x, then THEME=light and SCALE=2
node docs/perf/ACH-187/capture.mjs /tmp/ach187-before-dist /tmp/before-dark1.json --marks=0,3,7,8,15
node docs/perf/ACH-187/capture.mjs /tmp/ach187-after-dist /tmp/after-dark1.json --marks=0,3,7,8,15
node docs/perf/ACH-187/compare.mjs /tmp/before-dark1.json /tmp/after-dark1.json
```

`capture.mjs` owns a fresh headless Chrome and a temporary profile, and removes both when it ends.
It runs ACH-185's `run-current.mjs` unchanged, from a temporary copy that captures instead of
measuring. No dev server is started.
