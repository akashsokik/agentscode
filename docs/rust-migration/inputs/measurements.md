# ACH-252 part 2: where the PodCode server's time and memory go (measured 2026-12-05)

Lux, for Dee. Read-only against the live app (pid 96229, PodCode 0.4.3 build 35d75d8, installed 11:23 UTC, Electron 45.2.2 with Node 24.22.2). Benches ran on Node v26.8.1, Apple M3 Max with 16 cores, each inside a heavy.mjs suite slot. Live transcripts were read in place (sizes and timings only) and never copied. Nothing in the repo was changed. Raw output is in `/tmp/ach252/raw/`, scripts in `/tmp/ach252/tools/`, and the stall-repro run in `/tmp/ach252/stall-repro/`.

## Read this first: three gaps in the data the brief assumed

1. **(a) There are no hourly CPU profiles.**
   - The ACH-230 profiler only runs after a stall: one over 3 s, at most once an hour, keeping 3 files (`server/stallLog.ts:178`).
   - It has written exactly one file since it went live: `~/.podcode/logs/profiles/stall-2026-12-05T08-50-36-998Z.cpuprofile`.
   - That file has 191 samples in 26.5 s, one per ~140 ms. Plain Node in stall-repro takes one per 1.26 ms. The ~140 ms interval under Electron is a finding in itself (see (a)).
   - Only 17 of the 191 samples are busy, so the live "top 10" below is counts out of 17, not a ranking you can rely on. A real top 10 with file:line comes from the synthetic stall-repro run.
2. **(b) Stalls between 200 ms and 1 s were never recorded.**
   - The logger's threshold is 1 s (`server/stallLog.ts`, `thresholdMs ?? 1000`), so the log holds only the 6 stalls over 1 s.
   - In their place I polled the live server's /api/health for 3 minutes (below).
3. **(c) The live V8 heap could not be read without attaching an inspector, which is not read-only.** There is no day-long memory series either:
   - nothing logs memory;
   - the server restarted 4 times in about 19 h: 21:56, 23:57 and 23:58 on 12-04, and 11:26 on 12-05 (`stalls.log` "watchdog started" lines).
   - What I give instead: the physical footprint now and its peak from vmmap, RSS samples, and a heap estimate from loading the live data read-only in a separate Node process.

## (a) Top CPU consumers

### Live, on average: the server is nearly idle

| Window | Server CPU (one core = 100%) | Load avg | Source |
| --- | --- | --- | --- |
| Whole uptime, 5 h 19 m (11:26 to 16:45) | 226.7 s CPU / 19,135 s = **1.2%** | 2.3 to 9.9 | `raw/cpu-end.txt` (`ps -o time,etime`) |
| 60 s with 4 agents working (16:38:47 to 16:39:48) | 4.05 s / 61 s = **6.6%** | 9.26 | `raw/cpu-baseline.txt`, `raw/cpu-after-sample.txt` |
| 6 min 39 s of my session (16:38:47 to 16:45:26) | 29.3 s / 399 s = **7.3%** | 9.3 to 6.9 | `raw/cpu-baseline.txt`, `raw/cpu-end.txt` |

macOS `sample` of the live process, 60 s at 1 ms (`raw/sample-live-60s.txt`, summarised by `tools/sample-leaves.mjs`):
- The **main thread was idle 94.1% of the time** (50,990 samples).
- Of the busy 5.9% (3,025 samples):
  - 6% were in unattributed JIT code;
  - the syscalls I could name were few: `__posix_spawn` 68, `read` 51, `__open` 28;
  - the rest were inside V8 and Node in Electron Framework.
- I left the native function names out on purpose. Electron Framework is stripped, so `sample` shows only the nearest exported symbol, and those names are not reliable.

### Live, function level: the one stall profile (17 busy samples)

Recorded on the build before the 11:23 install (pid 15627), in the 20 s after the 08:50 stall. File:line is mapped from the compiled `out/*.js` frame to today's `.ts` source by function name. Script: `tools/profile-top.mjs`; output in this section.

