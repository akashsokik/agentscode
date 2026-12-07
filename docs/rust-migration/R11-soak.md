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

(filled in from the dry run)

### Baseline: core=ts, 4 hours

(filled in from the long run)
