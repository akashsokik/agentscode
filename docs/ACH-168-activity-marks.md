# ACH-168: agent-coloured activity marks (ACH-167 look, ACH-D176, ACH-D177, ACH-D178)

A working agent's mark shows what it is doing, in the agent's own colour, as one of four original dot motions from Pia's approved demo (docs/demos/ACH-167 at 2adda7d): thinking, reading files, editing files, running tools.

## Where

- The transcript, everywhere a working mark shows (ACH-D177): the turn's working row (20 px), and each running work group's tile ("Running 3 commands", "Reading files", 14 px). Tool lines carry no mark of their own.
- The sidebar (ACH-D178): AgentStateMark on an agent card or row (14 px, with the elapsed time kept), and the rail icon's corner (10 px).
- Everywhere else keeps the StatusMark pending spinner: Comms, tabs, the status bar, Quick, Activity, the pane header, and channel or project summary rows (they stand for several agents, so there is no one colour).

## Which motion

`activityMotion` (web/activityMotion.ts) uses the running tool call first, by the Claude-style names every engine maps to: Read, Grep, Glob, WebFetch and WebSearch read; Edit, MultiEdit, Write and NotebookEdit edit; anything else runs. With no tool running, the engine's activity line decides ("Reading", "Searching", "Looking for"; "Editing", "Writing"; "Running", "Using", "Delegating"). Anything else, including "Thinking", is thinking. A work group's tile uses its kind (`phaseMotion`). The sidebar has no tool entries, so it uses the activity line.

## How it runs

- One window-wide scheduler on a 50 ms `setInterval`, not requestAnimationFrame. It runs only while a mark is on screen (IntersectionObserver), the window is visible, and Reduce Motion is off. Otherwise it is stopped. Under Reduce Motion each mark shows one of four still glyphs.
- Each motion is baked once per size, colour, theme and scale into a sprite strip, in an LRU cache of 32. A frame is one clear and one drawImage, and is skipped when unchanged.
- Light theme draws the dots more opaque (resting alpha at least 0.3) and in a deeper shade of the agent's colour. The marks are flat: no glow, shadow, gradient or WebGL.
- StatusMark takes an `activity` prop for its pending state, drawn in an internal canvas. There is no new exported component. A transcript sets the agent's colour through `AgentMarkColour`, so the shared tile shows the mark there and the spinner elsewhere.

## Benchmark (inside Electron)

The benchmark used the app's Electron version (45.2.2, Chrome 156). A harness page renders the real StatusMark: 24 transcript-size marks plus 4 sidebar-size marks, against the same number of pending spinners. Each sample ran in a fresh offscreen window (ALL-D20), with a 3 s warm-up and 8 s measured, in the order A/B/B/A/A/B. CPU comes from `app.getAppMetrics()` (percent of one core) for this window's renderer, the GPU process and the browser process. Each sample is valid only if the activity marks' timer runs and frames advance, and if all 28 spinner animations run.

| Median of 3, % of one core | Spinner | Activity marks |
| --- | ---: | ---: |
| Renderer | 0.077 | 0.119 |
| GPU process | 0.285 | 0.398 |
| Browser process | 0.118 | 0.050 |
| Total | 0.486 | 0.568 |

The activity marks cost about 0.08 points of one core more than the spinners for 28 marks. Working-set memory across all Electron processes was noisy between samples: spinner median 422 MiB, activity marks 471 MiB.

Limits: offscreen windows render without the on-screen compositor, so GPU-process CPU is not the same as in a visible window, and this is CPU time, not GPU utilisation. The full app with real agents was not measured. In the app there are far fewer than 28 marks: one working row and one group tile per working agent's open transcript, plus one sidebar mark per working agent.
