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
- Agents should run the full suite with `npm test`, not by calling `node --test` on every file, so the run queues. A single test file can still run directly.
- No UI.
