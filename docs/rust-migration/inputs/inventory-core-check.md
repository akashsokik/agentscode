# ACH-252 cross-check: Hal's inventory-core.md against main dbd4cc5

Rhea, one pass (ALL-D21). Read-only.
- Source: `git archive dbd4cc5379c2eb5e94c8e546789b09ea9df3e6de server shared` into /tmp/rhea-252.
- Hal's file is the 16:41 version. I did not edit it or the repo.

## Verdict

### What is written (the (a) file table, (b) routes, (c) WS, (e) tools): passes, with 6 corrections

- HTTP routes: 127 of 127, every line exact.
- WS types: 24 of 24.
- Comms tools: 71 of 71.
- The (a) file table's LOC are all exact.
- Corrections: R1-R4, W1-W2 and T1-T3, listed at the end.

### Not yet written (Hal is filling them, per Dee at 16:52)

- line 21 `@@MANAGER_ROW@@`: manager.ts's row in (a);
- line 251 `@@PERSIST@@`: section (d), persistence formats;
- line 342 `@@COUPLING@@`: section (f), coupling and strangler seams.

I'll check (d) and (f) when Dee sends them. Sections 3 and 5 below are my own checked notes for them, for Hal to use or compare against. They are not a verdict on Hal's text.

---

## 1. HTTP routes

Method:
- I parsed every `app.get/post/patch/delete(...)` in app.ts (createApp plus apiRoutes, lines 170-740), machines.ts, remoteControl.ts, storageRoutes.ts and storageCleanupRoutes.ts.
- I expanded the array path at app.ts:481 (2 paths) and the `${action}` loop at app.ts:472-476 (retry, release, cancel).
- I compared the result with Hal's table, expanded the same way.

Result:

| | Count |
|---|---|
| Routes in code | 127 |
| Routes in Hal's table (expanded) | 127 |
| Rows in Hal's table | 125: the action loop is one row for 3 routes |
| In code, not in Hal's table | 0 |
| In Hal's table, not in code | 0 |
| Wrong `file:line` | 0 |

Corrections and gaps:
- R1: "125 routes" should read "127 routes in 125 rows". `POST /api/super/issues/:issueId/{retry,release,cancel}` is 3 routes.
- R2: the row `GET / | app.ts:733 | SPA index.html from dist` is wrong.
  - app.ts:733 is the no-dist fallback, which sends the text "PodCode API is running...".
  - With a dist, the shell is `express.static(dist, {index:false})` (app.ts:726) plus a catch-all that sends index.html for any other GET (app.ts:728-731).
  - Rust must reproduce that catch-all, including for client-side routes.
- R3: these are missing from the table, but the contract needs them:
  - `/demos/*`: a static mount, `app.use('/demos', demosRoute(DEMOS_DIR))` (app.ts:197). It uses realpath containment (app.ts:111-118); outside the folder is 403, a missing file 404.
  - the `/api` 404 fallback, `{error:'Not found.'}` (app.ts:259-261).
  - the error shape from `apiError` (app.ts:269-275): `{error}`. HttpError gives its own status, a JSON parse failure gives 400, and a body over the limit says "That upload is too large.".
  - the CSP header `frame-ancestors 'self'` (app.ts:720-723). It is added in createServer after createApp has mounted every route, so it reaches only the static dist files, the SPA catch-all and the dev `GET /`. API, `/login`, `/demos`, the `/api` 404 and apiError responses do not carry it.
  - the body limits: `express.json` at 2 MB (app.ts:168); `express.raw` at 4 MB for the two attachment POSTs (app.ts:363, 581).
- R4: the paired-machines relay `machines.router()` (machines.ts:1179-1192) adds no new paths. It re-mounts REMOTE_ROUTES and LOCAL_ONLY_ROUTES keys ahead of the local handlers, and routes by namespaced ids. A Rust port needs the same "relay before local" order. Hal's text has this right (app.ts:244).
- Auth claims are right:
  - OPEN_ROUTES at userAuth.ts:102, with exactly those 5;
  - userOnly at app.ts:67 applies only to `/api` paths, so `/login`, `/browser-auth-sw.js` and the SPA are open, as Hal says;
  - localOnly at app.ts:78 refuses non-GET without a local Origin.

