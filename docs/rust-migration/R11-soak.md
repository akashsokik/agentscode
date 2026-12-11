# R11 long run: the soak harness and the core=ts baseline (ACH-367)

The flip to `"core": "rust"` (ACH-350) needs a long run on a copy of a real-shaped home, with memory and CPU measured against the TypeScript baseline (PLAN.md R11; ACH-276). This document covers the harness, how to run it, the core=ts baseline (ACH-367), core=rust against core=ts on the same home (ACH-349, [below](#corerust-against-corets-4-hours-ach-349)), and the evidence for the flip once ACH-477 fixed the flush (ACH-492, [at the end](#after-ach-477-the-evidence-for-the-flip-ach-492)).

## How to run it

```sh
(cd rust && cargo build --release --workspace --bins)    # podcode-core, and podcode-engines beside it for core=rust (ACH-N270)
node --import ./tests/isolate.ts scripts/rust-soak/run.ts --minutes 10                 # the dry run, about 11 minutes
node --import ./tests/isolate.ts scripts/rust-soak/run.ts --minutes 240 --detach       # the long run; returns at once
node --import ./tests/isolate.ts scripts/rust-soak/run.ts --minutes 240 --core rust --detach   # the same under core=rust
node --import ./tests/isolate.ts scripts/rust-soak/compare.ts <core=rust out> <core=ts out>    # the two side by side
```

Run the core=rust and core=ts soaks at the same time, from one build, and from a copy of the checkout (`git archive`, then the built binaries and node_modules), so the two see the same machine load and nothing you edit or rebuild reaches a running soak. A detached run lives for hours: under PodCode, a turn is not woken when it ends (ALL-N51), so wait in a turn or have someone wake you.

Options:
- `--core ts|rust`, `--target rust|ts`: the default is target rust, core ts (podcode-core as the front door, the TypeScript server behind it, as a build ships). `--core rust` switches the core to Rust in the run's rust.json; podcode-core then takes `rust-core.lock` with `"core"` in its `owns`, and the TypeScript server reads the lock and runs in its core=rust mode (ACH-355).
- `--scale` (0 to 1, default 1), `--seed` (default 367), `--pace-ms` (mean gap between operations, default 1000), `--sample-ms` (default 5000), `--out <dir>`.

Output goes to `--out` (default a new folder under the system temp dir): `samples.jsonl`, `probes.jsonl`, `events.jsonl`, `ops.jsonl`, `run.json`, `summary.json` and `summary.md`. With `--detach` also `soak.pid` and `soak.log`.

**Safety:**
- Every run uses scratch folders only. The home template is in the temp dir, and each run copies it into its own temp run folder. A path under the live `~/.podcode` is refused.
- The server is started by tests/contract/target.ts in contract mode, with stand-in engines. No window ever opens (ALL-D20).
- `--detach` runs the soak as its own process, writes its pid to `soak.pid`, and stops by itself at `--minutes` plus 15 minutes at the latest. It only ever stops its own server's process group (ALL-N47). To stop it early, `kill <pid from soak.pid>`: it shuts its server down and still writes the summary.

## The home

`scripts/rust-soak/home.ts` builds it once per seed and scale.
- Projects, agents, channels, posts and issues go in through a TypeScript server's own routes.
- What has no route (peer mail, conversations, transcripts) is written with the server's Store, as tests/contract/homes/generate.ts does.
- Text comes from a seeded generator, with common words, made-up words, file references and ids, so it does not parse unrealistically fast (measurements.md (d)).

| | Soak home (scale 1) | Live, measured (inputs/measurements.md) |
| --- | --- | --- |
| Agents | 18 | 18 |
| Peer messages / conversations | 2,000 / 366 | 2,000 / 366 |
| state.json | 5.7 MB | 5.14 MB |
| Issues | 72 (1.5 times the 48-issue bench), about 45% done | 33 active in a day |
| super.json + issues.json | 0.45 + 0.25 = 0.70 MB | 0.56 + 0.35 = 0.91 MB |
| Largest transcripts | 65, 24, 17, 17 MB, then 14 of 1 MB | 65 (60), 24, 17, 17 MB |
| Entry size | log-normal, median 1.1 KB, p90 5 KB | p50 1.1 KB, p90 5.0 KB |
| Channels / posts | 8 / 96 | |
| Whole home | 150 MB, 51 files | |

The issue text limit (4,000 characters) keeps the backlog a little under the live size.

## The traffic

`scripts/rust-soak/driver.ts` uses only what any client uses: HTTP with the user key, the app socket, and agents' `/api/comms` tool calls made inside their turns with each turn's own token. So a core=rust run needs no change. It never imports the server.

Operations are picked by weight, with exponential gaps around the pace (bursts and lulls):

| Operation | Weight | What it does |
| --- | --- | --- |
| turn | 28 | A prompt to an agent, half of them to the four with the big transcripts. |
| mail-prompt | 18 | A prompt asking an agent to mail another. In that turn the agent calls `send_message` (`mail`). |
| issue | 14 | A new issue, then a prompt to an agent in its project. In that turn the agent calls `claim_issue` and `submit_issue` (`claim`, `submit`). |
| tick | 10 | The contract clock moves a minute, then `/__contract/tick` runs the SuperAgent's minute. |
| transcript | 10 | GET the entries of one of the four big transcripts. |
| reconnect | 8 | The app socket closes and reopens, then resumes a big transcript from its last entry (ACH-238). |
| post | 6 | A channel post with no mentions. |
| state | 6 | GET /api/state. |

Every turn that reaches a stand-in engine, whatever started it (a prompt, mail, an offered issue, a wake-up), is answered by one pump. It sometimes makes a Bash tool call, then gives a reply of 0.2 to 2.7 KB. Every answer is counted by operation and status. A 503 "core route not ported" from a core=rust run is counted, never thrown.

## What is measured

`scripts/rust-soak/sampler.ts`, from outside the server:
- **Memory and CPU:**
  - The process listening on the run's port and its descendants are found with `lsof` and `ps` every 5 s. The stand-in engines are counted apart.
  - The server is podcode-core, the TypeScript server, and under core=rust the engine host: one `podcode-engines` process per agent runner, which runs the engine adapters that live inside the TypeScript server under core=ts (ACH-349).
  - RSS: the peak; the steady value (the median over the last hour, or the last third of a shorter run); start and end; and per process (podcode-core and the TS server).
  - CPU as the mean of cumulative CPU time over wall time (one core is 100%), and by hour.
- **Stalls:**
  - GET /api/health once a second; a probe over 200 ms is a stall.
  - The TypeScript server's own `logs/stalls.log` lines (ACH-230), when there is one.
- **Events:** every app socket message, by type and size.
- **Load:** the 1-minute load average with each sample. This machine runs many agents at once, so probe latency, and with it the stall count, depends on load. RSS and CPU time depend on it much less. Compare ACH-349's stalls only at a similar load.

Limits:
- Contract mode and stand-in engines. Turns cost the server what real turns cost it (transcripts, events, mail, issues), but no real engine CLI runs.
- The SuperAgent's minute runs when the driver ticks, not on a real 60 s timer.
- The same holds for core=rust, so the two runs compare.

## Results

### Dry run (10 minutes)

2026-12-10 12:00 UTC, `--detach`, on main 0367f4c's harness, target rust with core ts, full-scale home (sha256 627777bd…).
The run went end to end with no failed probe and no stall over 200 ms.
One driver gap showed up: `issue` hit the 50-open-issue cap (409, "50 issues are open already"), because the soak never closed what it handed in. de440dc closes handed-in soak issues, and the baseline below runs with it.


9.9 minutes; load average (1 min) 5.53 to 51.41, median 10.56.

| Measure | Value |
| --- | --- |
| Server RSS: peak / steady / start / end | 363.1 / 291 / 216.6 / 291.7 MB |
| Server RSS peak by process | podcode-core 11.2 MB, ts-server 351.9 MB |
| Server CPU, mean (one core = 100%) | 3.4% |
| Stand-in engines: RSS peak / CPU mean | 342.5 MB / 0% |
| Helpers the server runs (ps, git): RSS peak | 64.3 MB |
| /api/health probes: p50 / p95 / p99 / max | 2.9 / 7.2 / 17.2 / 69.7 ms (595 probes, 0 failed) |
| Stalls: probes over 200 ms / TS stalls.log lines | 0 / 2 |
| Socket events: count / total | 5101 / 8.2 MB |

| Event | Count | p50 size | Max size | Total |
| --- | --- | --- | --- | --- |
| agent | 2185 | 1623 B | 2058 B | 3506 KB |
| entry | 2404 | 593 B | 3934 B | 2779 KB |
| snapshot | 1 | 1697621 B | 1697621 B | 1658 KB |
| message | 297 | 1329 B | 2067 B | 374 KB |
| superPatch | 36 | 1749 B | 1869 B | 58 KB |
| post | 34 | 650 B | 912 B | 22 KB |
| conversation | 99 | 214 B | 214 B | 21 KB |
| channel | 34 | 480 B | 482 B | 16 KB |
| dream | 9 | 382 B | 480 B | 4 KB |
| terminals | 1 | 35 B | 35 B | 0 KB |
| build | 1 | 26 B | 26 B | 0 KB |

| Operation | Count | Statuses | p50 / p95 |
| --- | --- | --- | --- |
| claim | 12 | 200: 12 | 9.8 / 65.1 ms |
| issue | 84 | 202: 12, 409: 72 | 3.7 / 46.8 ms |
| mail | 99 | 200: 99 | 3.5 / 11.5 ms |
| mail-prompt | 99 | 202: 99 | 12.8 / 36.3 ms |
| post | 34 | 201: 34 | 4.2 / 13.3 ms |
| reconnect | 49 | 200: 49 | 17.6 / 31 ms |
| state | 40 | 200: 40 | 8.6 / 16.4 ms |
| submit | 12 | 200: 12 | 18.3 / 67.9 ms |
| tick | 64 | 200: 64 | 6.1 / 16.7 ms |
| transcript | 60 | 200: 60 | 5.2 / 13.5 ms |
| turn | 182 | 202: 182 | 11.4 / 35.7 ms |

### Baseline: core=ts, 4 hours

2026-12-10 12:42 to 16:42 UTC, `--minutes 240 --detach`, on the harness at de440dc (handed-in soak issues closed), target rust with core ts, full-scale home (sha256 627777bd…, 150 MB, 51 files), seed 367, pace 1 s.
It ran to the end with no failed probe: 14,241 health probes and 22,505 operations, every one answered with its expected status (the 409s of the dry run are gone).

239.9 minutes; load average (1 min) 3.74 to 112.39, median 18.52.

| Measure | Value |
| --- | --- |
| Server RSS: peak / steady / start / end | 400.2 / 268.3 / 217 / 264.3 MB |
| Server RSS peak by process | podcode-core 10.6 MB, ts-server 389.5 MB |
| Server CPU, mean (one core = 100%) | 3.7%; by hour 3.9, 3.8, 3.3, 3.6 |
| Stand-in engines: RSS peak / CPU mean | 353.6 MB / 0% |
| Helpers the server runs (ps, git): RSS peak | 77.1 MB |
| /api/health probes: p50 / p95 / p99 / max | 2.6 / 10 / 33.7 / 1102.2 ms (14241 probes, 0 failed) |
| Stalls: probes over 200 ms / TS stalls.log lines | 11 / 12 |
| Socket events: count / total | 146265 / 205.4 MB |

| Event | Count | p50 size | Max size | Total |
| --- | --- | --- | --- | --- |
| agent | 59772 | 1624 B | 2262 B | 96344 KB |
| entry | 66433 | 580 B | 3964 B | 76419 KB |
| superPatch | 7780 | 1777 B | 7797 B | 24383 KB |
| message | 7887 | 1311 B | 2082 B | 10067 KB |
| snapshot | 1 | 1697621 B | 1697621 B | 1658 KB |
| conversation | 2629 | 214 B | 214 B | 549 KB |
| post | 856 | 606 B | 922 B | 509 KB |
| channel | 856 | 480 B | 482 B | 402 KB |
| dream | 49 | 382 B | 481 B | 20 KB |
| terminals | 1 | 35 B | 35 B | 0 KB |
| build | 1 | 26 B | 26 B | 0 KB |

| Operation | Count | Statuses | p50 / p95 |
| --- | --- | --- | --- |
| claim | 1946 | 200: 1946 | 6.9 / 25.1 ms |
| close | 1942 | 200: 1942 | 0 / 0 ms |
| issue | 1946 | 202: 1946 | 25.9 / 118.2 ms |
| mail | 2629 | 200: 2629 | 3.7 / 16.7 ms |
| mail-prompt | 2629 | 202: 2629 | 10.2 / 68.3 ms |
| post | 856 | 201: 856 | 3.5 / 15.9 ms |
| reconnect | 1095 | 200: 1095 | 11.1 / 33 ms |
| state | 794 | 200: 794 | 6.5 / 16.1 ms |
| submit | 1946 | 200: 1946 | 18.2 / 67.5 ms |
| tick | 1432 | 200: 1432 | 5.4 / 18.7 ms |
| transcript | 1404 | 200: 1404 | 4.3 / 11.3 ms |
| turn | 3886 | 202: 3886 | 10.1 / 66.7 ms |

**Memory over time.** The server's RSS settles after the first hour and then stays flat: no growth that a leak would show.

| Hour | Server RSS median / max | ts-server median | Load median |
| --- | --- | --- | --- |
| 1 | 308.8 / 400.2 MB | 298.6 MB | 24.5 |
| 2 | 276.0 / 361.0 MB | 267.1 MB | 17.8 |
| 3 | 265.2 / 362.9 MB | 256.0 MB | 6.8 |
| 4 | 268.3 / 305.9 MB | 259.2 MB | 32.7 |

**Stalls.** The 11 probes over 200 ms all came at loads of 19 to 63 in the first two hours, in clusters (13:41, 13:46, 14:05, 14:10, 14:48 to 14:51). The two longest, 1102 ms and 954 ms, were at loads 36 and 22. None came in the third hour, at a median load of 7. The machine runs many agents at once, so read the stall count against the load column, and compare ACH-349's at a similar load.

**What ACH-349 compares against.**
- Steady server RSS 268 MB (podcode-core 10.6 MB of it at peak; the TypeScript server the rest).
- Mean CPU 3.7% of a core, flat by hour.
- Health probes p50 2.6 ms, p99 33.7 ms.
- About 146,000 socket events, 205 MB, in four hours. agent events are the largest share (96 MB), then entry events (76 MB).

## core=rust against core=ts, 4 hours (ACH-349)

Each comparison is a pair: a core=rust soak and a core=ts soak started together on one machine. Each ran 240 minutes with seed 367 and pace 1 s, on the same full-scale home: sha256 16d8f511…, 150 MB, 51 files.
- **A fresh baseline.** The home was rebuilt from the same generator as ACH-367's 627777bd… home. Its agent ids are random, so a rebuilt home hashes differently, and every pair runs its own core=ts beside its core=rust rather than reusing ACH-367's.
- **One build per pair.** Each pair was built once with `cargo build --release --workspace --bins` and run from a frozen copy.

| Pair | Build | What it shows |
| --- | --- | --- |
| 3 (the result) | branch 099340be, main 583e2c86, with ACH-437 | core=rust as it would flip, from 23:03 to 03:03 UTC |
| 2 | branch 09d3be28, main 165eb23f | before ACH-437: the flush memory, from 21:38 to 01:38 UTC |
| 1, stopped at 87 min | branch 355a4bd8, main c3a31f9f | before ACH-416: OrcaCode turns hung under core=rust |

- **Locks in place.**
  - core=rust: podcode-core held `rust-core.lock` with `owns` ending in `"core"`, and the TypeScript server logged `"core": "rust" … the Rust core owns state.json, super.json, issues.json and the agents; this server only reads them`.
  - core=ts: the lock's `owns` was empty (the front door only).
- **Scratch only.** Temp run folders, stand-in engines and contract mode, and no window (ALL-D20). The live `~/.podcode` was never read or written.

### Result: pair 3, with ACH-437

From 23:03 to 03:03 UTC. Load (1 min) had a median of 29 and a maximum of 110. About 22,300 operations each, every one answered with its expected status, and every mail and claim prompt led to its tool call (2,465 of 2,465 under core=rust).

| Acceptance | core=rust against core=ts | Verdict |
| --- | --- | --- |
| Memory at or below the baseline | Steady server RSS 285.0 against 264.3 MB (108%); peak 375.2 against 345.9 MB (108%). podcode-core itself is flat at 86.6 MB steady and 112.7 MB at peak. | Above by 8%. Cause: the TypeScript server still resident beside the core (129 MB steady), by design until R14, plus one engine host per agent (70 MB), which stays after R14 ([below](#why-corerust-used-more-memory-and-what-is-left)). **Decided:** 108% is accepted for the flip before R14. podcode-core is 87 MB; the extra is the resident TS server, which R13 and R14 remove (SuperAgent, recorded on ACH-349). |
| CPU at or below the baseline | 4.1% against 4.0% of a core (by hour 3.6, 3.8, 4.5, 4.6 against 3.6, 3.8, 4.3, 4.3). Pair 2: 3.8% against 3.8%. | Above by 0.1 point (about 2.5%), all of it in hours 3 and 4 (4.5 and 4.6% against 4.3 and 4.3%, at load 39 to 45). Pair 2 was equal. A 6-minute core=rust soak split its CPU as podcode-core 5.0%, ts-server 0.2% and podcode-engines 0.1%, so the extra is podcode-core's own; its cause was not isolated. The SuperAgent judged it within noise, since pair 2 was equal (recorded on ACH-349). |
| No stall over 200 ms | 21 probes over 200 ms against 12. 15 against 6 had no stall in the other run within 5 s. All came at loads of 16 to 94. | Not met by either. core=rust has more of its own. Cause: the state.json flush holds the Store lock across a blocking write ([below](#why-corerust-stalls-more)). **Tracked as ACH-477**, which fixes the flush's hold on the Store lock; it is urgent and blocks the flip (ACH-350). |
| Event sizes | Counts and sizes match: agent p50 1593 against 1622 B, entry 580 against 580 B, superPatch 1778 against 1778 B, snapshot 1.70 MB both. | Parity. |

Operations that read and write the Store took longer under core=rust:
- claim p50 24.7 against 9.6 ms;
- submit 45.0 against 27.3 ms;
- GET /api/state 22.5 against 8.1 ms;
- reconnect 28.4 against 14.0 ms.

Turns and mail prompts were faster: 8.7 against 19.3 ms and 8.4 against 19.6 ms. The slower ones were not waiting on the Store lock: the ratios held after ACH-477 freed it. A profile found the time in writing and re-reading JSON instead ([ACH-499 below](#store-operations-profiled-ach-499)).

The full comparison, from `scripts/rust-soak/compare.ts /tmp/tess-ach349/rust437-4h /tmp/tess-ach349/ts437-4h`:

| Measure | core=rust | core=ts | core=rust / core=ts |
| --- | --- | --- | --- |
| Minutes; load (1 min) median, max | 240; 29.43, 110.47 | 240; 29.51, 110.47 |  |
| Server RSS steady | 285 MB | 264.3 MB | 108% |
| Server RSS peak | 375.2 MB | 345.9 MB | 108% |
| Server RSS start / end | 228 / 270.7 MB | 221.5 / 247.2 MB |  |
| podcode-core: steady / peak | 86.6 / 112.7 MB | 9.5 / 12.4 MB |  |
| podcode-engines: steady / peak | 69.7 / 91.9 MB | - |  |
| ts-server: steady / peak | 129.4 / 209.6 MB | 254.8 / 334 MB |  |
| Server CPU, mean (one core = 100%) | 4.1% | 4% | 102% |
| Server CPU by hour | 3.6, 3.8, 4.5, 4.6 | 3.6, 3.8, 4.3, 4.3 |  |
| Stand-in engines: RSS peak / CPU | 377.8 MB / 0% | 349.2 MB / 0% |  |
| /api/health p50 / p95 / p99 / max | 2.2 / 14.3 / 60.5 / 638.9 ms | 3.1 / 15.5 / 53.2 / 755.7 ms |  |
| Probes; failed | 14168; 0 | 14191; 0 |  |
| Stalls over 200 ms: all / after the first 10 min | 21 / 21 | 12 / 12 |  |
| Stalls over 200 ms the other run did not have (within 5 s): all / after the first 10 min | 15 / 15 | 6 / 6 |  |
| Socket events: count / total | 144306 / 202.8 MB | 143814 / 202.3 MB |  |

| Event | core=rust: count, p50, max, total | core=ts: count, p50, max, total |
| --- | --- | --- |
| agent | 60601, 1593 B, 2142 B, 96048 KB | 58799, 1622 B, 2316 B, 94896 KB |
| entry | 64317, 580 B, 4043 B, 74320 KB | 65327, 580 B, 3969 B, 74852 KB |
| superPatch | 7816, 1778 B, 7796 B, 24490 KB | 7852, 1778 B, 7793 B, 24608 KB |
| message | 7395, 1340 B, 2152 B, 9747 KB | 7557, 1314 B, 2085 B, 9702 KB |
| snapshot | 1, 1697804 B, 1697804 B, 1658 KB | 1, 1697626 B, 1697626 B, 1658 KB |
| conversation | 2465, 216 B, 216 B, 520 KB | 2519, 214 B, 214 B, 526 KB |
| post | 830, 602 B, 918 B, 495 KB | 854, 603 B, 927 B, 504 KB |
| channel | 830, 482 B, 484 B, 391 KB | 854, 480 B, 482 B, 401 KB |
| dream | 48, 383 B, 480 B, 20 KB | 49, 383 B, 480 B, 20 KB |
| terminals | 1, 35 B, 35 B, 0 KB | 1, 35 B, 35 B, 0 KB |
| build | 1, 26 B, 26 B, 0 KB | 1, 26 B, 26 B, 0 KB |
| models | 1, 1006 B, 1006 B, 1 KB | - |

| Operation | core=rust: count, statuses, p50 / p95 | core=ts: count, statuses, p50 / p95 |
| --- | --- | --- |
| claim | 1955, 200: 1955, 24.7 / 123.8 ms | 1964, 200: 1964, 9.6 / 48 ms |
| close | 1951, 200: 1951, 0 / 0 ms | 1960, 200: 1960, 0 / 0 ms |
| issue | 1955, 202: 1955, 53.1 / 248.6 ms | 1964, 202: 1964, 46.7 / 168.3 ms |
| mail | 2465, 200: 2465, 13 / 63.4 ms | 2519, 200: 2519, 5.3 / 30.9 ms |
| mail-prompt | 2465, 202: 2465, 8.4 / 33 ms | 2519, 202: 2519, 19.6 / 81.4 ms |
| post | 830, 201: 830, 3.4 / 17.4 ms | 854, 201: 854, 4.7 / 21.7 ms |
| reconnect | 1110, 200: 1110, 28.4 / 94.1 ms | 1100, 200: 1100, 14 / 48.7 ms |
| state | 848, 200: 848, 22.5 / 71 ms | 856, 200: 856, 8.1 / 19.9 ms |
| submit | 1955, 200: 1955, 45 / 225.8 ms | 1964, 200: 1964, 27.3 / 90.5 ms |
| tick | 1396, 200: 1396, 9.3 / 28.7 ms | 1376, 200: 1376, 7.1 / 28.2 ms |
| transcript | 1459, 200: 1459, 4.1 / 22 ms | 1405, 200: 1405, 5.2 / 17 ms |
| turn | 3922, 202: 3922, 8.7 / 31.8 ms | 3992, 202: 3992, 19.3 / 86 ms |

**core=rust by hour.**

| Hour | Server RSS median / max | podcode-core median | podcode-engines median | ts-server median | CPU | Load median |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 352.2 / 375 MB | 108.3 MB | 76.3 MB | 167.2 MB | 3.6% | 14.67 |
| 2 | 352.9 / 375.2 MB | 110.6 MB | 76.1 MB | 169.6 MB | 3.8% | 22.04 |
| 3 | 289.3 / 311.1 MB | 87.8 MB | 70 MB | 130.8 MB | 4.5% | 39.24 |
| 4 | 285 / 304.9 MB | 86.6 MB | 69.7 MB | 129.4 MB | 4.6% | 44.65 |

**core=ts by hour.**

| Hour | Server RSS median / max | podcode-core median | ts-server median | CPU | Load median |
| --- | --- | --- | --- | --- | --- |
| 1 | 311.8 / 345.3 MB | 12 MB | 299.7 MB | 3.6% | 14.93 |
| 2 | 310 / 345.9 MB | 12 MB | 297.9 MB | 3.8% | 22.07 |
| 3 | 267.6 / 305.4 MB | 9.5 MB | 258.1 MB | 4.3% | 39.23 |
| 4 | 264.3 / 302.5 MB | 9.5 MB | 254.8 MB | 4.3% | 44.47 |

**core=rust: probes over 200 ms** (21)

| Time (UTC) | Minute | Probe | Load | core=ts too |
| --- | --- | --- | --- | --- |
| 00:04:14 | 60 | 228.8 ms | 16.41 | no |
| 00:04:38 | 60 | 287.4 ms | 26.86 | no |
| 01:18:08 | 134 | 287.6 ms | 64.12 | yes |
| 01:18:16 | 134 | 225.1 ms | 70.84 | no |
| 01:18:25 | 134 | 217.4 ms | 85.71 | yes |
| 01:18:39 | 135 | 454.6 ms | 93.85 | yes |
| 01:47:11 | 163 | 210.2 ms | 33.78 | no |
| 01:48:36 | 164 | 339.1 ms | 51.93 | no |
| 02:04:55 | 181 | 296.2 ms | 46.56 | yes |
| 02:11:39 | 188 | 297.7 ms | 64.91 | no |
| 02:11:55 | 188 | 236.9 ms | 69.22 | no |
| 02:11:58 | 188 | 243.5 ms | 69.36 | no |
| 02:17:27 | 193 | 200.5 ms | 38.94 | yes |
| 02:17:35 | 193 | 331.7 ms | 43.08 | no |
| 02:17:38 | 194 | 245.7 ms | 43.08 | no |
| 02:18:43 | 195 | 238 ms | 56.09 | no |
| 02:48:38 | 225 | 211.9 ms | 78.64 | yes |
| 02:49:19 | 225 | 220.4 ms | 67.8 | no |
| 02:54:57 | 231 | 322.1 ms | 43.15 | no |
| 02:55:11 | 231 | 638.9 ms | 61.77 | no |
| 03:02:19 | 238 | 325.8 ms | 62.63 | no |

**core=ts: probes over 200 ms** (12)

| Time (UTC) | Minute | Probe | Load | core=rust too |
| --- | --- | --- | --- | --- |
| 01:18:06 | 134 | 460.3 ms | 52.38 | yes |
| 01:18:30 | 134 | 379.4 ms | 85.71 | yes |
| 01:18:33 | 134 | 325 ms | 87.66 | no |
| 01:18:36 | 134 | 332.9 ms | 87.66 | yes |
| 01:19:17 | 135 | 447.5 ms | 93.84 | no |
| 01:56:19 | 172 | 315.6 ms | 60.42 | no |
| 02:04:55 | 181 | 504 ms | 46.56 | yes |
| 02:10:00 | 186 | 755.7 ms | 53.46 | no |
| 02:17:26 | 193 | 283.8 ms | 38.94 | yes |
| 02:20:54 | 197 | 245.2 ms | 38.98 | no |
| 02:48:39 | 225 | 284.6 ms | 81.22 | yes |
| 03:03:10 | 239 | 481 ms | 70.17 | no |

### Why core=rust stalls more

`Runtime::flush` (rust/podcode-core/src/core/runtime.rs) runs on every 150 ms tick while the Store is dirty, and holds the tokio Store mutex throughout `Store::flush`:
- it serialises about 5.7 MB;
- then it does a blocking `fs::write` and rename (state/store.rs).

GET /api/health takes the same mutex to count busy agents, as does every route that reads the Store. TypeScript writes state.json off its event loop instead (store.ts `writeLater`, `fsp.writeFile`, ACH-237), so it keeps answering while the file is written. So under CPU or disk load, the Rust flush's time under the lock reaches every request.

Measured on a server of its own on this home, at load 40 to 50. GET /api/health ran 20 times a second for 60 s: first with no writes, then with a channel post every 150 ms (one flush per tick).

| | No writes: p50 / p95 / p99 / max | A post every 150 ms: p50 / p95 / p99 / max | Over 20 ms (with posts) |
| --- | --- | --- | --- |
| core=rust | 2.3 / 5.0 / 8.7 / 31.3 ms | 2.5 / 43.1 / 126.3 / 253.3 ms | 150 of 966 |
| core=ts | 4.1 / 12.2 / 23.3 / 56.7 ms | 4.2 / 16.0 / 29.0 / 97.1 ms | 27 of 1034 |

**The fix is ACH-477** (urgent; it blocks the flip, ACH-350). The approach given to it:
- build the body under the lock;
- write and rename after letting the lock go, off the async workers (spawn_blocking), as TypeScript's async save does;
- keep one writer at a time and the generation check, so an older write never lands over a newer one.

ACH-477 merged (1de27763), and the evidence below shows the regression gone ([after ACH-477](#after-ach-477-the-evidence-for-the-flip-ach-492)). The evidence for ACH-350 was:
- this lock-hold test and the flush-memory test, run again;
- a 1-hour soak pair (`run.ts --minutes 60` under each core, then compare.ts).

### Why core=rust used more memory, and what is left

Three things added up. Only the first was a defect, and ACH-437 fixed it.

1. **Each state.json write kept a large freed buffer resident (ACH-437, fixed).**
   - Before ACH-437, `Store::flush` (rust/podcode-core/src/state/store.rs, `snapshot` and `flush`) ran up to every 150 ms while the Store was dirty.
   - It deep-copied the agents, projects, channels and 2,000 messages into a `json!` value, serialised that into a new ~5.7 MB String, wrote it and dropped it.
   - macOS's allocator keeps those freed large blocks resident. vmmap reports them as `MALLOC_LARGE (empty)`.
   - Measured on a server of its own on this home: 60 channel posts, 400 ms apart, each forcing one flush, with `vmmap --summary` after every 20.

   | After | core=rust podcode-core: footprint / MALLOC_LARGE (empty) / live heap | core=ts ts-server: footprint |
   | --- | --- | --- |
   | settled | 44.0 / 10.9 / 11.8 MB | 166.2 MB |
   | 20 posts | 147.8 / 114.5 / 11.9 MB | 186.9 MB |
   | 40 posts | 242.7 / 207.2 / 11.9 MB | 145.9 MB |
   | 60 posts | 352.1 / 316.3 / 12.0 MB | 129.2 MB |

   - Inside a soak at about 10 minutes, podcode-core's footprint was 391 MB. Of that, 337 MB was `MALLOC_LARGE (empty)` and 24.5 MB was live allocations.
   - Reads cost almost nothing. Five each of GET /api/state, a socket snapshot, and the 65 MB transcript's entries moved podcode-core by 2 MB at most, from 76 MB settled. The transcript reads took 5 to 10 ms once warm (the R4 cache).
   - So this was not a leak, but RSS counts it. The allocator does hand the blocks back in the end: in pair 2, podcode-core's median went from 202-271 MB in hours 1-2 to 96-100 MB in hours 3-4. Linux's glibc allocator handles large blocks differently, and that was not measured here.
   - ACH-437 made the flush reuse one kept buffer. In pair 3, podcode-core stays flat at 86.6 MB steady and 112.7 MB at peak, against 100.2 and 435.4 MB in pair 2.
2. **The TypeScript server is still there (by design until R14).** Under core=rust it keeps the auth and remote lanes (R12 and R13), with none of the core state: 129 MB steady and 210 MB at peak in pair 3. It goes when the TypeScript server is retired (R14, ACH-279).
3. **One engine host per agent runner (by design).** podcode-engines runs one process per agent that has had a turn, about 4 MB each: 70 MB steady and 92 MB at peak for this home's 18 agents in pair 3. Under core=ts the same adapters live inside the TypeScript server.

So, after ACH-437:
- the Rust core's own memory, podcode-core at 86.6 MB steady, is a third of what the TypeScript server holds under core=ts (254.8 MB);
- with the engine hosts, the core's part is 156 MB against 264 MB;
- the 8% over the baseline is the TypeScript server still running beside it, until R14.

### Pair 2, before ACH-437

Branch 09d3be28, 21:38 to 01:38 UTC. Load (1 min) had a median of 25 and a maximum of 110. About 22,400 operations each, every one answered with its expected status, and every mail and claim prompt led to its tool call.

| Measure | core=rust | core=ts | core=rust / core=ts |
| --- | --- | --- | --- |
| Server RSS steady | 314.6 MB | 269.4 MB | 117% |
| Server RSS peak | 680.3 MB | 408.6 MB | 166% |
| podcode-core: steady / peak | 100.2 / 435.4 MB | 9.6 / 12.6 MB | |
| podcode-engines: steady / peak | 72.8 / 88.3 MB | - | |
| ts-server: steady / peak | 145.4 / 213.4 MB | 259.8 / 396.5 MB | |
| Server CPU, mean | 3.8% (by hour 4.2, 3.8, 3.3, 3.8) | 3.8% (4.2, 3.9, 3.3, 3.7) | 100% |
| /api/health p50 / p95 / p99 / max | 2.1 / 10.7 / 36.9 / 1777.9 ms | 2.9 / 15.8 / 52.9 / 1923.7 ms | |
| Stalls over 200 ms: all / with no stall in the other run within 5 s | 23 / 10 | 20 / 5 | |
| Socket events: count / total | 146,300 / 205.4 MB | 141,779 / 199.7 MB | |

| Hour | core=rust: server RSS median (podcode-core) | core=ts: server RSS median | Load median |
| --- | --- | --- | --- |
| 1 | 493.8 MB (271.3) | 286.9 MB | 28.6 |
| 2 | 421.4 MB (202.4) | 276.6 MB | 26.0 |
| 3 | 317.9 MB (96.0) | 275.3 MB | 12.6 |
| 4 | 314.6 MB (100.2) | 269.4 MB | 31.3 |

### Run 1, stopped: OrcaCode turns hung under core=rust (fixed by ACH-416)

The first pair started at 20:03 UTC on c3a31f9f, which predates ACH-416, and was stopped at 86.7 minutes.
- **What hung.** Under core=rust all four OrcaCode agents (Agents 2, 6, 10 and 14) went to `working` in the first 3 minutes and never finished.
  - No OrcaCode turn reached the engine: the stand-ins logged only OrcaCode's start-up probes.
  - Every later prompt queued behind them: 932 prompts in queued-prompts.json by 1 h 25 m, against none under core=ts.
- **What that did to the numbers.** core=rust did about a third less work: 34.4k socket events against 50.7k, and the mail and claim tool calls came from 64 to 67% of their prompts against 100%. So its lower CPU (3.4% against 4.3%) was not a like-for-like result.
- **The fix.** A 4-minute core=rust check on 09d3be28 answered every prompt: mail 49 of 49, claim 30 of 30. The pair was then restarted there.
- **What still held.** The memory picture: steady server RSS 380.8 MB against 272.5 MB, podcode-core 190.9 MB steady and 427.4 MB at peak.


### Limits

- **One machine, many agents.** It was a Mac running many other agents, at load (1 min) medians of 25 to 29 with peaks of 110. Stalls depend on load. compare.ts marks a stall that the other run of the pair also had within 5 s as the machine's.
- **Stand-in engines, contract mode.** The SuperAgent's minute ran when the driver ticked, as in the baseline. The home's quiet hours (22:00 to 07:00 in the fixture) applied to both cores alike.
- **macOS only.** Linux's allocator, which matters for the flush memory, and its scheduler were not measured.
- **Side measurements shared the machine.** The flush and read cost tests in [Why core=rust used more memory](#why-corerust-used-more-memory-and-what-is-left) ran their own servers from 20:04 to 20:11 UTC, during run 1. The lock and CPU-split tests ran after pair 3.

## After ACH-477: the evidence for the flip (ACH-492)

Main 98ee3aaa309d5b7d667fcf97ba5a62b0c2afa395 includes 1de27763 (ACH-477): `Store::begin_flush` builds the bytes under the lock, and the write and rename run on `spawn_blocking` after it. The test setup:
- one build with `cargo build --release --locked --workspace --bins`, run from a frozen copy;
- a scratch home (sha256 e58c7e57…, 150 MB, seed 367);
- every process with its own TMPDIR (/tmp/tess-ach492/tmp), so every temp folder is one the run made;
- the lock in place: core=rust's `rust-core.lock` owns `"core"`;
- no window.

| Acceptance (ACH-492) | Result | Verdict |
| --- | --- | --- |
| core=rust health p99 within core=ts's under flushes | A post every 150 ms: 8.2 against 15.5 ms | Met |
| No core=rust-only stall over 200 ms | Lock-hold: 0 of its own, even under disk load. 1-hour pair: 0 against 0 | Met |
| The footprint flat | podcode-core 33.7 MB after 0, 20, 40 and 60 flushes | Met |
| The soak all 2xx | 5,656 against 5,641 operations, 0 non-2xx; mail 659/659 against 606/606 | Met |

**Lock-hold.** GET /api/health ran 20 times a second on a core=rust server and a core=ts server at once, through three 60 s phases. In the third, dd wrote and synced 512 MB 142 times. Load (1 min) was 17 to 23.

| Phase | core=rust: p50 / p95 / p99 / max | core=ts: p50 / p95 / p99 / max | Over 200 ms: core=rust (its own) / core=ts (its own) |
| --- | --- | --- | --- |
| No writes | 1.9 / 3.5 / 5.9 / 42.5 ms | 2.6 / 5.3 / 10.2 / 51.3 ms | 0 / 0 |
| A post every 150 ms | 2.0 / 5.4 / 8.2 / 14.5 ms | 2.8 / 8.4 / 15.5 / 36.2 ms | 0 / 0 |
| Posts and a disk-write load | 1.9 / 8.8 / 144.4 / 333.4 ms | 2.4 / 19.5 / 143.2 / 334.0 ms | 4 (0) / 4 (0) |

Before ACH-477, the post phase gave core=rust 126.3 ms at p99 against core=ts's 29.0 ([above](#why-corerust-stalls-more)). Under the disk load both cores slow alike, and every stall over 200 ms came within 5 s of one in the other core: the disk's, not either core's.

**Flush memory.** 60 channel posts, 400 ms apart, each forcing one flush, with `vmmap --summary` after every 20:
- core=rust podcode-core: footprint 33.7 MB throughout; live heap 17.6 to 17.7 MB; no `MALLOC_LARGE (empty)` region.
- core=ts ts-server: 164.5, 184.6, 145.9 and 124.2 MB.

**1-hour pair.** From 06:00 to 07:01 UTC, at a load median of 13 and a maximum of 37. The memory matches the accepted call: podcode-core is flat at 100 MB, and the 9% over core=ts is the TypeScript server, still resident until R13 and R14 (153 MB), plus the engine hosts (78 MB).

| Measure | core=rust | core=ts | core=rust / core=ts |
| --- | --- | --- | --- |
| Minutes; load (1 min) median, max | 60; 12.77, 37.19 | 60; 12.69, 37.19 |  |
| Server RSS steady | 331.4 MB | 303.3 MB | 109% |
| Server RSS peak | 348.3 MB | 336.3 MB | 104% |
| Server RSS start / end | 183.1 / 335.4 MB | 219.5 / 322.2 MB |  |
| podcode-core: steady / peak | 100.2 / 101.2 MB | 12.8 / 12.8 MB |  |
| podcode-engines: steady / peak | 78.3 / 93.8 MB | - |  |
| ts-server: steady / peak | 152.7 / 196.4 MB | 290.6 / 324.3 MB |  |
| Server CPU, mean (one core = 100%) | 2.6% | 3.6% | 72% |
| Server CPU by hour | 2.6 | 3.6 |  |
| Stand-in engines: RSS peak / CPU | 351.8 MB / 0% | 349.5 MB / 0% |  |
| /api/health p50 / p95 / p99 / max | 2 / 3.9 / 11.3 / 54.4 ms | 2.6 / 5.8 / 13 / 71 ms |  |
| Probes; failed | 3563; 0 | 3567; 0 |  |
| Stalls over 200 ms: all / after the first 10 min | 0 / 0 | 0 / 0 |  |
| Stalls over 200 ms the other run did not have (within 5 s): all / after the first 10 min | 0 / 0 | 0 / 0 |  |
| Socket events: count / total | 37245 / 52.2 MB | 35340 / 49.6 MB |  |

| Event | core=rust: count, p50, max, total | core=ts: count, p50, max, total |
| --- | --- | --- |
| agent | 15618, 1505 B, 2056 B, 23414 KB | 14448, 1538 B, 2196 B, 22119 KB |
| entry | 16614, 581 B, 4029 B, 19296 KB | 16045, 579 B, 3961 B, 18217 KB |
| superPatch | 1956, 1775 B, 7806 B, 6106 KB | 1972, 1775 B, 7787 B, 6162 KB |
| message | 1977, 1326 B, 2145 B, 2575 KB | 1818, 1289 B, 2081 B, 2309 KB |
| snapshot | 1, 1696843 B, 1696843 B, 1657 KB | 1, 1696843 B, 1696843 B, 1657 KB |
| post | 203, 595 B, 924 B, 121 KB | 218, 578 B, 911 B, 127 KB |
| conversation | 659, 216 B, 216 B, 139 KB | 606, 214 B, 214 B, 127 KB |
| channel | 203, 482 B, 484 B, 96 KB | 218, 480 B, 482 B, 102 KB |
| dream | 12, 383 B, 480 B, 5 KB | 12, 382 B, 480 B, 5 KB |
| terminals | 1, 35 B, 35 B, 0 KB | 1, 35 B, 35 B, 0 KB |
| build | 1, 26 B, 26 B, 0 KB | 1, 26 B, 26 B, 0 KB |

| Operation | core=rust: count, statuses, p50 / p95 | core=ts: count, statuses, p50 / p95 |
| --- | --- | --- |
| claim | 490, 200: 490, 18.5 / 33.6 ms | 494, 200: 494, 6.7 / 21.4 ms |
| close | 486, 200: 486, 0 / 0 ms | 490, 200: 490, 0 / 0 ms |
| issue | 490, 202: 490, 36.2 / 71 ms | 494, 202: 494, 25.9 / 85.1 ms |
| mail | 659, 200: 659, 9 / 22.9 ms | 606, 200: 606, 3.4 / 12.2 ms |
| mail-prompt | 659, 202: 659, 6.1 / 15.3 ms | 606, 202: 606, 9.4 / 40.1 ms |
| post | 203, 201: 203, 2.5 / 6.6 ms | 218, 201: 218, 3.6 / 10 ms |
| reconnect | 296, 200: 296, 22.1 / 38.7 ms | 309, 200: 309, 12.2 / 23.2 ms |
| state | 220, 200: 220, 18.9 / 27.6 ms | 229, 200: 229, 7.6 / 13.8 ms |
| submit | 490, 200: 490, 27.8 / 55 ms | 494, 200: 494, 17 / 38.9 ms |
| tick | 349, 200: 349, 8.1 / 19 ms | 343, 200: 343, 5.6 / 13.9 ms |
| transcript | 349, 200: 349, 3.3 / 7 ms | 351, 200: 351, 4.3 / 8.7 ms |
| turn | 965, 202: 965, 6.1 / 16 ms | 1007, 202: 1007, 9.7 / 43.8 ms |

**core=rust by hour.**

| Hour | Server RSS median / max | podcode-core median | podcode-engines median | ts-server median | CPU | Load median |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 329.1 / 348.3 MB | 96.4 MB | 79 MB | 152.7 MB | 2.6% | 12.77 |

**core=ts by hour.**

| Hour | Server RSS median / max | podcode-core median | ts-server median | CPU | Load median |
| --- | --- | --- | --- | --- | --- |
| 1 | 306.1 / 336.3 MB | 12.3 MB | 293.8 MB | 3.6% | 12.69 |

**core=rust: probes over 200 ms** (0): none.


**core=ts: probes over 200 ms** (0): none.

## Store operations, profiled (ACH-499)

After ACH-477, the 1-hour pair still had core=rust's Store operations slower at p50: claim 2.8x, mail 2.6x, state 2.5x, reconnect 1.8x, submit 1.6x (above). The Store lock was not the cause, since ACH-477 had freed it and the ratios held. macOS `sample` on a symbolized podcode-core (the release profile with `strip` off), while one operation looped on the soak's home (`scripts/rust-soak/opbench.ts`), found where the time went.

**The causes.**
- **`js::write_string`** was podcode-core's busiest function in both the state and the claim profile. It wrote one character at a time, as state.json's writer did before ACH-477, and the superstore's copy did the same. Every answer the core builds and every super.json and issues.json write goes through it.
- **GET /api/state went through the front door twice.** The machines family takes it, to merge the paired machines. Under core=rust it asked the core again over loopback HTTP, read the 1.7 MB answer back, parsed it, merged, and wrote it again. With no machine paired the merge adds only an empty `machines` list.
- **The core hub copied every event for the family.** For each event it sent, it wrote the event out and read it back for the machines family, which patches only `snapshot` and `terminals`. A window's connect also wrote out and read back every greeting frame to find the snapshot, then the snapshot again to patch it.
- **What is left is the superstore's write, a faithful port.** Every issue change writes super.json (which carries the issue list twice, as `issues` and `goals`, for older builds) and issues.json with a sha256 of the legacy list. It then reads both texts back for its cache. TypeScript does the same work (superAgent.ts `write`). The difference is serde_json's `Value` trees, an allocation for every node, against V8's native JSON. Both servers run on one thread, so mail and submit wait behind those writes under load, and mail is at parity on its own (2.0 against 2.6 ms).

**The fix (perf/ACH-499-store-op-latency).**
- `js::write_string` copies runs that need no escape whole, as state.json's writer does; the superstore's copy is now the same function. A test checks it writes byte for byte what the old writer wrote.
- Under core=rust the machines family merges into the core's snapshot in process and writes it once. A test shows `js::stringify` writes the same with or without the serde_json round trip it replaces.
- The hub asks a family only about the event types it patches (`EventHooks::patches_event`), and copies events as values.
- The core's JSON answers use `serde_json::to_string`, which writes the same bytes as `Display` without going through `fmt`.

**Before and after.** Two pairs ran at once for 8 minutes on the soak's home (scale 1, seed 367). Before used the branch point aa9f7c4f's binary (sha256 fd6d696a…), and after used the branch's (3a8b1131…); `run.json` now records both. Load (1 min) median was 27.6. Every operation answered with its expected status.

| Operation | Before: core=rust / core=ts p50 | Ratio | After: core=rust / core=ts p50 | Ratio |
| --- | --- | --- | --- | --- |
| state | 21.3 / 9.9 ms | 2.15x | 12.2 / 9.4 ms | 1.30x |
| reconnect | 24.5 / 16.6 ms | 1.48x | 20.8 / 16.5 ms | 1.26x |
| mail | 10.0 / 4.4 ms | 2.27x | 9.5 / 5.1 ms | 1.86x |
| claim | 19.4 / 9.4 ms | 2.06x | 17.5 / 9.0 ms | 1.94x |
| submit | 34.4 / 22.2 ms | 1.55x | 32.8 / 23.2 ms | 1.41x |
| turn | 7.0 / 14.2 ms | 0.49x | 7.2 / 13.6 ms | 0.53x |
| transcript | 3.8 / 4.8 ms | 0.79x | 3.5 / 4.8 ms | 0.73x |

The same operations one at a time (`opbench.ts`, 40 each, p50), core=rust: state 18.0 to 10.0 ms against core=ts's 7.8 ms, reconnect 19.7 to 14.7 against 11.2, claim 16.0 to 13.7 against 6.6.

**What would close the rest.** The superstore's per-change cost, which claim, submit, and mail under load still carry. It could keep its cache from the issues it just wrote rather than re-reading them, or hold typed issues rather than `Value` trees. Either changes how the store reads back what it wrote, which must stay what TypeScript reads (ACH-D206). That is a change of its own, with its own oracle.

