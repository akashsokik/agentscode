# ACH-121: bot avatars in the app (screenshots)

ACH-D158 approves avatar demo v2 (`docs/demos/avatars` on demo/avatar-bots, 192084f):
- every agent is one of twelve dot-matrix heads of our own, chosen by its shape;
- the heads use Codync's lighting and the vivid palette of eighteen hues;
- the face is gaps;
- the SuperAgent keeps its shape, the Block, as the Square head.

These shots come from a vite build of feat/ACH-121-bot-avatars with the demo data in
`capture/fixture.mjs`: the team and the looks stored for them on 2026-11-30, with Eli after a failed
turn. Every screen is in dark and light (`-dark.png`, `-light.png`). Chrome emulates Reduce motion,
so no avatar is caught mid-blink. The moods still show, since they are not motion.

| Shot | What it shows |
|---|---|
| `home` | The Home crew (34 px, the SuperAgent at 40 px, side by side), "Pick up where you left off", the composer's chips, the sidebar's Agents at 20 px, and the status bar's stack |
| `transcript` | Cy's transcript (Kai's message as a prompt, the turn lines at 22 px) and the right panel's overview (the SuperAgent, Mo's approval, the team) |
| `approval-mention` | Mo waits on an approval (22 px), and the composer's @ picker (14 px) |
| `comms` | Comms: the conversation list, the chips and the activity rows |
| `channel` | #reviews: the members, the mention chips, the post authors, the delivery line and the thread chip |
| `channel-thread` | #reviews with the thread open: Ivy's and Kai's replies |
| `projects` | Projects open: each project's agents on its row |
| `machines` | Machines open: the paired machine's agents (looks from their ids) |
| `palette` | The command palette (Mod+K) listing the agents |
| `new-agent` | New agent: the look it will get |
| `agent-settings` | Agent settings: the avatar picker, with twelve heads and eighteen colours (violet is off for Cy: a violet Square is the SuperAgent's) |
| `closeup-20` | 4x: the sidebar's rows at 20 px; Mo waiting (eyes up), Eli after a failed turn (eyes down) |
| `closeup-20-ink` | 4x: the same rows with Appearance > Avatars set to Ink |
| `closeup-blink` | 4x: the same rows in the blink frame, every face's gaps closed (the blink lasts about a quarter of a second, ten to a 70 s loop) |
| `closeup-picker` | 4x: the picker's heads and colours |
| `closeup-14` | 4x: the @ picker's rows at 14 px |
| `closeup-crew` | 4x: the Home crew |

These keep the flat Block: the logo (BrandMark, ACH-D63), the tray icon and the notification icon. The
Work graph and the storage bars draw agents' colours, not avatars, so they now use the vivid hues.

Not shot here: the Issues and Pull requests pages, the SuperPanel, the Quick composer, Dreaming and
notes. They draw the same AvatarGlyph at sizes these shots cover (14 to 40 px).

## Retake

From the repo root, with node_modules. Chrome runs headless on CDP_PORT (default 9421) with its own
profile; no PodCode server runs.

```
npx vite build --outDir /tmp/ach121b-dist --emptyOutDir
node docs/demos/ACH-121/capture/shots.mjs /tmp/ach121b-dist [one-shot-id]
```

`capture/app.mjs` is ACH-116's harness with this fixture and the channel posts, plus Reduce motion.
It imports `docs/demos/ACH-116/capture/cdp.mjs`.
