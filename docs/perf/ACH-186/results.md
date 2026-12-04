# ACH-186 — keep unchanged transcript turns out of streamed updates

Behaviour/performance-only slice from `ca1b6b45525fff1d9ada8743e218df6047c9c0e9` (v0.4.1).
No layout, text, colour, animation or interaction redesign. No `web/store.ts`, `web/comms.ts`,
composer, provider, server, activity-mark or polling changes.

## Changes

- `web/turns.ts`: per-transcript structural sharing after the full existing grouping pass. A turn
  is reused only when its id, start time, prompt reference and ordered immutable item references
  remain the same. A late correction rebuilds its own turn; markers/queued prompts keep the existing
  full grouping semantics. Only the previous result is retained; no global transcript cache.
- `web/transcriptView.ts`: pure memo comparator for non-live turn props, plus a stable Comms selector.
  The comparator checks interaction props, qualified-name machine identity, role, status and resolved
  avatar appearance. Live turns never bail out. Peer/report changes invalidate Comms context by
  ordered message references; prose-only changes do not.
- `web/panes/Transcript.tsx`: memoized `TurnView`, stable fold toggle handler and shared empty
  approvals array. Real context/store updates still reach descendants. Existing prompt-based keys,
  repeated-message fallbacks, stateful folds and approvals are preserved.
- Reuse one locale-aware `Intl.DateTimeFormat` rather than repeatedly constructing formatting work
  for historic times. Current-locale output is checked against the former formatting expression.
- Run `fit()` on mount/anchor changes and ResizeObserver delivery, not every React render. Observe
  the viewport, content and anchor, so queued rows changing anchor height are still measured even
  if the total content height remains fixed. Existing follow/reader-position logic is unchanged.

## Matched offscreen benchmark

Same ACH-185 scenario and owner, no profiler or tracing: production Vite bundles, Chrome
158.0.8127.108, 1600×1000 CSS px, DPR1, dark/normal motion, three panes × 50 historical turns,
nominal 60 cumulative entry updates/s, 2s feed warm-up + 12s measurement. Fresh headless profile
per sample. Both sides reported 843 feed events over the whole warm-up/measurement/tail, 150 turns,
three populated panes and zero page errors. Source at `ca1b6b4` and after working tree were built
separately; no app changes were made during sampling. The three owned base runtime files are
identical between the historical ACH-185 source `5c2aad7` and this base, but the comparison below
uses fresh `ca1b6b4` samples, **not** historical numbers.

Three before and three full-after samples, interleaved around the step checks:

| Metric | Before samples | After samples | Before median | After median |
| --- | --- | --- | ---: | ---: |
| Renderer CPU, % one core | 77.7, 77.0, 77.3 | 51.3, 51.4, 52.2 | **77.3** | **51.4** |
| GPU-process CPU, % one core | 6.3, 5.9, 6.3 | 5.8, 6.2, 6.3 | 6.3 | 6.2 |
| Main-thread busy, % wall | 58.5, 58.2, 58.5 | 39.5, 39.4, 40.0 | **58.5** | **39.5** |
| Script duration, % wall | 38.7, 39.0, 38.8 | 21.9, 21.6, 21.7 | 38.8 | 21.7 |
| Layout duration, % wall | 7.5, 7.5, 7.5 | 7.4, 7.4, 7.5 | 7.5 | 7.4 |
| Style duration, % wall | 1.9, 1.7, 1.9 | 1.5, 1.5, 1.7 | 1.9 | 1.5 |

Renderer median improves **25.9 percentage points of one core (33.5% relative)**, main-thread busy
19.0 points (32.5% relative). GPU-process CPU is CPU time, not hardware GPU utilization. Heap
endpoints vary across these short samples and do not establish a retained-RAM improvement.

### Step checks, single samples only

| Change state | Renderer CPU | Main-thread busy |
| --- | ---: | ---: |
| Base | 77.7% | 58.5% |
| Structural sharing + stable context + turn memo | 52.9% | 40.8% |
| Above + cached clock | 51.1% | 39.2% |
| Above + resize/anchor-only geometry | 51.3% | 39.5% |

These sequential single samples are not enough to claim an independent formatter or geometry saving;
the small last-step difference is noise. The combined repeated comparison is the result supported
here. Most observed gain comes from not re-rendering all old turns on each new chunk.

## Actual render/commit counts

Separate **instrumented** builds, same fixture and 12s window, add render counters + layout-effect
commit counters to `TurnView`/`UserMessageBlock`, and a React DevTools commit hook. Counters are
build-time measurement transforms in the agent workspace, **not production code or the primary CPU
bundle**. Do not mix counter counts into the uninstrumented CPU results above.

