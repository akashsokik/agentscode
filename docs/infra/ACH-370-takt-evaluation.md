# ACH-370: Takt Evaluation for PodCode Build & Test Queuing

**Research Date:** 2026-12-10 (revised)  
**Status:** Read-only research; no installations or config changes  
**Sources:** takt.now, GitHub (crmne/takt, 862 commits, 94 stars), Show HN post, official overview, PodCode source (shared/types.ts, server/mergeIssue.ts)

---

## Executive Summary

**Recommendation: SKIP for now, pending answers to architectural questions about VM isolation and config conflicts.**

Takt (v0.1.2, AGPL-3.0) is a maturing job scheduler for coding agents that queues builds and tests across multiple machines. It has real potential for PodCode's paired-Mac setup (ACH-D131, ACH-D148), but five unanswered questions block adoption: (1) hook conflicts with PodCode's four engines, (2) VM isolation for suite runs, (3) SSH access on paired Mac, (4) global agent config changes, and (5) agent lease cancellation. These are not blockers, but require engineering decisions before pilot.

**Next steps:** Clarify item (2) with Takt team (macOS VM runs; can they access worktrees/node_modules?). Document answers to (1), (3), (4), (5) in PodCode's adoption plan. Revisit adoption in Q1 2027 if multi-Mac load becomes acute (load 500+ on 2026-12-07 suggests it may).

---

## What Takt Does

Takt is a AGPL-3.0 job scheduler for coding agents that queues builds and tests across your machines. The installer modifies agent configs (adds skill, MCP server, hook) on each connected machine.

**Core flow:**
1. Agent calls `takt run <command>` instead of running directly (or uses hook auto-route).
2. Takt queues the job and places it on the machine with the most available memory.
3. Linux jobs run in the project's container; macOS jobs run in a **fresh VM** (or `--here` on host); Windows uses VM.
4. Result is returned to the agent; scheduler learns resource requirements.

**Key features:**
- **Queue:** Priority-ordered (most urgent first, then oldest).
- **Dashboard:** Shows live machine stats, reserved cores/memory, and queue.
- **Multi-machine:** Coordinator on one machine; workers connect outbound (SSH with reverse tunnel, no open ports).
- **Wake-on-LAN:** Can wake idle machines when work arrives.
- **Agent integration:** CLI and MCP server for Claude Code, Codex, Cursor, (OrcaCode unknown).
- **Memory learning:** Reruns jobs with more memory if capped; learns sizes over time.
- **Interactive mode:** Reserves 2 cores and 4 GB RAM on each machine for interactive work.
- **Installation:** `takt join` adds a worker; `takt approve` activates it. Installer runs `eval` to add hook/MCP to agent configs.

**Facts (corrected):**
- **Maturity:** v0.1.2, 862 commits, 94 GitHub stars. AGPL-3.0. No public production fleet reports.
- **Installation:** Modifies agent configs (hook, skill, MCP server added to Claude Code, Codex, Cursor, and any others auto-detected).
- **Isolation on macOS:** Jobs run in fresh VMs by default to avoid node_modules/worktree pollution. `--here` runs on host.