## 2. WS message types

- `ServerEvent` (shared/types.ts:1120-1160) has 24 variants. Hal lists all 24 with the right payloads.
- I grepped every `broadcast(...)` and `.send(JSON.stringify({type: ...}))` in server/. No type is sent that is not in the union.
- The terminal socket's `{type:'exit'}` and `TerminalClientMessage {type:'resize'}` (shared/types.ts:1117) are covered in Hal's endpoint table.

Corrections:
- W1: "one `JSON.stringify` per event" (hub.ts:29-41) is incomplete.
  - With `forLocal` there is a second stringify (hub.ts:31).
  - Each remote-device socket whose `view(event)` returns a changed event costs one more stringify per socket (hub.ts:38-39).
  - This matters for the Rust hub's fan-out cost.
- W2: "The manager and the channels broadcast through a `broadcast` callback (manager.ts:501, 551), not through the hub directly" is wrong for the manager.
  - manager.ts calls `this.hub.broadcast(...)` directly at 24 sites.
  - 501 is the callback given to Dreams, and 551 the one given to Channels.
  - The store never broadcasts (no hub reference in store.ts). All broadcasts come from the manager, channels.ts and dream.ts, after they mutate the store.

## 3. Persistence formats (Hal's (d) is missing; this is checked material to fill it)

Everything below is relative to `~/.podcode` (dataDir). "Atomic" means a tmp file plus rename in the same folder.

| File | Writer | Reader | Format | Atomic |
|---|---|---|---|---|
| `state.json` | store.ts:190-212 `snapshot()` = `JSON.stringify(state)`. Two writers: async `writeLater` to `state.json.tmp-async` with a generation check (store.ts:170-186); sync `flush()` to `state.json.tmp` (store.ts:153-163, called at manager.ts:878). Debounce 150 ms (store.ts:141). | store.ts:107 `JSON.parse` plus migrations (store.ts:101-127) | **compact JSON, no trailing newline** (ACH-237) | yes, two tmp names |
| `transcripts/<agentId>.jsonl` | `appendFileSync` one `JSON.stringify(entry)+"\n"` per entry (store.ts:221) | incremental tail cache by byte offset (store.ts:247-275); an id probe by substring `"id":"<id>"` (store.ts:311) | JSONL, compact | append only |
| `channels/<channelId>.jsonl` | `appendFileSync` per post (store.ts:334); migration append (store.ts:363) | store.ts (posts) | JSONL, compact | append only |
| `super.json`, `issues.json` | `writeJson` (superAgent.ts:1662-1666); super.json first, then issues.json (superAgent.ts:210) | superAgent.ts:108, 171; an unreadable issues.json is moved aside (superAgent.ts:183) | **compact JSON plus a trailing `\n`** | yes, `.tmp` |
| `queued-prompts.json` (manager.ts:436) | promptQueues.ts: async (175-182) and sync (204-208) | promptQueues.ts:75 | compact JSON, **mode 0600** | yes |
| `owners.json` (workOwners.ts:35) | workOwners.ts:112-113 | workOwners.ts:41 | **pretty, 2-space indent, no trailing newline** | yes |
| `merges.json`, `issue-links/fast-forwards.json` (work.ts:183, 363) | work.ts:217-218 | work.ts | pretty, 2-space indent, no trailing newline | yes |
| `projects/<CODE>/decisions.md`, `notes.md`, `.ids.json`, `project.json`, `codes.json`, `.seeded.json` (projectRefs.ts:56-64) | projectRefs.ts:549-550 | regex parsers in projectRefs.ts (258-448) | Markdown with a fixed heading layout; JSON counters | yes |
| agent home `soul.md`, `memory.md`, `.prompt.json`, `.handoff.json` (agentHome.ts:25-51) | memory.md through tmp and rename (agentHome.ts:277-278, 420-421); soul.md, `.prompt.json` and `.handoff.json` written in place (agentHome.ts:223, 248, 293, 315) | `parseMemory` (agentHome.ts:168), heading regex `^## ([0-9a-f]{8}) \(...\)` (agentHome.ts:52) | Markdown; JSON plus a trailing `\n` | memory.md only |
| `user.md`, `user.proposals.json` (userProfile.ts:24-25) | userProfile.ts:228-229, 307-308 | userProfile.ts | Markdown; compact JSON plus `\n` | yes |
| `walkthroughs/<id>/walkthrough.json`, `walkthrough.md`, `images/*` | walkthroughs.ts:108, 176-177 | walkthroughs.ts:205 | **pretty JSON plus `\n`** | **no**: written in place |
| dream files in the agent home: `dreams.jsonl`, `dream-reverts.jsonl`, `dreaming.jsonl`, `dreams.md`, `.dream.json`, `soul.proposed.md`, `soul.proposed.json`, `.dream.lock` | dream.ts:634-1334 (appends, in-place writes, and the lock taken with `flag:'wx'` at 1129) | dream.ts:856-861 `readJsonl`; 1063 | JSONL; compact JSON plus `\n` | no (appends and in-place writes) |

