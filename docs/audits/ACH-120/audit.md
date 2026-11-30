# ACH-120 audit: questions put to the user, 2026-11-23 to 2026-11-30

Built by `docs/audits/ACH-120/audit.mjs` from the agents' transcripts (read-only). This covers every SuperAgent `ask_user` call and every lead or agent `AskUserQuestion` call in the window: 62 asks. super.json holds 50 SuperAgent asks in the window (it keeps the newest 50; its oldest here is 2026-11-23T15:27 UTC); 50 match an ask_user call in the transcript, which also has the older ones.

Each is classified under ALL-D15:
- **Needed:**
  - action: an Autonomy ask-first step;
  - look: the one final OK on a finished look demo.
- **Avoidable**, to decide and then report in one line:
  - option: picking between options;
  - vague: clarifying vague feedback;
  - agent: a choice an agent raised;
  - design: an intermediate design step;
  - budget: budget or restart handling;
  - other: anything else, such as a manual step, which is a request rather than a question.

Host names, IP addresses, email addresses and the account name are redacted. The questions themselves are left out, since this repository is public; `audit.mjs --with-questions --out <file outside the repo>` adds them for a local copy.

## Counts

| | Asks | Share |
|---|---|---|
| Total | 62 | 100% |
| Needed | 15 | 24% |
| Avoidable | 47 | 76% |
| Refused by PodCode before the user saw them | 2 | 3% |

| Class | Kind | Asks | Share |
|---|---|---|---|
| action | needed | 7 | 11% |
| look | needed | 8 | 13% |
| option | avoidable | 20 | 32% |
| vague | avoidable | 7 | 11% |
| agent | avoidable | 2 | 3% |
| design | avoidable | 6 | 10% |
| budget | avoidable | 2 | 3% |
| other | avoidable | 10 | 16% |

| Asker | Asks | Needed | Avoidable |
|---|---|---|---|
| SuperAgent | 58 | 14 | 44 |
| Oz | 4 | 1 | 3 |

## Findings

- **Avoidable asks:** 47 of 62 (76%) under ALL-D15. The biggest classes:
  - option: 20
  - other: 10
  - vague: 7
- **Bursts:** 11 times, one asker asked again within 10 minutes. The worst was six remote-permission asks in 3 minutes on 2026-11-24, which ALL-D15 says to batch into one.
- **Needed actions:** 7 asks were Autonomy ask-first steps. 1 had no `for_action` (asked by Oz); it should go through the SuperAgent, which asks once with `for_action`.
- **Look OKs:** 8 asks were final OKs on a finished look. None carried a walkthrough id, because there was no field for one. The new `look_ok: { walkthrough_id }` field makes that explicit.
- **Leads:** 4 asks came from leads through `AskUserQuestion`. Under ALL-D15, leads bring decisions to the SuperAgent, not to the user.

## Every ask

