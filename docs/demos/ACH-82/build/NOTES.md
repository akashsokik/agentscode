# ACH-82 build: the one-row composer footer (option B)

Built from the approved demo (docs/demos/ACH-82 at 7f2a4ef on feat/ACH-82-composer-footer-demo;
ACH-D118). Branch feat/ACH-82-composer-one-row, base local main 6b9b4aa.

## What changed

web/panes/Composer.tsx (the one composer every agent pane uses, the SuperAgent's included)
- The line under the box is gone. The footer is one row.
- The row, left to right: attach, the session menu ("..."), the model and effort picker, the
  access picker, then what shows while there is room, then the context and Send or Stop.
- The context is the number with its ring ("31%"), beside Send or Stop. The word "context" is
  gone. An engine that reports no context shows no gauge.
- Stop is a neutral grey (`bg-content/14`); only Send has the bright fill.
- What shows while there is room: what is queued, then the branch, or today's two key hints while
  there is something to send. Each is whole or not there; the branch may shorten, but not below
  7rem. No breakpoints: the slot is one line high and wraps, so an item that does not fit is not
  drawn.
- The folder is no longer named in the footer. Its path is in the session menu, as "Copy folder
  path" with the path under it, and in the branch's tooltip.

web/composer/ModelPicker.tsx
- The trigger has no fill until it is open or pointed at.
- Its name, effort and tier fold away below a 448px composer (was 320px): the row now also holds
  the context gauge.

web/mono/AccessPicker.tsx
- Its label folds away below a 576px composer (was 384px), for the same reason. Neither picker
  shrinks any more, so a label is never cut mid-word.

No new exported component, and no shortcut added. The model and its effort are named only in the
picker (ACH-D70).

## Which composers this covers

- Agent panes and the SuperAgent's pane: one component (`Composer`), so both are covered.
- Left alone, because they do not have this footer: the channel composer
  (web/panes/ChannelComposer.tsx), the Home pane's box (web/panes/HomePane.tsx) and the quick
  composer (web/quick/QuickComposer.tsx). Each has its own Send button and no model picker, no
  context gauge and no line under the box.

## The folder path, and the pane header

ACH-D118 says the folder's path "stays reachable from the pane header". That does not hold today,
so the path is kept reachable in the composer instead, and the header is not touched:

- All-projects agents and the SuperAgent: the header says "All projects". No folder, no path.
- An agent on one project: the header says nothing about its project
  (web/panes/AgentProjects.tsx:21 returns nothing below two projects).
- An agent on several projects: "first + N" with a hover card.

So a one-project agent's pane no longer names its project anywhere; it is in the Overview tab and
in the session menu's path. Naming it in the header is a change to web/panes/AgentPane.tsx, which
is outside this task's scope: it was reported to the SuperAgent before this was committed.

## Where the build differs from the demo

1. What is queued comes before the branch, not after it: it is the first thing to keep when room
   runs short.
2. At a narrow pane, what is queued is not shown (the demo drew "1 queued" at 340px). With the
   app's real widths it does not fit beside the context there; it shows from about 360px.
3. The folder's path is in the session menu (see above); the demo had no such row.
4. The key hints, icons and the engine mark are the app's own.

What shows from which pane width (measured by check.mjs): model name and effort from 460px, the
access level's label from 600px, what is queued from 360px, the branch from 420px, the key hints
from 440px.

## Checks

- npm run typecheck: passes.
- npm test: 1228 pass, 0 fail. tests/composerFooter.test.ts (8 tests) covers the footer's markup.
- npx vite build: passes.
- Browser check on the built composer (check.mjs, the demo's check ported): 25 checks, all pass.
  Fifteen self-tests first break a copy of the composer and expect each rule to be caught. Then
  496 scans: four agents (a branch agent, a one-project agent, another engine, the SuperAgent),
  idle and running, empty and typing, at 31 pane widths from 300 to 900px. Rules: one row; flat;
  nothing outside the box or overlapping; every control 26px on one centre line; a label whole or
  not there; the model only in the picker; no raw path; the context once, beside Send or Stop; no
  fill on the picker; Stop never Send's colour; no shortcut added. Then both themes at the demo's
  two widths, the states (Send off, on, queueing; Stop making the real stop call), and the
  folder's path in the session menu for three kinds of agent.

## Screenshots

From the built UI on a temp data dir (OSI-N5), dark and light (`-light`).

- compare/: the approved demo above the built app: states-dark.png, states-light.png (idle,
  typing, running; wide and narrow), other-agents-dark.png, other-agents-light.png (the
  SuperAgent, another engine, the session menu with the folder path).
- shots/: jun-idle, jun-typing, jun-running (each -wide and -narrow), super-running-wide,
  cody-running-wide, solo-menu-wide.

## Running it again

    npx vite build --outDir /tmp/ach82-dist --emptyOutDir
    ACH82_INFO=/tmp/ach82.json node docs/demos/ACH-82/build/fixture.mts /tmp/ach82-dist
    # headless Chrome with --remote-debugging-port=9333, then:
    node docs/demos/ACH-82/build/shots.mjs /tmp/ach82.json /tmp/ach82-shots
    node docs/demos/ACH-82/build/check.mjs /tmp/ach82.json

The fixture uses a temp HOME and data dir and a fake runner; it never touches real PodCode data.
