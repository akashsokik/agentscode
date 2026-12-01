# ACH-134: the board overview line, built (app shots)

These are before and after shots of the built app, from the fixture build: ACH-121's harness and demo
team, with the clock fixed. Every shot is in dark and light, at 2x, as the desktop app. No PodCode server
runs.

- **before**: c595149, the ACH-131 UI this branch starts from. It has no line.
- **after**: this branch, with the data the server sends today. "Failed" counts zero, so it is hidden.
  The row actions wait for their routes, so rows offer none.
- **ach133**: this branch, with two things mocked: ACH-147 failed as Lux's 00bef25 makes it
  (`issue.failed`, with the issue in needs_you), and the snapshot's `super.issueActions`, which lists the
  routes Lux adds next (`POST /api/super/issues/:id/{retry,release,cancel}`). Both are named in
  web/issues/boardOverview.ts.

The fixture board:
- ACH-146: Gus has made no progress for 35 minutes, but Gus has a turn running, so it counts as running,
  not stalled. An owner at work is never stalled.
- ACH-145 is stalled: Kai's lease ends in 2 minutes.
- ACH-148 is stalled: Ada is idle and has made no progress for 30 minutes.

| File | What it shows |
|---|---|
| `before-*.png`, `before-panel-*.png` | The Issues page and the right panel before: no line |
| `after-*.png` | Both lines: `3 done 3 running 2 stalled 1 blocked` |
| `after-panel-*.png` | The right panel, close: toolbar, line and rows |
| `after-picked-stalled-*.png` | "2 stalled" picked on both: the filled chip; each list shows only ACH-145 and ACH-148 under "Stalled" |
| `after-hover-running-*.png` | The running hover: Lux on ACH-141, 12m; Ivy on ACH-144, assigned; Gus on ACH-146, 50m |
| `after-hover-done-*.png` | The done hover: today's three with their times, and "1 in the last hour" |
| `after-keyboard-last-hour-*.png` | Tab from "done": the last-hour chip shows while it has focus (out of sight at rest) |
| `after-row-stalled-*.png` | A stalled row hovered before the routes exist: Move, Edit and Remove only |
| `ach133-*.png`, `ach133-panel-*.png` | With `failed`: `3 done 3 running 2 stalled 1 failed 1 blocked` |
| `ach133-actions-{failed,stalled,running}-*.png` | Retry on the failed row, Release on a stalled one, Cancel on a running one |
| `ach133-actions-owner-working-*.png` | ACH-146, its owner working: Cancel, not Release |

What the run printed:
- With "in the last hour" picked from the done hover, the page lists only ACH-150, and the done chip
  shows as picked.
- By keyboard: Tab from "done" focuses the "1 in the last hour" chip, and Enter lists only ACH-150.
- With the routes mocked, Release on ACH-145 sends `POST /api/super/issues/s1/release`.

## Retake

Chrome runs headless on CDP_PORT (default 9423), with its own profile.

```
node docs/demos/ACH-134/app/build.mjs c595149 /tmp/ach134-before-dist
node docs/demos/ACH-134/app/build.mjs HEAD /tmp/ach134-after-dist
node docs/demos/ACH-134/app/shots.mjs before /tmp/ach134-before-dist
node docs/demos/ACH-134/app/shots.mjs after /tmp/ach134-after-dist
node docs/demos/ACH-134/app/shots.mjs ach133 /tmp/ach134-after-dist
```
