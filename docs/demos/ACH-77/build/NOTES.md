# ACH-77 build: Overview, Notes, Decisions and Routines tab content

Built from the approved demo (docs/demos/ACH-77 at 8a3c9cd on feat/ACH-77-tab-content, ACH-D107).
Branch feat/ACH-77-tab-content-build, base local main 27aaa86.

Not touched: Issues, Comms, Work, Changes (ACH-78), the tab strip, the main top bar, the terminal
(ACH-D104, ACH-D105).

## What changed

Overview (web/right/AgentOverview.tsx, overviewPresentation.ts, overviewModel.ts)
- "Needs you" comes first and is only drawn when something waits. It uses the real QuestionPrompt
  and ApprovalRow, so answering goes through the real approval call.
- One status line in words with how long ("Working · 14m", "Waiting for you · 6m",
  "Idle · finished 26m ago"). Only the waiting state is in the warning colour.
- A working agent's task is a 16px heading. An idle agent's last result is 13px text under a quiet
  "Last result" label.
- The actions sit right under the task. Stop only when working, "Open diff · N files" only when
  files changed. Nothing is greyed out.
- Produced is counted in its label ("2 commits · 9 files · 1 walkthrough · 1 report"); the diff row
  shows + and - counts.
- Team view: one two-line row per member with the state in words, who needs you first.
- No plan steps or bars (ACH-D100).

Notes (web/notes/NotesView.tsx)
- Two-line rows: the title first and whole, then the id chip, the sort ("Lesson", "Known problem",
  moved out of the title), who, when, and "cited N×" from the real citation count.
- The header counts what is there ("4 in force · 4 notes"). The toolbar wraps at narrow widths.
- A replaced entry says "replaced by" or "outdated by" with the other chip.
- An open entry shows what it replaces, or what replaced it, right under its title with the other
  title. The empty "Replaces: Nothing" row is gone. "Recorded by" is "Added by". Copy ID is in the
  header.

Decisions (DecisionsView in web/panes/SuperPanel.tsx, decisionTimeline in web/panelList.ts)
- One timeline by day: what it did and what you answered, in the order they happened.
- A question still waiting is at the top with its option buttons and "Not now" (real answer call).
- Undo is on the row for every step that can still be undone (real undo from the decision log).
- The autonomy line is two plain lines, no box, with Pause or Resume beside it, and says how many
  of today's steps can still be undone.
- Filters: All, On its own, Asked you. "For your request" and "Full autonomy" are words in the
  second line, not badges.

Routines (RoutinesView in web/panes/SuperPanel.tsx, routineWhen in web/panelList.ts)
- Two-line rows: the name, then the schedule in words with the last run ("Daily at 09:00 · ran 36m
  ago", "Every 12 hours · ran 2h ago · next in 10h", "Off · last ran 15 Nov").
- A switch on every row. Edit opens the same form as Add, filled in.
- Proposals are shown open with why, Confirm and Reject.
- No run history and no Run now: the data for them does not exist.

The two opt-ins (web/ui/PanelList.tsx)
- PanelRow `sub`: a second line under the title. A row without it is unchanged (30px, one line).
- PanelToolbar `wrap`: the filter may drop under the search at narrow widths. Without it, unchanged.
- No other generic component was added. Issues uses neither.

## Where the build differs from the demo

- Title length. The demo says "whole, on up to two lines". A title may be 120 characters, which is
  three lines at 280px, so PanelRow does not cut a two-line row's title at all. Decisions holds a
  step's summary to two lines itself (as in the demo), whole when the row is opened.
- Team Overview lists the latest 5 outputs and says "latest 5" when there are more.
- An open note's "Mentioned in" rows use the app's existing wording ("Ellis, in your chat").
- The fixture's avatars and dates are the app's real ones, so colours and days differ from the demo.

## Checks

- npm run typecheck: passes.
- npm test: 1191 pass, 0 fail. tests/tabContent.test.ts (17 tests) covers each tab's states and
  actions; tests/issueKeyChips.test.ts and tests/overviewOutputRows.test.ts were updated to the new
  markup and wording.
- npx vite build: passes.
- Browser check on the built UI (check.mjs), 21 checks, all pass: the UI rules in 42 views (7 tab
  states x 3 widths x 2 themes: nothing outside the panel, no shadow, no one-sided border, no boxed
  card, chips whole with their glyph, note titles whole, no model names), and every action through
  the real API: answering an agent's question, Undo, answering a waiting question, the filters,
  Pause and Resume, the routine switch, Confirm, Edit and Save.

## Screenshots

From the built UI on a temp data dir (OSI-N5), 340px wide panel, dark and light (`-light`).

- compare/: the approved demo above the built app, per tab: overview, notes, decisions, routines,
  each as -dark.png and -light.png.
- shots/: overview-working, overview-needs-you, overview-idle, overview-team, notes,
  notes-replaced, notes-search, notes-open, decisions, decisions-open, decisions-asked,
  decisions-280, routines, routines-open, routines-add.

## Running it again

    npx vite build --outDir /tmp/ach77-dist --emptyOutDir
    ACH77_INFO=/tmp/ach77.json node docs/demos/ACH-77/build/fixture.mts /tmp/ach77-dist
    # headless Chrome with --remote-debugging-port=9333, then:
    node docs/demos/ACH-77/build/shots.mjs /tmp/ach77.json /tmp/ach77-shots login
    node docs/demos/ACH-77/build/check.mjs /tmp/ach77.json

check.mjs changes the fixture's data, so take the screenshots first. The fixture uses a temp HOME
and data dir and a fake runner; it never touches real PodCode data.