Outside Hal's half, but under ~/.podcode and pretty with mode 0600:
- machines (machineStore.ts:106-108);
- remote access (remoteAccess.ts:188-190);
- the restart slot state, pretty plus `\n` and fsync (restartSlot.ts:75-76).

### What would break byte compatibility, or the readers, if Rust wrote it differently

- P1: **the transcript id probe.**
  - store.ts:311 looks for the exact substring `"id":"<id>"` in the tail bytes.
  - A Rust writer must emit compact JSON, with no space after the colon, and escape strings the way `JSON.stringify` does. Otherwise the probe misses.
  - The tail cache keeps byte offsets (store.ts:247-275), so the files must stay strictly append-only: no rewrite, no reformatting.
- P2: **compact versus pretty, and the trailing newline, per file:**
  - state.json: compact, no `\n`;
  - super.json and issues.json: compact plus `\n`;
  - owners.json and merges.json: pretty, no `\n`;
  - walkthrough.json: pretty plus `\n`.
  - serde_json's `to_string` / `to_string_pretty` give the same 2-space layout, but the trailing newline has to be set per file.
- P3: **numbers.** JS writes integral floats as `10`; serde_json writes an `f64` as `10.0`.
  - Fields typed as numbers that hold integers must be integers in Rust (timestamps, counts, `superMaxWakesPerHour`), or byte equality breaks.
  - `superDailyBudgetUsd` and costs are true floats. Format them as JS does (shortest round-trip, no `.0`).
- P4: **lone surrogates.** `JSON.stringify` writes a lone UTF-16 surrogate as `\udXXX`, which a JS string can hold, for example after a mid-emoji slice.
  - Rust `String` cannot hold one, so serde_json rejects or replaces it on read.
  - Old transcripts and state may contain them. The Rust reader needs a lossy path, and a policy for whether to rewrite them.
- P5: **key order and absent fields.** JS keeps insertion order and drops `undefined`.
  - Rust needs struct field order matching the JS object literal order, or `preserve_order` for maps.
  - It also needs `skip_serializing_if = "Option::is_none"` everywhere a JS field may be undefined.
  - Without these, files are semantically equal but not byte-equal, and the substring probe in P1 can miss.
- P6: **file modes.** queued-prompts.json, machines and remote access are 0600. A Rust writer must create the tmp file with 0600 before the rename.
- P7: **the order of the two-file write:** super.json before issues.json (superAgent.ts:210). The reconcile depends on it.
- P8: **the two tmp names on state.json:** the async `.tmp-async` and the sync `.tmp`, with the generation guard (store.ts:170-186). If Rust and Node ever share a data folder during the strangler phase, only one process may own state.json. Two writers would race, because the generation guard is in-process only.

## 4. /api/comms tools

- COMMS_TOOLS 16, REF 4, CLAIM 10, WAKE 4, BROWSER 10, EYES 8 and SUPER 15, plus 4 legacy goal names: 71 registrations in all (tools.ts:448-689). All are in Hal's table, and every registration line is right.
- Handler lines spot-checked, all right: 1763, 1764, 1765, 1796, 1806, 1829, 1850, 1867, 1891, 1902, 1978, 1992, 2885, 2945, 2959, 3027, 3028, 3054, 3069, 3091, 3714, 3725, 3733, 3745, 3753, 3763, 3787, 4623, 4641, 4651, 5664, 5665, 5666, 5705, 5724, 5730, 5738.
- Dispatch order (manager.ts:1736-1886) is right.

