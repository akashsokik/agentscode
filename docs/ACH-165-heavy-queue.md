# ACH-165: heavy work takes turns

Agents think in parallel, but a full test suite, a typecheck or a desktop build each load the whole Mac. With several running at once, load averages of 40 to 88 were seen, and tests timed out. Heavy jobs now take machine-wide slots:

| kind  | what                                        | at once | override              |
|-------|---------------------------------------------|---------|-----------------------|
| suite | `npm test`, `npm run typecheck`             | 2       | `PODCODE_HEAVY_SUITE` |
| build | `npm run dist:mac`                          | 1       | `PODCODE_HEAVY_BUILD` |

- `scripts/heavy.mjs <suite|build> -- <command>` waits for a slot, runs the command, and frees the slot however it ends. The package scripts go through it. The unqueued commands stay as `test:now`, `typecheck:now` and `dist:mac:now`.
- Slots are folders under `~/.podcode/heavy/<kind>` (`PODCODE_HOME/heavy`; `PODCODE_HEAVY_DIR` in tests), shared by every checkout and worktree on the Mac. Waiters queue first come, first served, through ticket files, and one that waits says so once on stderr.
- A crash frees its slot: a slot or ticket whose owner process is gone (kill -9, a closed terminal) is removed by the next one who looks.
- A command already inside a slot of the same kind (`PODCODE_HEAVY_HELD`) runs straight away, so nothing waits on itself.
- The SuperAgent's `run_check` runs `npm test` and `npm run typecheck`, so its checks take turns too.
- Agents should run the full suite with `npm test`, not by calling `node --test` on every file, so the run queues. Flags pass through (`npm test -- --test-name-pattern=X`): each wrapped script ends with `--`, or the inner npm would take them as its own config and drop them. A single test file can still run directly.
- A suite run over a file list (a reviewer leaving out tests/restartDesktop.test.ts, say) queues with `node scripts/heavy.mjs suite -- node --import ./tests/isolate.ts --test <files>`.
- run_check (ACH-166): its 5-minute npm timeout runs from when the job gets a slot. While heavy.mjs says it waits (`[heavy] waiting for a ...`), the clock is the queue's, 30 minutes; at `[heavy] got a ...` the check's own timeout starts afresh. A check still queued at 30 minutes says "Timed out while queued", not "Stopped after".
- Owners (ACH-166): a slot or ticket records its owner's pid and start time (`ps -o lstart=`, read in the C locale so a holder in a Terminal set to en_GB or de_DE and a taker in another locale read the same text). macOS reuses pids, so a live pid with another start time is not the owner, and its slot is freed. A record from before ACH-166, with no start time, is judged by its pid alone.
- No UI.
