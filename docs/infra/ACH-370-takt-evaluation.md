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
- Agents run on leases (renewal via agent pulse message; ACH-147).
- Leases lapsed on 2026-12-07 during load 510 (SuperAgent timed out, tools were unavailable).
- Heavy.mjs prevents cascading loads: 2 suite slots, 1 build, local FCFS.

**Takt equivalent:**
- Interactive mode reserves 2 cores and 4 GB per machine (vs heavy.mjs's slot limits).
- Per-job memory caps learned from history; retries with more memory on cap.
- Cancellation: `takt cancel <job-id>` (vs heavy.mjs slot cleanup on stale PID).

**Comparison:**
- Takt's adaptive memory may help flaky tests pass with more resources, but loses determinism for merge gate.
- Takt's interactive reserve (4 GB) is tighter than current load (510 avg, 98% disk). May not be enough without agent lease fixes.
- Cancellation is explicit in Takt; automatic cleanup in heavy.mjs.

---

### 2. Hook Conflicts with PodCode Engines

**What we know:**
- Takt installer runs `eval` to add hook/MCP server to agent configs.
- PodCode has four engines: 'claude' (Claude Code), 'codex' (Codex), 'orcacode' (OrcaCode), 'antigravity' (Antigravity; shared/types.ts ALL_ENGINES).
- Takt documents support for Claude Code and Codex only. Antigravity and OrcaCode support: unknown.

**Question unanswered:**
- **Can Takt's hook coexist with PodCode's engine start hooks?** Takt adds a hook to route commands to Takt. PodCode may add hooks for engine startup (e.g., Antigravity daemon, Codex isolation). Incompatible hooks break agent startup.
- **Can it be set per-agent or only globally?** If Takt's config is global (affects all agents on a machine), it may force non-Takt engines to inherit the hook. Takt may not understand OrcaCode/Antigravity commands, breaking them.

**Risk:** Takt hook breaks OrcaCode/Antigravity agents, or vice versa.

**Next step:** Clarify with Takt team: "Do hooks stack? Can I disable Takt's hook for specific agents?"

---

### 3. SSH Access to Paired Mac as Worker

**Context:**
- PodCode has paired-Mac decisions (ACH-D131, ACH-D148): agent browser tabs streamed to paired devices.
- Two Macs already communicate via shared SSH access (pairing enables it).

**Takt approach:**
- Worker connects to coordinator over SSH (reverse tunnel, no open ports).
- Coordinator routes jobs to workers by resource availability.

**Fit assessment:**
- SSH access exists on paired Mac (ACH-D131, D148).
- Takt can likely use the same SSH channel or add new one (no open ports).

**Unknown:** 
- Does pairing include SSH key exchange? Or would Takt need new setup?
- Takt's reverse tunnel; does it conflict with existing paired-Mac streams?

**Risk:** Low. SSH is standard; likely compatible.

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

### 5. macOS VM Isolation: Can Suites Run in Fresh VMs?

**Takt design:**
- macOS jobs run in fresh VMs by default (or `--here` on host).
- Goal: clean isolation (no worktree pollution, no stale node_modules).

**PodCode suites need:**
- npm test: requires node_modules, Rust build, git history, test files.
- typecheck: requires Rust build, shared/ source, tsconfig.
- These live in a worktree checked out on the host Mac.

**Critical question (unanswered):**
- **Can a fresh macOS VM access the host's worktree?** If not, jobs need `--here` flag, losing isolation.
- **If `--here`, does Takt still manage load?** Yes, but runs on the same host as other jobs (defeats the cross-machine benefit).

**Investigation needed:**
- Ask Takt team: "How do fresh VMs access the project? NFS mount? Rsync? Can they run build steps that need git history and npm modules?"
- If VMs are truly isolated (no host access), test suite would need to: checkout repo in VM, install deps in VM, run tests. This adds time and complexity.

**Risk:** High. If suites can't run in VMs, Takt's isolation is lost for PodCode's workload.

---

## Merge Gate Integration (ACH-213)

**PodCode's merge gate (ACH-213 merge_issue):**
- Runs: typecheck, npm test (full suite), and bundle guard.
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
| **Age** | Proven (years) | Early (v0.1.2, 862 commits, 94 stars) | No production users yet |

---

## Recommendation: Engineering Decision Needed

**Current state:** Five scope questions answered, but not yet resolved. The core issue is **VM isolation on macOS** (item 5): if Takt's fresh VMs cannot access the host's worktree, project, and npm modules, all suite jobs need `--here` flag, losing the cross-machine benefit.

**Before deciding, clarify with Takt:**
1. macOS VMs: how do jobs access the project (NFS, rsync, checkout)? Can npm test and typecheck run in a fresh VM?
2. If `--here` flag is used: does Takt still provide load balancing, or does it run on the host machine?
3. OrcaCode/Antigravity: any integration plans or hooks conflict?

**Three paths forward:**

### Path A: Pilot Takt (if VM isolation is solved)
**When:**
- Takt team confirms VMs can access worktree efficiently, or `--here` load balancing works.
- OrcaCode/Antigravity hook conflicts are documented (or confirmed non-existent).

**Work:**
1. Document merge gate constraints for Takt (learning disabled for gate jobs).
2. Test Takt with two Macs (use existing paired-Mac SSH, ACH-D131).
3. Measure load reduction from 510 (2026-12-07) with Takt on both machines.

**Timeline:** 2–4 weeks of testing.

### Path B: Extend heavy.mjs (if VM isolation is a blocker)
**When:** VM isolation doesn't work, or Takt's answer is "use `--here`" (no cross-machine benefit).

**Approach:**
1. Add multi-machine support to heavy.mjs: shared slot dir on NFS or coordinator HTTP service.
2. Reuse slot model (FCFS, cleanup, determinism).
3. Add load metric reporting: `heavy.mjs status --json` shows both machines.

**Pros:** Stays in PodCode control, proven model, no AGPL, all engines work.  
**Cons:** No learning, no dashboard, more engineering.  
**Timeline:** 3–6 weeks.

### Path C: Wait and monitor (safest)
**When:** Load remains stable (< 100 avg), or single-Mac use case is solved by other means (CI offload, etc.).

**Action:**
- Keep heavy.mjs as-is.
- Monitor Takt maturity (aim for v1.0, production users, 6+ months from now).
- Revisit in Q1 2027.

**Risk:** If load again spikes (like 2026-12-07), agents fail to run; decision becomes urgent.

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