| Self samples (of 17 busy) | Function | Source today |
| --- | --- | --- |
| 3 | (garbage collector) | - |
| 3 | SuperStore.readFile | `server/superAgent.ts:106` |
| 2 | crypto Hash.update (called from legacyStamp) | `server/superAgent.ts:77` |
| 2 | Store.snapshot (state.json body) | `server/store.ts:190` |
| 2 | spawn | native |
| 2 | Electron node_init | native |
| 1 each | inspector post (the profiler itself), convertToValidSignal, utf8Write | node internals |

By inclusive time, 7 of the 17 busy samples (41%) were in SuperStore.read (`server/superAgent.ts:99`), called from promptIdleToClaim (`server/manager.ts:4485`) through promptToClaim (`:4440`) and claimPromptHeld (`:4425`). This is too few samples to rank, but it points the same way as the measured issue-read costs in (d).

### Top 10 with file:line (synthetic): stall-repro `big`, today's main

Source: `/tmp/ach252/stall-repro/big.cpuprofile`, `results.md` and `raw/stall-repro-run.txt`. Load before 10.25, after 9.86.
- **Setup:** 15 agents with stand-in runners; transcripts of 60, 24, 17, 17 MB and more; state.json 5.2 MB.
- **Load applied:** bursts of 1 to 60 comms calls, plus a reconnect.
- **Samples:** 50,132 over 63 s. The server was busy 3.2% of them (1,603).

