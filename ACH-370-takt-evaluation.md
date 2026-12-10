# ACH-370: Takt Evaluation for PodCode Build & Test Queuing

**Research Date:** 2026-12-10  
**Status:** Read-only research; no installations or config changes  
**Sources:** takt.now, GitHub (crmne/takt), Show HN post, official overview

---

## Executive Summary

**Recommendation: SKIP for now; borrow isolated ideas into heavy.mjs if needed in future.**

Takt (takt.now) is a 2-week-old AGPL-3.0 job scheduler designed to coordinate builds and tests across multiple machines you own. While the core idea (cross-machine queue, dashboard, MCP integration) aligns with PodCode's future multi-machine coordination, Takt is too early-stage and has architectural friction with PodCode's existing merge gate and engine model. 

**Keep heavy.mjs as-is** for single-Mac coordination. If multi-machine queuing becomes critical (e.g., large PodCode fleet across two Macs), **either adopt Takt in 6–12 months** (when maturity and production history improve) or **build a lightweight PodCode-native multi-machine queue** that reuses heavy.mjs's proven slot model.

---

## What Takt Does

Takt is a job scheduler for coding agents that queues builds and tests across your machines.

**Core flow:**
1. Agent calls `takt run <command>` instead of running directly.
2. Takt queues the job and places it on the machine with the most available memory.
3. Linux jobs run in the project's container; macOS and Windows use fresh VMs.
4. Result is returned to the agent; scheduler learns resource requirements.

**Key features:**
- **Queue:** Priority-ordered (most urgent first, then oldest).
- **Dashboard:** Shows live machine stats, reserved cores/memory, and queue.
- **Multi-machine:** Coordinator on one machine; workers connect outbound (SSH with reverse tunnel, no open ports).
- **Wake-on-LAN:** Can wake idle machines when work arrives.
- **Agent integration:** CLI and MCP server for Claude Code, Codex, Cursor.
- **Memory learning:** Reruns jobs with more memory if capped; learns sizes over time.
- **Isolation:** Nothing installed on machines; jobs run in containers/VMs.

