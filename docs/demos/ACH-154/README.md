# ACH-154 slice 2 (ACH-156): switch an agent's engine from its model picker (demo)

A look demo for the user's OK before anything goes into `web/`. The web build is a separate issue,
after the OK, and it waits for ACH-152 (Antigravity in EngineIcon) and slice 1 (ACH-155, the server
switch). Nothing in `web/` changes here.

Open `index.html` from disk: `?state=current|other|missing|working|switched&theme=dark|light`.

## What changes

- **The model picker lists every engine.** The Model row's flyout already has MonoCode's provider rail
  (`ModelFlyout` in `web/composer/ModelPicker.tsx`). Today the rail shows only OrcaCode's own providers.
  It now shows the engines: Claude Code, Codex, OrcaCode and Antigravity, each with its mark. The
  browsed engine's tab has the rail's selection fill, as today. The list names the engine with
  MonoCode's group label: "Claude Code · current" for the agent's own engine, and just the name for
  the others. The current model keeps its check. These are words, not a status mark (ACH-D99).
- **What a pick does.** Under another engine's models, in the flyout's quiet hint type:
  "Picking one switches Ana to Codex from the next turn, in a new session that starts from a summary
  of this one. Its name, memory, issues and channels stay." A model of the agent's own engine behaves
  as today.
- **The transcript after a switch.** One quiet line between the turns: "Switched to [mark] Codex, new
  session". It is the transcript's note row, an entry between turns, holding DelegationRow's name
  chip: the engine's mark and name in the stronger quiet tone. Its hover title names both models and
  says the new session starts from a summary. The conversation stays one: no card, divider, shadow or
  side stripe. The composer's model button then shows Codex and gpt-6.
- **Refusals, as plain text in the list:**
  - not installed: "Antigravity is not installed, so Ana cannot switch to it. Install it, then its
    models show here." The engine's tab stays in the rail, as MonoCode keeps a harness that is not
    available.
  - mid-turn: another engine's rows are MonoCode's disabled rows, with "Ana is working. Another
    engine's model can be picked once this turn ends." The wording follows slice 1's choice; if it
    queues the switch instead of refusing it, this line says the switch waits for the turn to end.

## Primitives reused (no new component)

| Piece | From |
|---|---|
| The engine marks | `EngineIcon` (`web/ui/EngineIcon.tsx`); Antigravity's one-colour logo through its `MonoMark`, drawn in the text colour like OrcaCode's, as ACH-D171 approved (the mark ACH-152 adds to EngineIcon) |
| The menu and flyout frames | `Popover` (`web/mono/Popover.tsx`), with `LAYER.submenu` |
| The model button, the menu's Reasoning and Model rows, and `ModelFlyout` with its rail, search, rows and hint line | Copied from `web/composer/ModelPicker.tsx` with the classes unchanged, because they are internal to it. The rail lists engines instead of one engine's providers. |
| The list's engine label | MonoCode's ModelFlyout group label (`src/features/sessions/ui/ModelPicker.tsx`); MonoCode's disabled row tone for rows that cannot be picked now |
| The switch line | The transcript's note row for an entry between turns (`web/panes/Transcript.tsx`), with `DelegationRow`'s name chip (`web/panes/PeerMessages.tsx`) and `EngineIcon` in place of the avatar |
| The messages around it | `UserMessageBlock` (`web/panes/Transcript.tsx`), the prose frame and Markdown's `.agent-markdown` wrapper, copied with the classes unchanged: importing them pulls the whole transcript into the bundle |
| Tokens and classes | The app's own `web/styles.css`, compiled with Tailwind over `web/` (`demo.css`) |

Flat: no new shadows, side stripes or borders. Every border is one the flyout already draws. All rows
are one line.

## Files

| File | What it shows |
|---|---|
| `png/1-picker-current-engine-{dark,light}.png` | Ana on Claude Code (Opus 5.5): the flyout with all four engines in the rail, "Claude Code · current", Opus 5.5 checked |
| `png/2-picker-another-engine-{dark,light}.png` | The Codex tab: its models, gpt-6 under the pointer, and what a pick does |
| `png/3-refused-not-installed-{dark,light}.png` | The Antigravity tab when agy is not installed: the refusal as plain text |
| `png/4-refused-mid-turn-{dark,light}.png` | While Ana works: Codex's rows disabled, with why |
| `png/5-transcript-after-switch-{dark,light}.png` | The conversation after the switch: "Switched to Codex, new session" between the turns, and the composer on Codex gpt-6 |

- `page.tsx`, `demo.css`: the demo. `antigravity.svg`: Antigravity's one-colour mark, the one in the
  approved walkthrough 20261201-642d98d1 (a trademark of its owner).
- `build.mjs`: bundles them into `assets/`. From the repo root: `node docs/demos/ACH-154/build.mjs`.
- `shots.mjs`: the PNGs, from Chrome headless on CDP_PORT (default 9333), with transitions off and
  frames pumped (ALL-N21, ALL-N22). Run: `CDP_PORT=<port> node docs/demos/ACH-154/shots.mjs`.

## After: the build (ACH-157, ACH-D172)

The same 5 states in the built app, at the demo's size (900 x 560 at 2x), dark and light, next to the
demo's shots above:

| Demo (`png/`) | Built (`after/png/`) |
|---|---|
| `1-picker-current-engine-{dark,light}.png` | `after/png/1-picker-current-engine-{dark,light}.png` |
| `2-picker-another-engine-{dark,light}.png` | `after/png/2-picker-another-engine-{dark,light}.png` |
| `3-refused-not-installed-{dark,light}.png` | `after/png/3-refused-not-installed-{dark,light}.png` |
| `4-refused-mid-turn-{dark,light}.png` | `after/png/4-refused-mid-turn-{dark,light}.png` |
| `5-transcript-after-switch-{dark,light}.png` | `after/png/5-transcript-after-switch-{dark,light}.png` |

Where the build differs from the demo, and why:
- **The line under another engine's list** sits below the list's scroll, so it is always in view. The
  demo had it at the end of the list, where a long list, or the shorter window, hides it. It matters
  most mid-turn, when it says why the rows are disabled.
- **OrcaCode's providers.** The rail is the engines' now, so OrcaCode's own provider rail is gone. An
  engine with several providers names each row's provider in the hint slot, as a search already did.
- **The conversation across a switch.** ACH-155 marks the switch as a session start, and the
  transcript showed only the latest session. An engine switch no longer hides what came before
  (`visibleSections` in `web/turns.ts`); a new session the user starts still does, as before.

`after/shots.mjs` takes them from a Vite build of the branch, with `after/fixture.mjs`'s data and
ACH-121's harness, trimmed (no PodCode server runs). Chrome is headless on CDP_PORT, as for the
demo's shots. `after/shots.log` holds what each shot read: the engine label, the note, the switch
line, and that the earlier turn is still shown.
