# Archival TS stall repro (ACH-232, ACH-518)

`run.ts` and `child.ts` intentionally fail with a source reference. They measured the retired Node
server event loop, so their numbers must not be presented as Rust measurements. Existing profiles,
results and historical documentation are retained. To reproduce, use a separate historical checkout
at `46f34e57` (for example `git show 46f34e57:scripts/stall-repro/run.ts`).

Current scratch Rust workload tools are `scripts/rust-soak/run.ts` and `opbench.ts`; they do not measure
Node event-loop delay. No new provider or benchmark run is implied by this archive.

## Historical procedure (requires that historical checkout)

The experiment behind ACH-232: does a burst of agent messages, with transcripts as big as 2026-12-04's, block the server's event loop?

It never touches the live app. `child.ts` starts an isolated PodCode in its own process:
- its own data dir and free port, the real server;
- 15 agents with stand-in runners that finish each turn after 300 ms, so no engine runs;
- synthetic transcripts and messages: made-up text only, never copies of real ones.

`run.ts` drives it from another process:
- polls `/api/health` every 250 ms, with a 2 s timeout;
- samples the child's CPU each second;
- fires bursts of 1, 10, 30 and 60 tool calls through `POST /api/comms`, the route the agents' MCP servers use, with each agent's token. The calls are send_message, delegate_task from the Lead, report_result on those delegations, and repeated identical reports. The senders are mid-turn while they send.
- reloads every transcript the way the window does after a reconnect, and does that once more together with a burst.

The child records the event-loop delay (`monitorEventLoopDelay`, in 100 ms windows) and an in-process CPU profile (`node:inspector`, no debug port).

## Run

```sh
node scripts/stall-repro/run.ts /tmp/stall-out big,small,tiny
```

| Profile | Transcripts | state.json |
| --- | --- | --- |
| `big` | 60, 24, 17, 17 MB, then 1-5 MB each | about 5 MB (2000 messages) |
| `small` | 100 KB each | about 5 MB |
| `tiny` | 100 KB each | small |

The run writes `results.md`, which has:
- a table of each phase's max loop delay, the number of 100 ms windows over 1 s, health timeouts, max health latency, server CPU, and call times;
- the top functions by self time during the worst stall;
- the heaviest PodCode call paths.

Raw data goes beside it: `<profile>.cpuprofile`, `<profile>.lag.json` and `<profile>.raw.json`.

Everything it starts, it closes. The child removes its folder on STOP, and the run sends STOP even when a phase fails. Run it when the machine is otherwise quiet: it adds load. Wrap it in a timeout; a full run takes about 3 minutes.