| Counter | Before / 12s | After / 12s | Before / s | After / s |
| --- | ---: | ---: | ---: | ---: |
| History TurnView renders/commits | 35,427 | **0** | 2,952.25 | **0** |
| Live TurnView renders/commits | 723 | **723** | 60.25 | **60.25** |
| UserMessageBlock renders/commits | 36,150 | **723** | 3,012.5 | **60.25** |
| Whole-root React commits | 504 | 521 | 42.0 | 43.42 |

The root commit frequency is **not reduced**; work inside commits is reduced. It would be false to
claim this is event batching or fewer live commits. Three small local clocks can also commit while
the feed runs. History rows can still legitimately update for a correction, peer report, identity,
appearance or fold interaction. The zero applies to prose-only stream updates in this fixture.

## Top costs after the patch

Diagnostic sampled/traced run, separate from primary timing: after source-mapped self samples were
about 0.42% in Transcript.tsx and 3.17% React DOM, compared with historical-baseline 18.19% and 12.44%.
The before attribution source files are identical here, but traces are different runs and these are
not causal savings estimates. After's visible top scripted work is now micromark tokenization
(3.28%), hast-to-JSX (2.45%), tree visitation (2.17%) and React Markdown (1.04%). The live growing
reply is still parsed/rendered; no source content was dropped to make it fast.

The remaining cost suggests a later bounded live-entry batching/streaming-Markdown slice might help,
but `web/store.ts` is deliberately untouched (ACH-183 owns it). Any subsequent batching must preserve
approval, tool completion, stop and reconnect ordering and be measured separately. This change does
not claim raw store reducer work is expensive or that global subscriber batching is necessary.

## Correctness and no-look-change checks

- Typecheck passed across web/server/desktop configs.
- Full suite: **1796 passed, zero failed/skipped**. Existing transcript, turn, usage and scroll tests
  pass. Five new tests cover structural sharing invalidation, markers/queued prompts, memo prop
  invalidation, late peer/report updates and locale-format equivalence.
- One quick read-only review approved the scoped runtime/test diff (ALL-D21); no second pass.
- Actual headless built-page checks, both base/after, exercise a new prompt+marker, growing live prose,
  bottom-following, wheel-up reader position, a late historic prose correction, appearance/removal
  of a tool approval, a settled reply and opening the completed work fold. Results, visible text and
  final scroll geometry are identical.
- `initial-before.png` / `initial-after.png` and `static-before.png` / `static-after.png` are
  byte-identical PNG pairs from the same browser build with frozen clocks and reduced motion.
  This proves the checked states match, not every possible platform/theme/state.
- Browser capture/control runs are headless (ALL-D20). No windows focus, live data or APIs. Every
  created page/browser exited and each fresh profile was removed; final process scan found no
  owner/scenario/browser leftovers (ALL-N33). No persistent dev server was started.

## Reproduce the CPU comparison

From each before/after worktree, with matching dependencies and the same installed Chromium:

```sh
# Use distinct fresh output directories; builds are outside the measurement interval.
./node_modules/.bin/vite build --outDir /tmp/ach186-before-dist --sourcemap
node docs/perf/ACH-185/profile-all.mjs /tmp/ach186-before-dist /tmp/ach186-before-a --plain --case=token-stream

# Repeat in the after worktree with a new dist/output path; alternate A/B, B/A, A/B for 3 per side.
./node_modules/.bin/vite build --outDir /tmp/ach186-after-dist --sourcemap
node docs/perf/ACH-185/profile-all.mjs /tmp/ach186-after-dist /tmp/ach186-after-a --plain --case=token-stream
```

`measurements.json` preserves the six primary metric objects and step/counter/functional data;
`before-*.txt` / `final-*.txt` preserve exact metric/error output; `after-profile-mapped.json` keeps
mapped diagnostic top costs. Original raw profiles, instrumented build/counter hooks and functional
scenario are available in Pia's workspace at
`/Users/akashswamy/.podcode/agents/4d248470-b3e6-4188-9af1-1377964b1a1d/workspace/ach186-benchmark`.
These paths are evidence references, not runtime dependencies. The normal CPU method is the committed
ACH-185 harness, unchanged by this slice.

No push, local-main merge, app rebuild/restart or live performance claim is made in this commit.
The lead owns integration after the single review. This targets client rendering, not engine inference
or concurrent build/test CPU; it cannot eliminate all laptop load from many active agents.