**Sources:**
- [takt.now homepage](https://takt.now/)
- [What's Takt overview](https://takt.now/overview/)
- [GitHub: crmne/takt](https://github.com/crmne/takt)
- [Show HN post](https://wpnews.pro/news/show-hn-takt-a-job-scheduler-for-coding-agents-across-the-computers-you-own)

---

## How It Compares to PodCode's Current Model

### PodCode's Current (heavy.mjs)

**Architecture:**
- Local slot-based queue on each Mac (`~/.podcode/heavy`).
- 2 concurrent test suites, 1 build at a time (macOS only).
- File-based slot management; shared across worktrees/checkouts.
- First-come-first-served for waiters.
- Auto-cleanup of stale slots (crashed processes, PID re-use safe).

**Strengths:**
- Simple, proven model (filesystem + PID checks).
- Prevents recursive waiting (PODCODE_HEAVY_HELD).
- Low latency (local filesystem checks).
- No external process or coordination.

**Limitations:**
- Local only (no cross-Mac coordination).
- Manual opt-in (agents must call `heavy.mjs`).
- No visibility across machines.
- Hardcoded concurrency (2 suites, 1 build); no learning.

### Takt

**Advantages over heavy.mjs:**
- Cross-machine coordination (ideal for large fleet).
- Automatic placement (no agent-side routing logic).
- Learning-based resource caps (adaptive).
- Dashboard visibility.
- MCP server (agent can query queue without CLI wrapper).

**Friction with PodCode:**
- **Merge gate conflict:** PodCode's merge gate (ACH-293) verifies commits via TypeScript contracts and runs checks on the main branch. Takt integrates per-job (agent calls `takt run cmd`), not per-PR or per-merge. The gate would need to know which jobs went to Takt and re-verify results, or Takt must be wrapped in PodCode's gate logic.
- **Engine constraints:** PodCode runs three engines (Claude Code, Codex, OrcaCode). Takt supports Claude Code and Codex, but OrcaCode support is unknown (not listed on takt.now). If OrcaCode is added later, it must also integrate with Takt.
- **Licensing:** AGPL-3.0 is incompatible with PodCode's current model if bundled as part of a closed release (Electron app). Takt would need to run separately, adding deployment complexity.
- **Immaturity:** v0.1.2, ~2 weeks old, 29 GitHub stars, no known production fleet usage. Windows on WSL2 may be a limitation.
- **Learning model vs merge gate:** The learning-based resource caps are useful for autonomous agents, but the merge gate needs deterministic, repeatable results. If a job reruns with more memory and passes when it previously failed, the gate's determinism is broken (unclear if the merge is safe or if the resource bump masked a real issue).

---

## Specific Friction Points

### 1. Merge Gate Integration

**Current state:**
- Heavy.mjs is called by agents during development (npm test, typecheck).
- The merge gate runs checks on verified commits (ACH-293: TypeScript contracts).
- Gate checks are re-runnable and must pass consistently.

**Takt friction:**
- Takt's adaptive resource caps mean the same command may pass on retry with higher memory.
- Merge gate cannot distinguish: "Does the code work, or does it work only with more memory?"
- Workaround: Disable learning for gate jobs, hardcode resource caps per command. Adds complexity and defeats Takt's core value.

**Solution required:** Define a "gate mode" where Takt uses fixed resource budgets and doesn't learn. Otherwise, disable Takt for gate checks.

### 2. Engine Coverage

**What we know:**
- Takt supports Claude Code (official).
- Takt supports Codex (mentioned on takt.now).
- OrcaCode support: not documented. Unknown if it has an MCP server or CLI that works with Takt.

**Risk:**
- If OrcaCode agents run on PodCode and OrcaCode doesn't integrate with Takt, they bypass the queue entirely, defeating coordination.

**Solution required:** Confirm OrcaCode integration before adopting.

### 3. AGPL Licensing

**Current:** PodCode bundles Agent SDKs (Node.js libraries) and Electron.  
**Takt:** AGPL-3.0, which requires source-code availability to users of the software.

**Friction:**
- If Takt runs as a separate service on user's machines (not bundled in Electron), AGPL is likely fine.
- If PodCode packages Takt as part of the app, AGPL triggers source-code obligations.

**Solution:** Run Takt as an optional companion service, not bundled. Document separately.

### 4. Determinism for Multi-Machine Verification

**Current state:**
- Merge gate verifies commits on the main branch after merge.
- Results are expected to be deterministic (same commit → same test results).

**Takt issue:**
- If a machine is offline, Takt places jobs on another. Different hardware = different runtimes.
- If memory learning retries a flaky test with more memory, it passes, but the gate doesn't know the original failure.

**Solution:** Define a "gate lock" mode where Takt:
- Uses fixed machine assignment for gate jobs (always machine A, never machine B).
- Disables resource learning for gate jobs.
- Reports resource caps used so the gate can flag "passed on 16GB, would it pass on 8GB?"

---

## Recommendation: Three Paths

### Path 1: SKIP (Recommended for now)
**Action:** Keep heavy.mjs as-is. Do not adopt Takt yet.

**Why:**
- PodCode doesn't have a multi-machine fleet yet (single Mac primary).
- heavy.mjs works for single-Mac coordination.
- Takt is too young (2 weeks old, 0.1.2 version, no production history).
- Friction with merge gate and engines needs deep integration work.

**Future:** Revisit in 6–12 months when Takt matures, gains production users, and OrcaCode integration is known.

### Path 2: Lightweight PodCode-Native Queue (Medium-term)
If multi-machine coordination becomes urgent before Takt matures:

**Approach:**
1. Extend heavy.mjs to network mode: slot files on a shared NFS volume or simple HTTP coordinator.
2. Reuse slot model: same FCFS, same cleanup, same determinism.
3. Add gate-mode flag: fixed machine assignment, no learning.
4. Add OrcaCode wrapper: agents call `heavy.mjs` regardless of engine.

**Pros:** Reuses proven code, stays in PodCode's control, no AGPL friction.  
**Cons:** More implementation work, no machine learning, no dashboard.  
**Timeline:** 2–4 weeks.

### Path 3: Adopt Takt (Long-term)
When conditions are met:

**Conditions:**
1. Takt reaches v1.0 and has production users (6–12 months).
2. OrcaCode integration is confirmed and stable.
3. Gate-mode (fixed resource budget, deterministic reruns) is implemented in Takt.
4. AGPL licensing is acceptable or Takt relicenses.

**Work needed:**
1. Wrap Takt in PodCode's heavy.mjs CLI (agents use same interface, Takt is transparent).
2. Add gate-lock flag: heavy.mjs --gate-lock detects merge-gate context and disables learning.
3. Migrate slot checks from filesystem to Takt MCP server.

**Effort:** 1–2 weeks of integration work.  
**Timeline:** Feasible in 1 year if Takt progresses.

---

## Ideas to Borrow from Takt into heavy.mjs (Now)

If you want to improve heavy.mjs without committing to Takt:

1. **Dashboard view:** Add `heavy.mjs status --json` that lists queue, slots, and machine stats. Web UI can poll this.
2. **Resource learning:** Track command resource usage in `~/.podcode/heavy/commands.json`. Warn if a command looks like it needs more memory.
3. **Multi-machine readiness:** Add placeholders for networked coordinator (not implemented), so CLI `--coordinator ssh://otherMac` is a future option.
4. **MCP server:** Expose heavy.mjs state as an MCP resource (agents query queue without CLI).

**Effort:** 2–3 days per feature.  
**Risk:** Low (backward compatible).

---

## Risks If We Adopt Takt Now

### High Risk
- **Merge gate breaks:** If gate jobs rerun with learning enabled, results are non-deterministic.
- **OrcaCode unintegrated:** Agents bypass the queue if Takt doesn't support their engine.
- **Immature:** 2-week-old project; likely undiscovered bugs, missing edge cases.

### Medium Risk
- **Windows on WSL2:** Takt uses WSL2 for Linux containers on Windows. Not tested in PodCode workflows.
- **AGPL friction:** If bundled, triggers source-code obligations (can be mitigated by running separately).
- **Learning masking real bugs:** A test that fails on 8GB but passes on 16GB looks fixed but may be a resource leak.

### Low Risk
- **SSH reverse tunnels:** Standard technique, proven in other tools.
- **Wake-on-LAN:** Mature technology, not specific to Takt.

---

## Decision Matrix

| Factor | SKIP | Borrow Ideas | Adopt Takt |
|--------|------|--------------|-----------|
| Timeline | Now | 1–2 weeks | 6–12 months |
| Merge gate safety | ✓ (unchanged) | ✓ (if careful) | ✗ (needs redesign) |
| OrcaCode support | ✓ (N/A) | ✓ (N/A) | ? (unknown) |
| Multi-Mac ready | ✗ (not yet) | Partial (prep) | ✓ (native) |
| Implementation effort | 0h | 8–16h | 40–60h |
| Risk | 0 | Low | Medium–High |

---

## Conclusion

**Adopt none of Takt as-is today.** PodCode doesn't yet have the multi-machine fleet coordination problem that Takt solves. Keep heavy.mjs as the single-Mac solution.

**Borrow a few ideas** (dashboard, resource hints, MCP server) into heavy.mjs within 1–2 weeks if dashboard visibility becomes critical.

**Reserve Takt for future adoption** when: (1) Takt reaches v1.0, (2) OrcaCode integration is confirmed, (3) Gate-mode is documented, and (4) PodCode's merge gate is redesigned to handle adaptive resource caps safely.

---

## References

- [takt.now: homepage and overview](https://takt.now/)
- [GitHub: crmne/takt](https://github.com/crmne/takt)
- [Show HN: Takt job scheduler](https://wpnews.pro/news/show-hn-takt-a-job-scheduler-for-coding-agents-across-the-computers-you-own)
- [Arch Linux User Repository: takt-bin](https://aur.archlinux.org/packages/takt-bin)
- **PodCode references:** heavy.mjs (ACH-165), merge gate (ACH-293), engine constraints (ACH-D185)