| Date (UTC) | Asker | Class | Why |
|---|---|---|---|
| 2026-11-23 11:27 | SuperAgent | action | push to origin, an ask-first step, with for_action |
| 2026-11-23 11:28 | SuperAgent | option (avoidable) | whether a warning shows on the row; decide from the approved demo |
| 2026-11-23 11:37 | SuperAgent (refused) | vague (avoidable) | clarifying vague feedback that a change did not show; refused by PodCode as a repeat, never shown |
| 2026-11-23 11:37 | SuperAgent | vague (avoidable) | clarifying vague feedback that a change did not show; make the best reading and act |
| 2026-11-23 11:38 | SuperAgent | vague (avoidable) | whether they want it bolder: the feedback already said so |
| 2026-11-23 11:52 | SuperAgent | option (avoidable) | picking one of three Overview demos |
| 2026-11-23 12:08 | SuperAgent | option (avoidable) | how far to take a chosen style |
| 2026-11-23 15:07 | SuperAgent | design (avoidable) | adding an Issues tab to agent panels, an intermediate design step |
| 2026-11-23 15:27 | SuperAgent | look | final OK on the finished ACH-80 look, with a walkthrough |
| 2026-11-23 16:13 | SuperAgent | action | push to origin, with for_action |
| 2026-11-23 16:23 | SuperAgent | option (avoidable) | picking one of three composer footers |
| 2026-11-23 20:34 | SuperAgent | action | push to origin, with for_action |
| 2026-11-23 21:04 | SuperAgent | other (avoidable) | confirming which machine the mini is; check from the network, then say |
| 2026-11-23 21:08 | SuperAgent | other (avoidable) | a manual macOS switch only the user can turn on: a one-line request |
| 2026-11-23 21:36 | SuperAgent | design (avoidable) | a refinement to a rule the user already set |
| 2026-11-24 07:01 | SuperAgent | other (avoidable) | a manual macOS switch: a one-line request |
| 2026-11-24 07:24 | SuperAgent | budget (avoidable) | restarting while an agent is mid-turn; wait for idle (ALL-D1) |
| 2026-11-24 07:28 | SuperAgent | other (avoidable) | a manual Terminal step: a one-line request |
| 2026-11-24 07:30 | SuperAgent | other (avoidable) | a manual Terminal step: a one-line request |
| 2026-11-24 07:42 | SuperAgent | option (avoidable) | picking a way round a failed SSH setup |
| 2026-11-24 08:01 | SuperAgent | other (avoidable) | stopping an app on the mini: say you will, or ask once with the fix |
| 2026-11-24 08:31 | SuperAgent | other (avoidable) | the same app again, minutes later: a repeat ask |
| 2026-11-24 10:17 | SuperAgent | option (avoidable) | remote permission policy; 1 of 6 asks in 3 minutes (batch into one) |
| 2026-11-24 10:19 | SuperAgent | option (avoidable) | remote permission policy; 2 of 6 in a row |
| 2026-11-24 10:20 | SuperAgent | option (avoidable) | remote permission policy; 3 of 6 in a row |
| 2026-11-24 10:20 | SuperAgent | option (avoidable) | remote permission policy; 4 of 6 in a row |
| 2026-11-24 10:20 | SuperAgent | option (avoidable) | remote permission policy; 5 of 6 in a row |
| 2026-11-24 10:20 | SuperAgent | option (avoidable) | remote permission policy; 6 of 6 in a row |
| 2026-11-24 10:22 | SuperAgent | design (avoidable) | how @mentions tell same-named agents apart |
| 2026-11-24 11:41 | SuperAgent | other (avoidable) | asking whether the user stopped agents: the decision log says |
| 2026-11-24 12:16 | SuperAgent | look | final OK on the ACH-92 demo before building |
| 2026-11-24 12:19 | SuperAgent | option (avoidable) | picking one of the ACH-99 sidebar options |
| 2026-11-24 12:52 | SuperAgent | look | final OK on the ACH-98 demo, with one variant offered |
| 2026-11-24 13:33 | SuperAgent | other (avoidable) | rebooting the mini: a manual step, a one-line request |
| 2026-11-24 13:34 | SuperAgent | agent (avoidable) | what a stopped agent does next; leave it stopped and say so |
| 2026-11-24 13:44 | SuperAgent | option (avoidable) | which signing fix to use |
| 2026-11-24 13:49 | SuperAgent | other (avoidable) | asking ahead whether the user will run a script later |
| 2026-11-24 14:13 | SuperAgent | design (avoidable) | whether remote SuperAgent tabs show, an intermediate step |
| 2026-11-24 14:29 | SuperAgent | look | final OK on the ACH-96 demo before building |
| 2026-11-24 14:36 | SuperAgent | look | final OK on the ACH-109 change, with a walkthrough |
| 2026-11-24 15:27 | SuperAgent | look | a second look OK on ACH-96, for a new screen |
| 2026-11-24 17:06 | SuperAgent | agent (avoidable) | keeping limits an agent proposed |
| 2026-11-24 17:12 | SuperAgent | design (avoidable) | a wording change an agent listed |
| 2026-11-24 17:18 | SuperAgent | option (avoidable) | picking how agents get access for remote checks |
| 2026-11-25 07:26 | SuperAgent | look | final OK on the ACH-115 look |
| 2026-11-25 07:44 | SuperAgent | vague (avoidable) | clarifying what is wrong on the user's screen |
| 2026-11-25 07:56 | SuperAgent | option (avoidable) | picking a sidebar look option |
| 2026-11-25 08:01 | SuperAgent | action | push to origin, with for_action |
| 2026-11-25 08:58 | SuperAgent | option (avoidable) | a performance against look trade-off |
| 2026-11-25 20:46 | Oz | option (avoidable) | real screenshots or demo images; a lead asked the user directly |
| 2026-11-25 20:47 | SuperAgent | action | a temporary user in an outside account (Clerk), with for_action |
| 2026-11-25 21:00 | Oz (refused) | action | the same outside-account step, asked directly by a lead; it errored |
| 2026-11-26 09:43 | Oz | option (avoidable) | which contrast option ships, and as which PR; a lead asked directly |
| 2026-11-26 10:25 | SuperAgent | look | final OK on the ACH-118 look, with a walkthrough |
| 2026-11-26 12:06 | Oz | vague (avoidable) | clarifying vague feedback asking for a stronger look: make the best reading; a lead asked directly |
| 2026-11-26 12:11 | SuperAgent | budget (avoidable) | over the daily budget: work the user asked for runs on (ALL-D2) |
| 2026-11-28 12:43 | SuperAgent | action | push a branch and open a PR, with for_action |
| 2026-11-28 18:58 | SuperAgent | option (avoidable) | picking one of three redesign concepts |
| 2026-11-28 19:03 | SuperAgent | vague (avoidable) | what to start from after a rejection; make the best reading |
| 2026-11-28 23:26 | SuperAgent | design (avoidable) | which PodCode traits brain-dump takes, an intermediate step |
| 2026-11-29 11:31 | SuperAgent | option (avoidable) | picking a font |
| 2026-11-29 12:34 | SuperAgent | vague (avoidable) | clarifying what the user disliked |
