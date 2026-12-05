# ACH-252 cross-check: Hal's (d) Persistence, (f) Coupling and the manager.ts row of (a), in inventory-core.md

Reviewer: Ivy. Read-only, against a `git archive 862e11e` export (/tmp/ivy-x-862e11e). Hal's file, Rhea's file and
the repo are unchanged. Measurements were made on copies (/tmp/ivy-superbench) or read-only on `~/.podcode`.
I compared the plan at feat/ACH-252-rust-plan-followup 6e485f8, which already folds Hal's inputs into PLAN.md.

**Verdict:**
- **(d) is accurate.** It has no contradiction with Rhea's P1-P8 and adds rules the plan needs, notably the upsert merge.
- **(f)'s counts reproduce**, apart from two small ones.
- **The cut order is consistent with Hal's own coupling**, with one constraint missing: claim atomicity.
- **The plan does not yet match (f):** its R11 order and its "same order" claim.

## 1. (d) Persistence: 14 rows spot-checked

| Row | Writer / reader checked | Format, newline, atomic, mode | Mark |
|---|---|---|---|
| state.json | `snapshot()` `JSON.stringify(state)` store.ts:212; save debounce 150 ms store.ts:149; async `.tmp-async` plus generation check store.ts:170-186; sync `flush()` 153-163, called at manager.ts:878; load 100-129, stale `.tmp-async` removed at 104; corrupt file **copied** to `.corrupt-<ts>` at 126-127; `MAX_MESSAGES` 2000 at store.ts:28 | compact; no `\n` (on-disk file confirmed); atomic (two tmp names); default mode (0644 on disk) | right |
| transcripts/*.jsonl | `appendFileSync(JSON.stringify(entry)+'\n')` store.ts:221 from `addEntry` manager.ts:6092; full read merges `{...byId.get(id), ...entry}` store.ts:289; tail cache `upsertRecent` store.ts:53-62, `syncTranscript` 246-278; >500 entries take a full read (229-230); `entryNearEnd` async, 1 MB tail, `"id":"<uuid>"` 303-315; `deleteTranscript` 317-320 | compact JSONL; append only, never rewritten; default mode | right |
| channels/*.jsonl | `appendFileSync` store.ts:334; migration append 363; `MAX_POSTS` 1000 at :25; `readPosts` 337-365 | compact JSONL, upsert like transcripts | right |
| super.json | `writeJson` superAgent.ts:1662-1666 (`${JSON.stringify(v)}\n` to `.tmp`, then rename); `write()` 191-214: super.json at **212**, issues.json at 213; `read()` 99-104 re-reads every call | compact + `\n` (on disk: yes); atomic; default mode | right |
| issues.json | the same `writeJson`; `legacyStamp` sha256 :77-78; an unreadable file is renamed to `.unreadable-<ts>` at 183 | compact + `\n`; atomic | right |
| queued-prompts.json | async write 175-182 (`writeFile(tmp, {mode: 0o600})`, `chmod 0600`, rename); sync flush 204-208; debounce 250 ms at :64; an unreadable file is renamed to `.corrupt-<ts>` at 88-89; load :75 | compact; **0600** (on disk: `-rw-------`); atomic. Hal's row leaves out "atomic", but it is implied | right |
| projects/<CODE>/notes.md, decisions.md | `writeAtomic` projectRefs.ts:547-551; heading regex :66 | Markdown; atomic; no cache (grep for cache/mtime/stat: none) | right |
| agents/<id>/soul.md | `writeFileSync` agentHome.ts:223 (create), 248 (edit) | in place, not atomic | right |
| agents/<id>/memory.md | tmp plus rename agentHome.ts:276-278 (and 420-421) | atomic | right |
| .prompt.json / .handoff.json | agentHome.ts:293 / 315, `${JSON.stringify(x)}\n` | compact + `\n`; in place | right |
| user.md / user.proposals.json | userProfile.ts:306-308 / 227-229, tmp plus rename | atomic; proposals compact + `\n` | right |
| walkthrough.json, .md, images | walkthroughs.ts:176 `JSON.stringify(w, null, 2)+'\n'`, 177, images at 108 | pretty + `\n`; in place | right |
| work/owners.json; work/merges.json | workOwners.ts:108-115 (only when dirty); work.ts:217-218 | pretty, **no** `\n`; atomic | right |
| browser-bridge.token; git-hooks/* | browserBridge.ts:269-274 (`mode 0o600` plus `chmod`); pushGuard.ts:266-273 (rewritten only when the content or mode changed) | 0600; hooks keep their mode | right |

Also checked:
- `RotatingFile` (stallLog.ts:89-113) and updater.log at 512 KB (updaterLog.ts:10).
- The manager row's "no file writes of its own": a grep of manager.ts for `writeFileSync`, `appendFileSync`, `renameSync`, `rmSync`, `copyFileSync` and `fsp.*` finds none; there is only `mkdirSync`.

**Against Rhea's P1-P8: no contradiction.**
- Rhea P7 cites superAgent.ts:210, which is the comment. The two writes are at 212-213, as Hal has it. This is a citation nit, not a contradiction.
- Hal adds what P1-P8 lack:
  - the shallow-merge rule for transcripts and channels;
  - the `.corrupt` and `.unreadable` aside paths;
  - which writes are not atomic: soul.md, `.prompt.json`, `.handoff.json`, walkthroughs, dream files;
  - the 0600 bridge token.

## 2. (f) Coupling: reproducibility

| Claim | Grep on 862e11e | Result | Mark |
|---|---|---|---|
| 41 Maps and Sets, declared 343-5852 | `grep -cE '^\s*(private \|readonly )+[a-zA-Z]+\s*(:[^=]+)?=\s*new (Map\|Set)\b' manager.ts` | 41 (first 343, last 5852). 57 `= new Map/Set` in all, including locals | right |
| manager 261, Mailbox 77, Channels 41, RefMentions 5 | `grep -o 'this\.store\.[a-zA-Z]*'` (occurrences, method calls included) | 261 / 77 / 41 / 5 | right |
| Rhea's Mailbox 64, Channels 38 | `grep -oE 'this\.store\.(agents\|projects\|messages\|conversations\|channels\|posts\|savePost)\b'` | 64 / 38. Rhea counted the shared collections only: Mailbox's gap is `settings` 6 + `flush` 4 + `save` 3; Channels' is `save` 2 + `deletePosts` 1 | both reproducible |
| Rhea's "about 103 `store.agents.*` uses" in the manager | `this\.store\.agents` or `store\.agents\.` | 121 either way | Rhea's figure does not reproduce |
| SuperStore 101 sites, 44 methods | `grep -o 'this\.superStore\.[a-zA-Z]*' manager.ts` | 101 occurrences on 100 lines; 44 distinct | right |
| `store.save()` 27, `hub.broadcast` 24 | `this\.store\.save()`, `this\.hub\.broadcast(` | 27, 24 | right |
| Mailbox 37 methods at 70 sites; `pending` 11, `stopped` 10; `Delivery` 13 callbacks | `this\.mailbox\.[a-zA-Z]*`; `pending\b`; the `Delivery` interface members | 70/37; 11 (12 with `pendingFor`); 10; 13 | right |
| Channels 23 methods at 28 sites; ProjectRefs 12 at 16 | `this\.channels\.*`, `this\.refs\.*` | 28/23; 16/12 | right |
| manager imports 51 modules | unique `from './...'` | 51 | right |
| "89 distinct manager members used by app.ts" | `\bmanager\.[a-zA-Z]+` unique | **78 members**. 89 counts chains such as `manager.store.agents` (`manager\.\w+(\.\w+)?`) | wrong (say 78, or name the pattern) |
| Manager-row citations: 339, 444, 445, 479, 563, 627, 629, 878, 890, 1268, 2161, 2754, 5101, 5203, 5344, 5353, 5401, 5520, 5778, 6060, 6065, 6090, 6092 | read with sed | each line is the code named | right |

**Is the cut order consistent with the coupling Hal describes?** Mostly yes. The order runs leaves, then the proxy front, then transcripts (7 sites), ProjectRefs (16 sites, no in-memory state), SuperStore (101 sites, no in-memory state), the comms core (about 100 calls, 16 callbacks and shared Store fields), and the runtime last. That follows his numbers. Three caveats:

1. **SuperStore before the comms core needs a constraint Hal does not state.** Its callers are the claims block, which Hal calls the most entangled and which stays in Node until the runtime moves. The claim methods rely on synchronous read-check-write: "Each method reads, checks and writes in one synchronous call, with no await, so two agents' calls can never interleave" (superAgent.ts:305-306).
   - A Rust SuperStore must expose each claim, review, release and move as **one command**, never as read-then-write over IPC. Otherwise two agents' claims can both win.
   - The synchronous loops in `claimTool`, `settleClaims`, `warnLapsing` and `issueFeed` become IPC round trips. So step 5 also needs a Node-side synchronous cache, which R2 plans, or must move with the claims code.
2. **"It agrees with Rhea's C1-C6 on the comms core" is not accurate.** Rhea's C5 calls the comms core "the natural first cut" and its host callbacks "the narrowest one in the file". Hal puts it 6th and names transcripts the narrowest cut. Hal's numbers support his position: 70 Mailbox sites, and `pending`/`stopped` read synchronously in hooks. The text should say it differs from C5, and why.
3. **Transcripts are the narrowest cut for the manager, but they have readers outside the Store.** RefMentions reads the folder directly (refMentions.ts:99-145), the archive copies a file by path (manager.ts:1268, agentArchive.ts), and storage sizes the folder. This is harmless while TS stays the single appender (PLAN R4). It matters if Rust ever becomes the appender, under Hal's own "one owner per file" rule.

## 3. Hal's four new findings

1. **SuperStore has no cache, 1.6 ms per call: confirmed.**
   - `read()` (superAgent.ts:99-104) runs `readFile()` (106-122) and, inside it, `readIssuesFile()` (171-184), parsing both files on every call. `issues()`, `issue()`, `issueByRef()` and `view()` all call it (289-301).
   - Measured on copies of today's files (533 KB + 366 KB, 66 issues, 300 calls): `issues()` 1.57 ms and `view()` 1.55 ms per call. Raw read plus parse of the two files: 1.41 ms.
   - Wording fix: 1.6 ms is the whole call, including the reconcile comparison and the legacy stamp. It is not a figure "before" them.
2. **Messages are 98% of state.json: confirmed.**
   - 5,108,328 bytes, of which `messages` is 5,010,556 (98.1%): 2,000 messages, at the `MAX_MESSAGES` cap.
   - conversations 1.3%, agents 0.5%. Stringify 4.3 ms here; Hal measured 4.6. No trailing newline.
3. **Per-prompt file reads have no cache: confirmed.**
   - The prompt context reads:
     - `soul.md` (`homes.readSoul`, manager.ts:2228; a hand edit is mirrored at 2229-2232);
     - memory (`readMemory` 2280, via `homes.memory`);
     - `user.md` (`readProfile` 2254, via `profile.entries`);
     - the notes and decisions indexes (`refsText` 717);
     - `.prompt.json` (`homes.seen` 2167).
   - A grep of projectRefs.ts, agentHome.ts and userProfile.ts for cache, mtime or `statSync` finds none.
   - Add: these paths also **write** `.prompt.json` in place (`setSeen` at 2171, 2276 and 2300) when a section changed.
4. **Transcripts are upsert logs with 7 manager call sites: confirmed.**
   - The merge is store.ts:289 and `upsertRecent` (53-62).
   - The call sites are `readEntries` at 495, 1207, 1601 and 2859; `deleteTranscript` at 1294; `entryNearEnd` at 1331; `appendEntry` at 6092.
   - The archive's path use at 1268 is outside the Store API.

## 4. Corrections Dee must apply to docs/rust-migration/PLAN.md

These are against the followup branch, 6e485f8.

1. **§2.3** still reads "From Rhea's section 3 (it fills Hal's missing (d))". Credit Hal's (d) now. Add the upsert rule: a later line with the same id is shallow-merged (store.ts:53-62, 289). R4's "streaming JSONL parse" must merge by id, not keep lines. Change the super.json-first citation from superAgent.ts:210 to 212-213.
2. **§2.5:** drop "Hal's own section will be folded in when it lands" and change "about 30 in-memory maps" to **41** (manager.ts:343-5852).
3. **§2.5 "Consequence"** says "R11's internal module order follows C5: comms core first, then issues". Hal's coupling puts the SuperStore (R11b) before the comms core (R11a), which needs a Store command API first. Reorder R11b before R11a, or state why the plan departs from (f).
4. **§7 (Hal's coupling row)** says (f) "recommends the same order as this plan". That is not true for R11's internal order (item 3), and Hal's claim of agreement with Rhea's C5 is also inaccurate. Reword.
5. **R2 and R11b:** add the claim-atomicity constraint (superAgent.ts:305-306). R2's in-memory issue store must stay synchronous. A Rust SuperStore must take each claim, review and release as one command, never read-then-write across IPC.
6. **R2:** "527 KB plus 349 KB" was a 16:53 snapshot; at 17:03 the files were 533 KB and 366 KB. Say "about 0.9 MB, growing with the issue count".
7. **Optional,** if the plan quotes counts: Mailbox 77 is all `this.store.*`, and 64 is the shared collections only. app.ts uses 78 manager members; 89 counts chains such as `manager.store.agents`.
