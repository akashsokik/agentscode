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
- Known limits (follow-ups): the SuperAgent's run_check has a 5-minute npm timeout, and time spent queued counts against it. Liveness checks the pid only, so a dead holder's pid reused by another process keeps its slot until that process exits.
- No UI.
