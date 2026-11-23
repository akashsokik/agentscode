# ACH-82 build: the composer footer, option A (quiet row)

Built from the approved demo (docs/demos/ACH-82 at 7f2a4ef on feat/ACH-82-composer-footer-demo;
ACH-D119, which replaces ACH-D118). Branch feat/ACH-82-composer-quiet-row, base local main 2ac3558.

Local main at 2ac3558 holds option B, the one-row footer, which was built first and then
replaced: this commit turns it into option A. B's own build folder (docs/demos/ACH-82/build) is
moved here and rewritten; its screenshots and check are in the history at 2ac3558.

## What the footer is now

web/panes/Composer.tsx (the one composer every agent pane uses, the SuperAgent's included)
- Two rows, as before ACH-82 and as MonoCode has them: the toolbar in the box, and one line under
  the box.
- The toolbar: attach, the session menu ("..."), the model and effort picker, the access picker,
  today's two key hints while there is something to send and room for them, then Send or Stop.
- The line under the box: the folder as a word (the project's name, or "Own workspace" for an
  agent with no project), with its path as the tooltip; the branch; what is queued; and the context
  as the number with its ring ("31%"). The word "context" is gone, and no path is drawn.
- Stop is a neutral grey (`bg-content/14`); only Send has the bright fill. Kept from B.
- The model picker has no fill until it is open or pointed at. Kept from B.
- A label is whole or not there. The pickers do not shrink; their labels fold away as the
  composer narrows. The branch may shorten, but not below 7rem; with less room it is not drawn.
  The key hints are whole or not drawn.

web/composer/ModelPicker.tsx: no fill on the trigger; its name, effort and tier fold away below a
384px composer (320px before ACH-82).

web/mono/AccessPicker.tsx: its label folds away below a 512px composer (384px before ACH-82),
and it no longer shrinks, so the label is never cut mid-word.

No new exported component, and no shortcut added. The model and its effort are named only in the
picker (ACH-D70).

## "Copy folder path" in the session menu: removed

B had no line under the box, so it put the folder's path in the "..." menu. With the line back,
the path is the tooltip of the folder's word again, as it was before ACH-82, so the menu row is
removed. The session menu is as it was: New session and Agent settings.

## Which composers this covers

- Agent panes and the SuperAgent's pane: one component (`Composer`).
- Left alone, because they do not have this footer: the channel composer, the Home pane's box and
  the quick composer.

The pane header is not touched.

## Where the build differs from the demo

1. Icons, the key hints' look and the engine mark are the app's own.
2. At the very narrowest (a pane under about 340px), what is queued is not shown, so the folder's
   word stays whole. A project name too long for the line still shortens with an ellipsis, as the
   path did before.
3. The picker labels fold away a little sooner than before ACH-82 (see above), because the
   pickers no longer shrink.

What shows from which pane width (measured by check.mjs): the folder's word always; the model
name and effort from 400px; the access level's label from 540px; what is queued from 340px; the
branch from 380px; the key hints from 380px.

## Checks

- npm run typecheck: passes.
- npm test: 1228 pass, 0 fail. tests/composerFooter.test.ts (8 tests) covers the footer's markup.
- npx vite build: passes.
- Browser check on the built composer (check.mjs): 28 checks, all pass. Sixteen self-tests first
  break a copy of the composer and expect each rule to be caught. Then 496 scans: four agents (a
  branch agent, a one-project agent, another engine, the SuperAgent), idle and running, empty and
  typing, at 31 pane widths from 300 to 900px. Rules: the toolbar and exactly one line under the
  box; flat; nothing outside its row or overlapping; every control 26px and each row on one centre
  line; a label whole or not there; the model only in the picker; the folder a word with its path
  in the tooltip and no raw path drawn; the context once, at the end of the line under the box; no
  fill on the picker; Stop never Send's colour; no shortcut added. Then both themes at the demo's
  two widths, the states (Send off, on, queueing; Stop making the real stop call), the path
  tooltip for three kinds of agent, and the session menu unchanged.

## Screenshots

From the built UI on a temp data dir (OSI-N5), dark and light (`-light`).

- compare/: the approved demo's option A above the built app: states-dark.png, states-light.png
  (idle, typing, running; wide and narrow), other-agents-dark.png, other-agents-light.png (the
  SuperAgent, another engine, a one-project agent).
- shots/: jun-idle, jun-typing, jun-running (each -wide and -narrow), super-running-wide,
  cody-running-wide, solo-running-wide.

## Running it again

    npx vite build --outDir /tmp/ach82-dist --emptyOutDir
    ACH82_INFO=/tmp/ach82.json node docs/demos/ACH-82/build-a/fixture.mts /tmp/ach82-dist
    # headless Chrome with --remote-debugging-port=9333, then:
    node docs/demos/ACH-82/build-a/shots.mjs /tmp/ach82.json /tmp/ach82-shots
    node docs/demos/ACH-82/build-a/check.mjs /tmp/ach82.json

The fixture uses a temp HOME and data dir and a fake runner; it never touches real PodCode data.
