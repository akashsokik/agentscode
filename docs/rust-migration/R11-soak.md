# R11 long run: the soak harness and the core=ts baseline (ACH-367)

The flip to `"core": "rust"` (ACH-350) needs a long run on a copy of a real-shaped home, with memory and CPU measured against the TypeScript baseline (PLAN.md R11; ACH-276). This document covers the harness, how to run it, and the baseline. ACH-349 runs the same harness with core=rust and adds its numbers beside these.

## How to run it

```sh
(cd rust && cargo build --release -p podcode-core)
node --import ./tests/isolate.ts scripts/rust-soak/run.ts --minutes 10                 # the dry run, about 11 minutes
node --import ./tests/isolate.ts scripts/rust-soak/run.ts --minutes 240 --detach       # the long run; returns at once
```

Options:
- `--core ts|rust`, `--target rust|ts`: the default is target rust, core ts (podcode-core as the front door, the TypeScript server behind it, as a build ships). ACH-349 adds `--core rust`.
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

Running since 2026-12-10 12:42 UTC (pid file /tmp/ach367-baseline/soak.pid; it stops itself by 16:58 UTC). The numbers go here when it ends.