| # | Self, share of busy samples | Function | file:line |
| --- | --- | --- | --- |
| 1 | 33.5% | (program): native time V8 cannot attribute | - |
| 2 | 5.8% | (garbage collector) | - |
| 3 | 5.2% | Mailbox.pending: filters all 2,000 messages on every call | `server/comms/mailbox.ts:229` |
| 4 | 4.6% | Store.snapshot (state.json body) | `server/store.ts:190` |
| 5 | 4.3% | spawn | native |
| 6 | 4.0% | Mailbox.pending's filter callback | `server/comms/mailbox.ts:230` |
| 7 | 3.6% | Store.syncTranscript (cold transcript read) | `server/store.ts:246` |
| 8 | 3.3% | readFileUtf8 | native fs |
| 9 | 2.6% | writeFileUtf8 | native fs |
| 10 | 2.1% | mean (the harness's own lag stats) | native |

Caveats:
- `queueCounts` (`server/manager.ts:5193`, 7.5% inclusive), reached through /api/health (`server/app.ts:179`, 12.9% inclusive), is mostly the harness polling health every 250 ms. The live app barely calls that route.
- Mailbox.pending is also reached at turn end (onTurnEnd `server/manager.ts:5944`, 6.4% inclusive).
- The heaviest app call path is GET entries, then readEntries, then syncTranscript (6.3%): a cold read of the 60 MB transcript at reconnect.

## (b) Stalls

### Every stall over 1 s since ACH-230 went live (2026-12-04 21:56 to 2026-12-05 16:45)

Source: `~/.podcode/logs/stalls.log`, 6 lines.

| n | p50 | p95 | max |
| --- | --- | --- | --- |
| 6 | 1.65 s (between 1.5 and 1.8) | 10.3 s (with n = 6, p95 is the max) | 10.3 s |

The six stalls in seconds: 10.3, 2.1, 1.2, 1.2, 1.8, 1.5. **All six fell between 08:50:36 and 08:53:00 on 12-05**, starting 10 s after the Mac woke from hibernate with the battery at 1% (`pmset -g log`: "Wake from Hibernate ... Using BATT (Charge:1%)" at 08:50:26).
- The 10.3 s stall had only 5.4 s on the CPU, so the rest was the process not being scheduled.
- `server.log` shows `ps -axo ...` failing every 5 s for two agents ("could not inspect child processes") right after the wake.
- There have been none since: 7 h 50 m and the 11:26 restart.

Causes: the log named only two, so there is no top 5.

| Stall | In flight or ended during it | Top stack |
| --- | --- | --- |
| 10.3 s | nothing named | The profile that followed: SuperStore.read under promptIdleToClaim, GC, snapshot, spawn (see (a)) |
| 2.1 s | `GET /api/agents/<SuperAgent>/dreams` (2.0 s), `GET .../entries` (0.0 s) | not profiled (one profile an hour) |
| 1.2 s | tool `add_issue` by SuperAgent (0.1 s) | not profiled |
| 1.2, 1.8, 1.5 s | nothing named | not profiled |

No busy window (90% of 10 s) was logged.

### Sub-second, live: /api/health polled every 250 ms for 3 minutes

Source: `raw/health-lag.txt`, `tools/health-lag.mjs`. 16:45:46 to 16:48:46, 4 agents working, load 6.0 to 5.8.

| Polls | p50 | p95 | p99 | max | Over 200 ms | 2 s timeouts |
| --- | --- | --- | --- | --- | --- | --- |
| 719 | 6.6 ms | 15.5 ms | 185.8 ms | 330 ms | 7 (1%) | 0 |

### Sub-second, synthetic: stall-repro big on today's main

The worst loop delay was **133 ms**, during the cold reconnect. No 100 ms window was over 1 s, and there were 0 health timeouts. Bursts of 60 calls peaked at 24 ms (`stall-repro/results.md`).

## (c) Memory

| Measure | Value | Source |
| --- | --- | --- |
| Physical footprint now (16:44) | **134.5 MB** | `raw/vmmap-summary.txt` |
| Physical footprint, peak since 11:26 | **798.6 MB** | same |
| RSS from ps (includes shared Electron framework pages) | 262 to 396 MB within 8 minutes: 308, 325, 354, 322, 262, 396 | `raw/rss-samples.txt`, `raw/cpu-*.txt` |
| 2026-12-04 incident, for reference | RSS swinging 360 to 950 MB while the server ran check suites | ACH-N176 |

The 7 MB of malloc zones vmmap could read are small. V8's heap lives in PartitionAlloc and VM regions that vmmap cannot read ("Can't examine ... PartitionAlloc").

What dominates the heap, estimated by loading the live data read-only in a separate Node 26.8 process:
- Script: `tools/mem-bench.mts`; output `raw/mem-bench.txt`. Load 9.7.
- These are estimates under Node 26.8, not the live heap; the live server runs Node 24.22.

| Data held | Heap retained | Peak RSS while loading |
| --- | --- | --- |
| state.json (5.14 MB: 2,000 messages = 5.04 MB of it, 366 conversations, 18 agents) | +6.2 MB | 106 → 130 MB |
| super.json + issues.json (0.56 + 0.35 MB) | +1.2 MB | 132 MB |
| Transcript cache, the largest transcript cold (65 MB file) | +2.4 MB | **132 → 320 MB (+188 MB transient)** |
| Transcript cache, all 18 cold (204 MB of files) | +13.0 MB more | 334 MB |
| **Total retained** | **~31.8 MB heap** (old space 29.7 MB) | |

Reading: the steady heap is about 30 MB. The peaks come from garbage, not from what the server holds. A cold transcript read parses every line (`server/store.ts:246`, chunked) and keeps only the latest 500 entries, so a single 65 MB file costs +188 MB of RSS before GC catches up. `readAllEntries` (`server/store.ts:281`, the path for reads of more than RECENT_ENTRIES) still reads the whole file with `readFileSync`. The source of the 798.6 MB peak is not identified. Likely candidates are cold reads of several transcripts after the 11:26 restart, or a server-run merge suite (ACH-246 merged through merge_issue today). Neither was measured.

Growth over a day: there is no series to report (see the gaps at the top).

## (d) Microbenchmarks that bear on a port

| Bench | Result | Load avg | Source |
| --- | --- | --- | --- |
| **JSONL full parse, live transcripts** (old full read, 65 MB) | 154 ms = **2.4 ms/MB** (~420 MB/s); first read through the ACH-231 cache 170 ms | 5.52 | `raw/entries-bench-live.txt` (`scripts/entries-bench.mjs --live ~/.podcode`) |
| JSONL full parse, synthetic (60 MB) | 58 ms = ~1 ms/MB. Long repeated strings parse fast, so this is optimistic; use the live figure | 5.80 | `raw/entries-bench-synthetic.txt` |
| **JSONL tail** (cache warm, read after an append) | live 65 MB: **0.11 ms**; synthetic: 0.35 ms (old full parse: 146 ms and 56 ms) | 5.5 to 5.8 | same two files |
| Reconnect fan-out over 12 transcripts | live: old 498 ms, new **0.40 ms**; synthetic: old 138 ms, new 0.49 ms; cache ~15 MB | 5.5 to 5.8 | same |
| Live entry sizes | 95,786 lines; p50 1,166 B, p90 5,018 B, p99 11,838 B, max 29,572 B | - | `raw/line-sizes.txt` |
| **state.json (5.14 MB) parse** | p50 **6.1 ms** (1.2 ms/MB), p95 7.0; with readFileSync 7.2 ms | 4.58 | `raw/json-bench.txt` (`tools/json-bench.mjs`) |
| **state.json stringify** | p50 **4.2 ms** (0.8 ms/MB), p95 4.7 | 4.58 | same |
| super.json / issues.json parse | 0.8 ms / 0.5 ms; stringify 0.5 ms / 0.3 ms | 4.58 | same |
| One SuperStore.read() (both files read and parsed, plus the legacyStamp sha256) | p50 **1.6 ms**, p95 2.1 ms at today's live sizes | 4.58 | same |
| **WebSocket broadcast per event** (the real Hub, clients in another process) | see the next table | 9.6 to 9.2 | `raw/ws-bench.txt` (`tools/ws-bench.mjs`) |
| **Reconnect bytes and time** (12 synthetic transcripts, 155 MB in all) | old reload, cold: 19.09 MB, 360 ms CPU, 206 ms wall<br>old reload, warm: 19.09 MB, 65 ms CPU, 35 ms wall<br>**new resume (2 on screen): 0.66 MB, 17 ms CPU, 4 ms wall** | 5.40 | `raw/reconnect-bench.txt` (`scripts/reconnect-bench.mjs`) |
| Live outbound bytes | 149 MB over 5 h 18 m (7.8 KB/s on average). One 20 s window with agents working sent 4.55 MB (228 KB/s), so traffic is bursty | - | `raw/nettop-20s.txt` |

WebSocket broadcast cost (server CPU per event, including JSON.stringify and the ws send):

| Event | Size | 1 client | 3 clients | 10 clients |
| --- | --- | --- | --- | --- |
| entry, p50 size | 1.1 KB | 9.7 µs | 14.9 µs | 35.1 µs |
| entry, p90 size | 5.0 KB | 9.2 µs | 16.1 µs | 46.6 µs |
| agent | 1.9 KB | 9.7 µs | 11.7 µs | 36.3 µs |
| **super** (asks + log + issues; the whole backlog) | **673 KB** | **460 µs** | 733 µs | 1,698 µs |

The cost of each issue operation, measured on today's code against a temp data dir with 48 synthetic issues (issues.json 0.21 MB + super.json 0.40 MB = 0.61 MB). Source: `raw/super-reads.txt`, `tools/super-reads.mts`. Load 9.8.

| Operation | Reads of super.json + issues.json | MB parsed | CPU |
| --- | --- | --- | --- |
| list_ready_issues | 6 | 1.8 | 3.6 ms |
| **claim_issue** | **20** | **6.1** | **14.9 ms** |
| **submit_issue** | **18** | **5.5** | **14.4 ms** |
| addIssue | 12 | 3.7 | 6.7 ms |
| One idle-claim prompt pass | 2 | 0.6 | 1.0 ms |
| superView() (the super event's body) | 2 | 0.6 | 1.3 ms |

The live backlog is 0.91 MB, and the cost grows linearly with backlog size, so live operations cost about 1.5 times these figures. Every change also goes through publishSuper (`server/manager.ts:2393`). That function stringifies the whole SuperState once to compare it with the last one sent, and again inside broadcast.

How often this runs: 267 issue activity entries in the last 24 h across 33 issues (`raw/issue-activity.txt`). That makes at least 267 super events a day, ~180 MB of super payload per local client, and a few seconds of CPU a day in all. **In absolute terms this is small today. It is per-operation latency (15 to 25 ms of synchronous work for each claim or submit) that grows with the backlog.**

## (e) Ranking: what Rust would buy, and where Node is not the bottleneck

Honest view first: **at today's load, Node is not the bottleneck.**
- The server averages 1.2% of one core, and 6.6 to 7.3% while four agents work.
- Its main thread is idle 94% of the time.
- Live health p95 is 15.5 ms.
- On today's main, the synthetic stall-repro never passes 133 ms of loop delay.
- The only stalls over 1 s since the logger went live came right after a hibernate wake on 1% battery, when the process was not being scheduled. A faster language does not fix that.

**Gains a lot from Rust, or from a different runtime model:**
1. **Memory peaks and GC churn on large JSONL.**
   - A cold read of a 65 MB transcript retains 2.4 MB but raises RSS by 188 MB.
   - Peak footprint was 798.6 MB against 134.5 MB now. The 12-04 incident had swings of 360 to 950 MB.
   - A streaming parser that allocates nothing for lines it discards (serde with borrowed data, for example) removes that whole class of problem. Of everything measured, this is the clearest win that comes from the language itself.
2. **Process supervision and the event loop being blocked by synchronous work.**
   - Agent processes are spawned (`spawn` shows in every profile), and `ps -axo` is polled every 5 s per agent; it failed repeatedly after the wake.
   - In Rust, async process management on tokio with a real thread pool keeps that off the request path.
   - This is plausible but **untested**. I measured no Rust equivalent.
3. **Native time V8 cannot attribute.** "(program)" is 33.5% of busy samples in stall-repro, and GC another 5.8%. A port would remove some of this; how much is unknown.

**Gains little from Rust, because Node can fix it with the same change:**
- **The issue store's design.** claim and submit re-read and re-parse both files about 10 times each: 20 reads and 6 MB parsed per operation. Keeping the store in memory with write-through fixes this in Node. A port that kept the same design would keep the same cost. This is the biggest per-operation CPU cost I found.
- **Broadcasting the whole SuperState.** Sending all 673 KB on every issue change costs 0.46 to 1.7 ms per event and two stringifies. Diffs (one issue per event) fix it in either language.
- **Mailbox.pending.** It filters all 2,000 messages for every agent on every call (`server/comms/mailbox.ts:229`). An index per recipient fixes it.

**Already fixed, little left to gain:**
- **Reconnect (ACH-238):** 19.09 MB and 360 ms of CPU, down to 0.66 MB and 17 ms.
- **Warm transcript reads (ACH-231):** 146 ms down to 0.11 ms on the live 65 MB file. A reconnect's fan-out went from 498 ms to 0.40 ms.
- **state.json saves (ACH-237):** 4.2 ms stringify and 6.1 ms parse at 5.1 MB. These are now debounced, async and single-flight, so they do not need to move.
- **Turn start (ACH-236):** it no longer shows up in any profile.

**Mostly I/O-bound or idle; Rust does not change them:**
- HTTP and WebSocket fan-out of normal events: about 10 µs per event per client.
- File appends.
- Waiting on engine CLIs: the server spends its time waiting, not computing.

**Not measured, and not to be quoted:** Rust speedup factors (serde or simd-json against V8's JSON.parse, for example). Leave them to part 3's research, or measure them in a spike.

**Instrumentation worth fixing whatever the plan:**
- The stall logger's threshold is 1 s, so it misses everything between 200 ms and 1 s. Lower it, or keep a histogram.
- The profiler under Electron sampled every ~140 ms, not every 1 ms. Set `Profiler.setSamplingInterval`, as `scripts/stall-repro/child.ts:183` already does.
- Nothing logs memory. Log RSS, footprint and heap hourly, so the next plan has a series for the day.
