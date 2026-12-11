# R11 long run: the soak harness and the core=ts baseline (ACH-367)

The flip to `"core": "rust"` (ACH-350) needs a long run on a copy of a real-shaped home, with memory and CPU measured against the TypeScript baseline (PLAN.md R11; ACH-276). This document covers the harness, how to run it, the core=ts baseline (ACH-367), and core=rust against core=ts on the same home (ACH-349, [below](#core-rust-against-core-ts-4-hours-ach-349)).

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

PAIR3-PENDING

### Why core=rust used more memory, and what is left

Three things added up. Only the first was a defect, and ACH-437 fixed it.

1. **Each state.json write kept a large freed buffer resident (ACH-437, fixed).**
   - `Store::flush` (rust/podcode-core/src/state/store.rs, `snapshot` and `flush`) runs up to every 150 ms while the Store is dirty.
   - It deep-copies the agents, projects, channels and 2,000 messages into a `json!` value, then serialises that into a new ~5.7 MB String, writes it and drops it.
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
   - ACH-437 made the flush reuse one kept buffer. Pair 3 shows the result.
2. **The TypeScript server is still there (by design until R14).** Under core=rust it keeps the auth and remote lanes (R12 and R13), with none of the core state, at about 135 to 210 MB. It goes when the TypeScript server is retired (R14, ACH-279).
3. **One engine host per agent runner (by design).** podcode-engines runs one process per agent that has had a turn, about 4 MB each: 55 to 80 MB for this home's 18 agents. Under core=ts the same adapters live inside the TypeScript server.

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
