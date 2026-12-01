# ACH-131: the claim and Blocked marks in the app (ACH-D167)

These shots show the build of the approved demo (292fc34, feat/ACH-131-claims-ui-demo), on Lux's
server slice (369bb60). They come from vite builds of main a0f55c8 (`before`) and of this branch
(`after`), with ACH-121's harness and demo team and the demo's issues, running as the desktop app.

| File | What it shows |
|---|---|
| `issues-before-dark.png`, `-light.png` | The Issues page and the right panel at main a0f55c8: no claim or Blocked marks |
| `issues-after-dark.png`, `-light.png` | The same issues with the marks. ACH-141 is claimed by Lux, shown as "Lux · 12m". ACH-142 is claimed by Gus and in review. ACH-143 and ACH-145 are blocked by ACH-140. ACH-145 is also claimed by Kai. ACH-144 is the SuperAgent's assignment to Ivy, with no time |
| `hover-claim-after-dark.png`, `-light.png` | Gus's claim hovered: "Gus claimed it 40m ago. Submitted for review. The claim holds until the review is done." |
| `hover-blocked-after-dark.png`, `-light.png` | ACH-143's Blocked hovered: "Blocked by ACH-140 Atomic claim with a lease. Ready once it is done or canceled." |

"Blocked" uses the server's own rule: `openBlockers`, moved unchanged into shared/issues.ts, and used
by both server/superAgent.ts and web/issues/issueClaims.ts.

Retake: build both, then, with Chrome headless on CDP_PORT (default 9423):

```
node docs/demos/ACH-131/app/shots.mjs /tmp/ach131-before-dist before
node docs/demos/ACH-131/app/shots.mjs /tmp/ach131-after-dist after
```
