# ACH-134: the board overview line, built (app shots)

These are before and after shots of the built app, from the fixture build: ACH-121's harness and demo
team, with the clock fixed. Every shot is in dark and light, at 2x, as the desktop app. No PodCode server
runs.

- **before**: c595149, the ACH-131 UI this branch starts from. It has no line.
- **after**: this branch, with the data ACH-133's server sends:
  - ACH-147 failed: needs_you, with `issue.failed`;
  - `super.issueActions: ['retry', 'release', 'cancel']`, the row actions' routes
    (`POST /api/super/issues/:id/{retry,release,cancel}`).

The fixture board:
- ACH-146: Gus has made no progress for 35 minutes, but Gus has a turn running (2 minutes old), so it
  counts as running, not stalled. As the server's claimWorking: an owner working or waiting, in a turn no
  older than STUCK_WORKING_MS (45 minutes, shared/superAgent.ts), is never stalled; a stuck turn is.
- ACH-145 is stalled: Kai's lease ends in 2 minutes.
- ACH-148 is stalled: Ada is idle and has made no progress for 30 minutes.

| File | What it shows |
|---|---|
| `before-*.png`, `before-panel-*.png` | The Issues page and the right panel before: no line |
| `after-*.png` | The line at rest, on both: `3 done 3 running 2 stalled 1 failed 1 blocked` |
| `after-panel-*.png` | The right panel, close: toolbar, line and rows |
| `after-picked-stalled-*.png` | "2 stalled" picked on both: the filled chip; each list shows only ACH-145 and ACH-148 under "Stalled" |
| `after-hover-running-*.png` | The running hover: Lux on ACH-141, 12m; Ivy on ACH-144, assigned; Gus on ACH-146, 50m |
| `after-hover-done-*.png` | The done hover: today's three with their times, and "1 in the last hour" |
| `after-keyboard-done-*.png` | Tab from the search box: "done" focused, its card open (the line keeps its width) |
| `after-keyboard-last-hour-*.png` | One more Tab: "1 in the last hour" in the card focused |
| `after-narrow-280-*.png` | The right panel at 280 px, all five counts in full, at rest: no truncation |
| `after-narrow-280-card-*.png` | The same with "done" focused from the keyboard and its card open: the line keeps its width |
| `after-actions-{failed,stalled,running}-*.png` | One way back per row: Retry on the failed row, Release on a stalled one, Cancel on a running one |
| `after-actions-owner-working-*.png` | ACH-146, its owner working: Cancel, not Release |

What the run printed is in the commit's report: the keyboard paths (Enter picks it, Escape closes the
card on "done", Tab carries on, and with "done" the only count Tab leaves the line), each line's
`scrollWidth <= clientWidth` at 280 and 260 px (at rest and with "done" focused), and the route each
action sends.

**Measured** (`shots.mjs`, step 4d, both themes), with all five counts present
(`3 done / 3 running / 2 stalled / 1 failed / 1 blocked`), each line's scrollWidth against its clientWidth,
at rest and with "done" focused by Tab and its card open (the same both times):

| Right panel | Panel line | Issues page line | Rows | Counts clipped |
|---|---|---|---|---|
| 280 px | 279 <= 279 (tightened) | 303 <= 303 (approved spacing) | 1 | none |
| 260 px (its narrowest) | 259 <= 259 (tightened) | 303 <= 303 (approved spacing) | 1 | none |

**The fit:** at the approved spacing where it fits. Only where the counts overflow their column does the
line tighten its padding, and past that wrap onto a second row, so no count is ever cut off. With all
five single-digit counts, the right panel tightens at 280 and 260 px (its narrowest) and stays one line.

## Retake

Chrome runs headless on CDP_PORT (default 9423), with its own profile.

```
node docs/demos/ACH-134/app/build.mjs c595149 /tmp/ach134-before-dist
node docs/demos/ACH-134/app/build.mjs HEAD /tmp/ach134-after-dist
node docs/demos/ACH-134/app/shots.mjs before /tmp/ach134-before-dist
node docs/demos/ACH-134/app/shots.mjs after /tmp/ach134-after-dist
node docs/demos/ACH-134/app/shots.mjs narrow /tmp/ach134-after-dist   (the 280 px shots and measures only)
```