Corrections:
- T1: `canonicalTool` is at tools.ts:49, not 52 (52 is inside its body).
- T2: `MID_TURN_MAIL_KEY = 'podcodeMidTurnMail'` is at tools.ts:70, not 69.
- T3: the MCP client timeout is at mcp.ts:23, not 22 (20-22 are comments).
  - Contract point: only `run_check` (330 s) and browser_*, gh_*, `app_screenshot` and `create_agent` (50 s) get longer timeouts.
  - **Every other tool gets 10 s**, including `review_sandbox`, `take_action` (merge_issue) and `review_issue`.
  - A Rust server that is slower on these will produce client timeouts while the server-side work still completes, which reviewers have already seen.
- T4 (seam note): the token lookup is a linear scan, `[...this.tokens].find(([, v]) => v === token)` (manager.ts:1739), not a reverse map or a constant-time compare. It is worth fixing in the Rust slice, not copying.

## 5. manager.ts seams (Hal's (f) is missing; the coupling a seam must account for)

I can't judge Hal's proposed seams, because none are written. These are the couplings any cut line must handle:

- C1: **Store is a bag of public mutable fields** (store.ts:69-77): agents, projects, settings, messages, conversations, superPending, channels and posts.
  - They are used directly from outside, reads and writes: Mailbox 64 `this.store.*` sites, Channels 38, and the manager about 103 `store.agents.*` uses.
  - Direct writes alone (`.set`, `.delete`, `.push`, `.splice`, field assignment, `save()`): Mailbox 9, Channels 5, the manager 31, plus the manager's 27 `store.save()` calls. On top of that, the message and conversation objects they hold are mutated in place.
  - There is no store API to put an IPC boundary behind. A Rust slice that owns any of these needs a command interface first.
- C2: **the broadcast comes from the mutator, not the store** (W2).
  - Every mutation site calls `hub.broadcast` itself, either directly or through the Dreams and Channels callbacks.
  - Moving the store to Rust without the broadcasts leaves the UI stale. Moving the broadcasts means touching every one of these call sites.
- C3: **the manager's in-memory maps** (manager.ts:343-428, 1347-1473, 2793-3473): about 30 Maps and Sets.
  - Examples: runners, tokens, sideTokens, approvals, idleTimers, claimRenewedAt, podcodeTurns, sendLines, sendsUnderWay, toolsInFlight, mergesRunning and sandboxesRunning.
  - They are not persisted. They tie comms dispatch (tokens, toolsInFlight, the mid-turn mail check) to the runner lifecycle (runners, idleTimers).
  - The comms slice cannot leave the process that owns the runners without an RPC for tokens, busy state and the mid-turn mail queue.
- C4: **timers that drive state:**
  - the SuperAgent tick every 60 s (manager.ts:629);
  - the restart poll (manager.ts:2754);
  - the store save debounce (store.ts:141);
  - the prompt-queue debounce (promptQueues.ts:162, 190, 218);
  - the wake debounce (superAgent.ts:1594);
  - the dream timeout (dream.ts:1150);
  - per-agent idle timers (manager.ts:345);
  - the WS ping (app.ts:801).
  - Mailbox has no timers of its own (no setTimeout or setInterval in mailbox.ts). Its retries and drains are driven from the manager's calls and ticks, which ties it to C3 again.
  - Each reads and writes the shared maps in C1 and C3. A slice that moves one timer's owner must move its state with it.
- C5: **collaborators share the Store object.** Mailbox (manager.ts:515) and Channels (manager.ts:550) get the Store itself and a manager-supplied host (deliver, broadcast, busy). Channels also gets the Mailbox.
  - Mailbox, Channels and the Store are one unit, the natural first cut: the "comms core".
  - The host callbacks (manager.ts:515-560) are the actual seam. They are a real cut line, and the narrowest one in the file.
