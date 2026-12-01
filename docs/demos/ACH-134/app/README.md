# ACH-134: the board overview line, built (app shots)

These are before and after shots of the built app, from the fixture build: ACH-121's harness and demo
team, with the clock fixed. Every shot is in dark and light, at 2x, as the desktop app. No PodCode server
runs.

- **before**: c595149, the ACH-131 UI this branch starts from. It has no line.
- **after**: this branch, with the data the server sends today. "Failed" counts zero, so it is hidden, and
  rows offer no Retry, Release or Cancel.
- **ach133**: this branch, with ACH-133's fields mocked in the fixture: ACH-147 failed (`issue.failed`,
  needs_you, as Lux's 00bef25 makes it), and the snapshot's `super.issueActions`, which the row actions
  wait for (not in 00bef25 yet). The fields are named in web/issues/boardOverview.ts.

| File | What it shows |
|---|---|
| `before-*.png`, `before-panel-*.png` | The Issues page and the right panel before: no line |
| `after-*.png` | Both lines: `3 done 2 running 2 stalled 1 blocked` |
| `after-panel-*.png` | The right panel, close: toolbar, line and rows |
| `after-picked-stalled-*.png` | "2 stalled" picked on both: the filled chip; each list shows only ACH-145 and ACH-146 under "Stalled" |
| `after-hover-running-*.png` | The running hover: Lux on ACH-141, 12m; Ivy on ACH-144, assigned |
| `after-hover-done-*.png` | The done hover: today's three with their times, and "1 in the last hour" |
| `after-row-stalled-*.png` | A stalled row hovered before ACH-133: Move, Edit and Remove only |
| `ach133-*.png`, `ach133-panel-*.png` | With ACH-133's fields: `3 done 2 running 2 stalled 1 failed 1 blocked` |
| `ach133-actions-{stalled,failed,running}-*.png` | Retry and Release on a stalled and a failed row; Cancel on a running one |

What the run printed:
- With "in the last hour" picked from the done hover, the page lists only ACH-150, and the done chip
  shows as picked.
- With ACH-133's fields, Release on ACH-145 calls `POST /api/super/issues/s1/release`.

## Retake

Chrome runs headless on CDP_PORT (default 9423), with its own profile.

```
node docs/demos/ACH-134/app/build.mjs c595149 /tmp/ach134-before-dist
node docs/demos/ACH-134/app/build.mjs HEAD /tmp/ach134-after-dist
node docs/demos/ACH-134/app/shots.mjs before /tmp/ach134-before-dist
node docs/demos/ACH-134/app/shots.mjs after /tmp/ach134-after-dist
node docs/demos/ACH-134/app/shots.mjs ach133 /tmp/ach134-after-dist
```
