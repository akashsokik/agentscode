# ACH-183: the composer says when the agent's engine is at its usage limit (shots for the user's OK)

Wording needs the user's OK before anything in `web/` changes. These are offscreen shots of the real
app (main at 6b20224, unchanged), with Vic on Antigravity at 100% of the weekly window until
Tue 8 Dec 21:28, after a turn that failed on the quota.

- **Before:** the composer still says "Ask Vic… @ for files, / for commands". The only sign of the
  limit is the red chip in the footer ("100% 4d 11h").
- **After:** only the composer's existing placeholder text changes. There is no new element, and
  nothing else in the look changes. The shot script sets the placeholder to the proposed text on the
  same build.

## The two wordings

| Option | Placeholder |
|---|---|
| Brief (ACH-183) | Antigravity's weekly limit is used until Tue 8 Dec 21:28. Switch engine from the model picker, or queue for later. |
| Accurate (recommended) | Antigravity's weekly limit is used up until Tue 8 Dec 21:28, so a message to Vic would fail. Switch engine from the model picker. |

Why the second: PodCode does not hold a message until the limit resets. A message sent now starts a
turn, and the turn fails on the quota, as Vic's last one did (server/manager.ts notes the limit after
the failure). "Or queue for later" would promise a hold that does not exist. Sending stays allowed
either way.

How it reads in other cases:
- When the reset is today, only the time shows: "until 21:28".
- A limit kept for one model is named with it, for example "Claude Code's Fable weekly limit".
- With several windows at 100%, it names the one that resets last.
- With no reset time known, it says "is used up", with no date.
- It goes back to "Ask Vic…" once a reading shows the window under 100%.

## Files

| File | What it shows |
|---|---|
| `png/1-before-{dark,light}.png` | Today, at the limit |
| `png/2-after-brief-wording-{dark,light}.png` | The brief's wording |
| `png/3-after-accurate-wording-{dark,light}.png` | The recommended wording |
| `png/4-after-accurate-wording-narrow-{dark,light}.png` | The recommended wording in a 560 px wide pane: two lines, no clipping |
| `png/5-built-{dark,light}.png`, `png/6-built-narrow-{dark,light}.png` | The built change (ACH-D184 approved wording 3): the app's own placeholder, set by nothing but the app. `5-built-dark.png` is byte-identical to the approved `3-after-accurate-wording-dark.png` |

- `fixture.mjs` holds the example data.
- `shots.mjs` drives Chrome headless on CDP_PORT against a Vite build, with `/api` answered from the
  fixture and no PodCode server. Run `npx vite build --outDir /tmp/ach183-dist --emptyOutDir`, then
  `CDP_PORT=<port> node docs/demos/ACH-183/shots.mjs /tmp/ach183-dist`.
- `shots.log` records each shot's placeholder and chip text, and whether the text overflowed. None did.
- `--built` runs the same shots on a build of the change, sets nothing, and fails unless the app's
  placeholder is the approved wording. Its record is in `shots-built.log`.
