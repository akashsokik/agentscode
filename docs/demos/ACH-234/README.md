# ACH-234: a working mark or a time, never both (ACH-D193)

While an agent works, its row shows the mark only, with no ticking clock beside it. Once it stops, the
row shows the time only. That time is one unit (`compactAgo`: "now", "5m", "2h", "3d") in tabular
numerals. It sits in one fixed-width slot (`TIME_SLOT`, `web/panelList.ts`), so a mark coming and going,
or a time's digits changing, never shifts the row.

This reuses the sidebar rail rows' slot and `compactAgo`, which already worked this way (ACH-49). It
removes elements and adds none.

## Where a mark sat beside a time

| Place | Before | After |
|---|---|---|
| Sidebar agent card, `web/sidebar/Sidebar.tsx:189`, `:198` | mark + "11m" while working | the mark only; "11m" when idle |
| Home agent rows, `web/panes/HomePane.tsx:204`, `:206` | mark + "11m" | the mark only; "11m" when idle |
| Right panel, agent rows, `web/right/AgentOverview.tsx:114` | mark + "11m" | the mark only; the time when idle or failed |
| Transcript working row, `web/panes/Transcript.tsx:615` (LiveFoldTitle) | mark + "working for 11m 25s", ticking | the mark only, named "Working" for screen readers; "worked for 8s" once the turn settles |
| Comms list row, `web/panes/CommsPane.tsx:251` | "Working" mark + the last message's time | no time while working |
| Comms conversation bar, `web/panes/CommsPane.tsx:312` | "Working · started 3m ago by Dee" | "started by Dee" while working |
| Right panel, Comms list, `web/right/RightPanel.tsx:74` | "Working" mark + the time | no time while delivering |
| Channel thread card, `web/panes/ChannelPosts.tsx:215` | the working mark + "· 3m ago" | no time while someone works in it |
| Pull request list row, `web/prs/PullRequestsPane.tsx:190` | checks' loading mark + the updated time | no time while its checks run |
| Issues rows, `web/issues/IssueInbox.tsx:92`, `IssueBoard.tsx:292` | claimer · "1h 5m", growing | claimer · "1h" in the fixed slot (no working mark here; the time just never shifts the row) |

Already following the rule, left as they are:
- the sidebar rail rows (one slot: the mark or `compactAgo`);
- tabs (the mark, no time);
- the status bar's "N working" (no time);
- the usage footer, where the refresh mark takes the refresh icon's own slot.

The hover text and screen reader names keep "working for 2m": they are not shown in the row.

## Shots

The PNGs are in `png/`. The capture kit took them offscreen at 2x, against the real app, with agents seeded
(ALL-D20):
- Ada and Dee working;
- Bo done;
- Cy, Eve and Fay idle;
- Dee messaging Eve, so that conversation is at work;
- Ada messaging Fay, answered, so that conversation is idle.

| Shot | What it shows |
|---|---|
| `{before,after}-{dark,light}-agents.png` | the sidebar, the tabs (Fay idle, Ada working, Bo idle), Ada's working row and Bo's settled row |
| `{before,after}-{dark,light}-comms.png` | the Comms pane (one conversation working, one handled) and the right panel's Comms list |
| Crops | `-sidebar`, `-tabs`, `-transcript`, `-comms`, `-panel` |

Before is main at 47af325. For the shots only, each build's `index.html` got a short script, which is not
committed:
- It sets the page's clock 11 minutes ahead, so the times beside the marks read as minutes.
- It clicks the sidebar rows named in `?open=`. The app has no URL routes, and the agents' ids are made
  when the instance starts.

The kit's new `messages` seed (`scripts/capture-kit/instance.ts`) is part of this change: one agent's
message to another, optionally answered.