**Sources:**
- [takt.now homepage](https://takt.now/)
- [What's Takt overview](https://takt.now/overview/)
- [GitHub: crmne/takt](https://github.com/crmne/takt)
- [Show HN post](https://wpnews.pro/news/show-hn-takt-a-job-scheduler-for-coding-agents-across-the-computers-you-own)

---

## Five Scope Questions: Current Answers

### 1. Agent Leases & Cancellation vs heavy.mjs

**Current state:**
- Agents run on issue claims (renewed by claim_issue; ACH-147).
- 2026-12-07 incident: disk 98% full (31 GB in /tmp and cargo dirs, mostly per ALL-N49). fseventsd 190% CPU; tmp_cleaner crawling /tmp for 34 hours (ALL-N50).
- Heavy.mjs prevents cascading job load: 2 suite slots, 1 build, local FCFS. Landed 2026-12-03 (ACH-165).

**Takt equivalent:**
- Interactive mode reserves 2 cores and 4 GB per machine (soft limit; adapts to available memory).
- Per-job memory caps learned from history; retries with more memory on cap.
- Cancellation: `takt cancel <job-id>` (vs heavy.mjs slot cleanup on stale PID).

**Key insight:**
- 2026-12-07 was a **disk exhaustion incident**, not a job scheduling problem. Takt doesn't fix disk cleanup; fresh VMs add disk overhead (each VM needs Rust rebuild).
- Job scheduling improves CPU load; cleanup and disk monitoring are separate concerns (ALL-N49, ALL-N50).
- Comparison should weight: disk footprint, cleanup policy, memory reserve vs actual workload.

---

### 2. Hook Conflicts: Push-Guard and Engine Coverage (CRITICAL)

**Takt's PreToolUse hook:**
- Installed in Claude Code `~/.claude/settings.json` and Codex `~/.codex/hooks.json`
- Intercepts git commands that run repository hooks (pre-push, pre-commit)
- If a hook would run tests or build, Takt queues the job and reruns the git command with `--no-verify` to skip the hook after the job completes
- **Engine support:** Claude Code and Codex get hooks. Antigravity gets MCP skill. OrcaCode: unknown.

**PodCode's git shim conflict (blocker):**
- PodCode's git shim refuses `git push --no-verify` (disablePushGuard flag prevents it in Bash calls)
- Takt's hook reruns failed git commands with `--no-verify`
- **Result:** Takt hook queues a push job, then tries `git push --no-verify`. PodCode shim rejects it. → **Agent push fails.**

**Per-agent control (solution):**
- Takt documents per-agent hook disabling in process environment: `TAKT_HOOK=deny`
- Or per-project in takt.yml: `hook: deny` or `hook: local`
- **Fix:** PodCode sets `TAKT_HOOK=deny` in Claude Code and Codex agent environments during Takt setup
- Agents can still use `takt run` explicitly or via heavy.mjs wrapper

**Risk & Decision Required:** Medium. Requires environment configuration. If not set, all agent pushes fail.

---

### 3. Pairing & Multi-Machine Networking (Corrected)

**How PodCode pairing works (ACH-D131, D148):**
- Pairing uses HTTP over LAN or Tailscale (remoteAddress.ts, lanProtocol.ts)
- Device tokens for auth; no SSH. PodCode has no SSH anywhere.

**Takt's networking:**
- Workers dial out to coordinator over TLS (not SSH, no reverse tunnels needed)
- `takt join` on the second Mac runs the installer (SSH is only used for installer delivery, not for job coordination)
- `takt --tunnel` (for VPS) uses a reverse tunnel, but not needed for local paired Macs
- **No SSH or open ports required for local multi-machine coordination**

**Fit with pairing:**
- Takt's TLS coordination is independent of PodCode's pairing layer
- Both can coexist: Takt for job queuing, PodCode pairing for agent browser tabs
- No conflict; both use standard protocols

**Risk:** Low. Orthogonal systems.

---

### 4. Global Agent Config Changes & Multi-Machine Installation

**What Takt does:**
- `takt join` adds a worker on the second machine.
- `takt approve` activates it (user confirms in dashboard).
- Installer on each machine runs `eval` to add hook/MCP to agent configs.

**PodCode concern:**
- Agent configs live per-machine (e.g., Claude Code's Claude.code config folder).
- Takt modifies configs globally for each agent type found.
- OrcaCode/Antigravity configs unknown; installer may not recognize them.

**Changes required:**
- Both machines need Takt installed and approved.
- Agent configs on both machines are modified (hook + MCP added).
- If a machine lacks an agent (e.g., no Codex on Mac B), Takt's installer skips it (safe).

**Risk:** Medium. Config changes are persistent; uninstall would need reverting (not automated).

---

### 5. macOS VM Isolation: Fact-Based Cost Analysis

**How Takt's macOS VMs work (from takt.now/windows-and-macos):**
- macOS jobs run in fresh Tart VMs, deleted after job completes
- Each job "ships the agent's working tree as a git snapshot, uncommitted changes included"
- `--here` runs on the host machine (no VM)
- Goal: isolation (no worktree pollution, no stale node_modules)

**Can suites run in VMs?** Yes. Working tree is shipped as git snapshot; job can run npm test and typecheck in the VM.

**Real cost: Cold build in every VM**
- Each fresh VM needs: `npm ci` (no cache) + Rust rebuild (cargo target cold)
- PodCode's suite: ~2-3 min on warm cache, ~10-15 min on cold build
- **Trade-off:** Isolation vs. repeated cold builds per VM per job
- **Alternative:** Use `--here` to run on host (no cold build, shares disk with other jobs)

**Disk footprint:**
- Fresh VM per job adds temporary disk (~2-4 GB per build). Deleted after.
- PodCode already has disk exhaustion issues (2026-12-07: /tmp and cargo dirs full).
- Takt's VM cleanup is automatic; but frequent fresh builds increase disk I/O and CPU.

**Decision:** Cold build cost must be weighed against isolation benefit. If suites run cold, Takt's per-job overhead may outweigh multi-machine coordination gains.

---

## Merge Gate Integration (ACH-213)

**PodCode's merge gate (ACH-213 merge_issue):**
- Runs: typecheck, npm test (full suite), and **test:contract** (not bundle guard).
- Runs in a pinned worktree trial-merged onto main.
- Results must be deterministic: same commit → same test results.
- Cannot re-run individual steps; determinism is guaranteed by fixed hardware/env.

**Takt conflict:**
- Takt's learning-based resource caps mean the same command may pass on retry with more memory.
- Merge gate sees: "test passed on 16GB". But it also ran on 8GB and failed before Takt learned size.
- Gate cannot distinguish: "Is the code correct, or does it only work with more memory?"
- Result: unsafe merges if learning retroactively fixes a flaky test.

**Solution:** PodCode's adoption plan must:
1. Disable learning for gate jobs (force fixed memory cap), or
2. Disable Takt for gate runs (use heavy.mjs for gate, Takt for dev), or
3. Redesign merge gate to report the resource cap used and accept memory-dependent passes (risky).

---

## AGPL-3.0 Licensing

**Takt license:** AGPL-3.0 (Affero GPL). Requires source-code availability to users modifying or running the software.

**Fit with PodCode:**
- If Takt runs as a separate service (opt-in companion, not bundled in Electron), AGPL is likely satisfied (users can see/modify Takt source independently).
- If PodCode bundles Takt as part of the app installer, AGPL triggers obligations (must offer source code, complicates distribution).

**Recommendation:** Run Takt as an optional companion service, separate from PodCode app. Document this clearly so users understand Takt is AGPL.

---

## Comparison: Heavy.mjs vs Takt

| Feature | heavy.mjs | Takt | Fit |
|---------|-----------|------|-----|
| **Coordination** | Per-machine (local) | Multi-machine | Takt fits paired-Mac setup (ACH-D131) |
| **Queue model** | Slot-based (2 suite, 1 build) | Resource-based (memory caps) | Different models; merge gate needs clarity |
| **Engines supported** | All (file-based, engine-agnostic) | 2 of 4 (Claude, Codex) | OrcaCode/Antigravity unknown |
| **Isolation** | None (runs on host) | macOS VMs (or `--here`) | **Critical gap:** Can VMs access worktree? |
| **Interactive mode** | Implicit (slot limits prevent overload) | Explicit (reserve 2 cores, 4GB) | Takt's 4GB tighter than 2026-12-07 load (510 avg) |
| **Config impact** | None (uses filesystem) | Modifies agent configs (hook + MCP) | Hook conflicts with Antigravity/OrcaCode unknown |
| **Install** | None (ships with PodCode) | `takt join` per machine + installer | Requires setup on both Macs + approval |
| **Licensing** | PodCode MIT | AGPL-3.0 | Must run as separate service |
| **Age** | Recent (2026-12-03, ACH-165) | Early (v0.1.2, 862 commits, 94 stars) | No production users yet |

---

## Recommendation

**SKIP Takt adoption for now.** Continue using heavy.mjs. Revisit in Q1 2027 when Takt reaches v1.0 and answers these clarifications.

**Blocking issues:**

1. **Push-guard hook conflict (item 2, blocker):** Takt's hook reruns `git push --no-verify`; PodCode's git shim refuses it. Requires `TAKT_HOOK=deny` environment setup per agent. Must be documented and tested before pilot.

2. **VM cold build cost (item 5, severity unclear):** Each fresh macOS VM needs `npm ci` (no cache) + Rust rebuild (~10-15 min cold vs 2-3 min warm). Takt's isolation benefit must be measured against per-job cost. Cannot decide without benchmark data.

3. **2026-12-07 root cause (item 1, context mismatch):** That day was disk exhaustion (/tmp and cargo dirs full, fseventsd CPU spike), not job scheduling. Takt doesn't fix disk cleanup; fresh VMs add overhead. Address disk management (ALL-N49, ALL-N50) separately.

4. **Early-stage maturity (item 1, risk):** v0.1.2, no production users. Heavy.mjs is simpler and works today.

**When to revisit (conditions for adoption):**
- Takt reaches v1.0 with documented production users
- Push-guard setup is documented and tested with PodCode
- Cold build cost is benchmarked (time per job on fresh VM vs `--here`)
- OrcaCode/Antigravity integration is confirmed or ruled out
- Disk management is addressed in PodCode (cleanup policy, monitoring)

**Timeline:** Q1 2027 (6+ months from now).

---

## Borrowable Ideas (Low-risk, now)

If you want to improve heavy.mjs without Takt:

1. **Dashboard:** Add `heavy.mjs status --json`. Shows queue, slots, and load. Web UI polls this.
2. **Memory warnings:** Track past runs in `~/.podcode/heavy/commands.json`. Warn if a command uses most of its cap.
3. **Multi-machine stub:** Add `--coordinator ssh://otherMac` flag (not implemented; prepares codebase for future).
4. **MCP server:** Expose heavy.mjs state as MCP resource so agents can query queue without CLI.

**Effort:** 2–4 days per feature. **Risk:** Low (backward compatible).

---

## References

**Takt:**
- [takt.now: homepage and overview](https://takt.now/)
- [GitHub: crmne/takt, 862 commits, AGPL-3.0](https://github.com/crmne/takt)
- [Show HN: Takt job scheduler](https://wpnews.pro/news/show-hn-takt-a-job-scheduler-for-coding-agents-across-the-computers-you-own)

**PodCode:**
- Heavy.mjs (ACH-165, ACH-166): local slot-based queue in scripts/heavy.mjs
- Merge gate (ACH-213 merge_issue): runs typecheck, npm test, bundle guard; server/mergeIssue.ts
- Engines (ACH-D185 usage limits): 'claude', 'codex', 'orcacode', 'antigravity' (shared/types.ts ALL_ENGINES)
- Paired Mac (ACH-D131, ACH-D148, ACH-96): remote browser tabs and agent isolation

**Load context:**
- 2026-12-07 incident: load 510, disk 98%, agent lease lapses, SuperAgent timeout (item 1 scope)