- C6: **`issueLinks` and `publishSuper`** (manager.ts:466): issue changes call back into the manager to broadcast `super`, so the issues store is not separable from the broadcast either (C2).

## 6. Spot-checked citations (49 checked; a selection below)

| # | Citation in Hal's file | Verdict |
|---|---|---|
| 1 | 16,276 LOC total; manager.ts 6,399 (39%); every (a) row's LOC | right (wc -l) |
| 2 | `localOnly` app.ts:78, `userOnly` app.ts:67, `trackRequests` app.ts:170 | right |
| 3 | OPEN_ROUTES userAuth.ts:102 with 5 entries | right |
| 4 | REMOTE_ROUTES remoteRoutes.ts:15, LOCAL_ONLY_ROUTES remoteRoutes.ts:106 | right |
| 5 | upgrade handler app.ts:746; on-connect sends app.ts:792-797; ping app.ts:801 | right |
| 6 | `/demos` realpath and stat at app.ts:111-118 | right |
| 7 | store.ts: debounce 141, flush 153-163, async write 176-180, append 221, tail cache 249-275, load 101-127 | right |
| 8 | superAgent.ts atomic write 1663-1665; reads 108, 171; rename aside 183; timer 1594 | right |
| 9 | workOwners.ts:110-113, work.ts:215-218, projectRefs.ts:549-550, promptQueues.ts:204-208 and 175-178 | right |
| 10 | commsTool manager.ts:1736, commsCall 4192, claimTool 3707, wakeTool 4617, superCommand 2883, eyesTool 5662, browserTool 5499 | right |
| 11 | WS senders manager.ts 543, 806, 851, 892, 1297, 2105, 2259, 2285, 2404, 3982, 5358, 5420, 5435, 6093, 6121, 6154, 6205; channels.ts 174, 384, 612, 625, 659; dream.ts 1185, 1186, 1208, 1272, 1297, 1303 | right |
| 12 | all 127 route `file:line` | right |
| 13 | canonicalTool tools.ts:52 | **wrong**: 49 |
| 14 | podcodeMidTurnMail tools.ts:69 | **wrong**: 70 |
| 15 | MCP timeouts mcp.ts:22 | **wrong**: 23 |
| 16 | `GET /` at app.ts:733 serves the SPA | **wrong**: dev text; the SPA is at 726-731 |
| 17 | manager broadcasts through a callback at manager.ts:501, 551, not the hub | **wrong**: 24 direct `this.hub.broadcast` calls; 501 and 551 are the Dreams and Channels callbacks |
| 18 | hub: one stringify per event | **incomplete**: plus forLocal, plus one per remote socket whose view changes the event |

## Corrections Dee must apply

1. Fill `@@MANAGER_ROW@@` (line 21): manager.ts, 6,399 LOC. Its hot paths, sync I/O and timers are listed in section 5 above.
2. Fill `@@PERSIST@@` (line 251) with section 3's table and P1-P8. At minimum: state.json is compact with no newline; issues.json and super.json are compact plus `\n`; owners.json and merges.json are pretty with no `\n`; walkthrough.json is pretty plus `\n` and not atomic; transcripts are append-only, compact and probed by substring.
3. Fill `@@COUPLING@@` (line 342) with real seams. Section 5's C1-C6 say which cut is real: the Mailbox, Channels and Store unit behind the host callbacks at manager.ts:515-560. A store-only cut is not real until C1 (direct field mutation) and C2 (broadcast at every mutation site) are addressed.
4. (b): change "125 routes" to "127 routes in 125 rows". Fix the `GET /` row (R2). Add `/demos/*`, the `/api` 404, the error shape, the CSP header and the body limits (R3).
5. (c): replace "manager.ts:501, 551 ... not through the hub directly" with W2. Correct the hub stringify count (W1).
6. (e): canonicalTool tools.ts:49; MID_TURN_MAIL_KEY tools.ts:70; mcp.ts:23. Add the 10 s default client timeout as a contract constraint (T3).
- No drafts of the missing sections were found in /tmp/ach252 (searched 2026-12-05 16:5x for 'strangler', 'PERSIST' and 'Persistence formats'), so corrections 1-3 are written from scratch.
