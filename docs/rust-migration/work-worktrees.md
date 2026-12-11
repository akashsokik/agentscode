# Work checkout rows (ACH-353)

The `work` family remains off by default. When selected it reads current TS projects, agents,
review messages, merge records and owners through `POST /api/internal/work/:operation`.
The bridge is local-only and requires the desktop run key, not an agent Bearer, browser session
or cookie. Requests/replies are capped at 2 MiB and each bridge call has a five-second deadline.
Unsupported inputs, bridge errors and changed snapshots return the untouched GET to TS.

That bridge is for `"core": "ts"` alone. Under `"core": "rust"` the core builds GET /api/work itself
(core/work_view.rs, ACH-457), from its own Store: the agents, the whole mail, the refs. It is the only
writer of work/merges.json, issue-links/fast-forwards.json and work/owners.json (core/work_writer.rs,
checked against TypeScript's MergeRecords and WorkOwners by testdata/work-writer). Each build writes
where TypeScript's does, in the same order: captureMerges, noteBranch, noteCommits, captureOwners,
then save. The turn loop and new agents note branches through the runtime. A build's verified merges
close their issues before the answer goes out. `/api/internal/work/` is no TypeScript lane there.
Not ported yet: the idle tick's refreshMerges, so a merge closes its issue when Work is next read,
and changes, diff and cleanup (ACH-461).

Rust reads Git to build open checkout rows (including work in the main folder), counts changes
with TS's filter-driver overrides, and preserves ahead/behind, last commit, folder/recorded owner,
review state, task conversation and known refs. The bridge supplies task refs using TS's existing
parser/knownRef, while Rust matches messages to branches. Graph construction retains active branch
tips and their context within the 20-row window, with TS's stale-branch and owner rules.

TS still owns all disk writes. Rust declines if noteBranch would change an owner or noteCommits
would introduce a commit association/trim the retained map. Main's merge reflog, merge records,
missing/prunable/detached extra checkouts and merged cleanup folders retain the prior TS fallback.
Multiple cleanup branches also decline because their ordering depends on the host ICU locale.
Non-ASCII agent names decline to avoid differing JavaScript/Rust lowercase semantics.

There is no independent Rust row cache. A context call exposes valid TS cache entries for ordinary
polls; fresh reads rebuild. Completed rows are accepted into that same cache only if a hash of the
live inputs and prior cache still matches. In-flight TS builds and unsaved owner changes decline.
A second bridge response lost after cache acceptance is safe: TS can reuse or rebuild the cache. Concurrent
Rust builds are serialized; a queued request hands back to TS after 30 seconds. No bridge operation
writes owners, merge records, refs or other disk state.

Validation: `tests/contract/work.test.ts` runs against both TS and Rust with real Git worktrees,
owner-write handback, hostile filter commands, dirty/ignored files and dependency symlinks, an old
branch tip below 24 main commits, live working/reviewing/approved states, known refs, exact graph
JSON bytes, shared caches and desktop-only authentication. `tests/coreWork.test.ts` proves changed
inputs/cache and pending owner writes cannot accept a Rust result. Rust tests cover branch token
boundaries, review precedence, stale rules and change counts. Route inventory and the remote-route
TS oracle are regenerated from their actual sources.
