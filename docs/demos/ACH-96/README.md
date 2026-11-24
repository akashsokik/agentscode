# ACH-96 S9.3: a Mac mini agent's live browser tab on this Mac (demo)

Part of ACH-84. Under ACH-D131 a paired Mac may view and drive its agents' live browser tabs from
here; under ACH-D140 only its agents' tabs come (never its SuperAgent's or its user's own), and
while you drive, the view says "Signed-in sessions on <machine> are visible here." This is the demo
for the user's OK; web/ is not changed until then. Design: docs/ACH-96-remote-browser.md (Dee's
dc5f9c3, with Hal's measurements at aecbd29, on feat/ACH-96-screencast-spike).

Branch `feat/ACH-96-demo`, from main a34a32c.

## The build

The user approved the demo as shown (ACH-D141; the driver line always names the Mac). It is built
on `feat/ACH-96-remote-live-browser-build`:

- **S9.1:** the `browser` capability and the tab list (`GET /api/browser/tabs`, the `browserTabs`
  feed event), without the SuperAgent's or the user's own tabs.
- **S9.2:** the stream and its input over `/ws/browser/:tabId` (server/browserStreams.ts), and the
  laptop's relay (`machines.attachBrowser`). Rules: docs/ACH-85-threat-model.md section 12.
- **S9.3:** next.patch in web/panes/BrowserPane.tsx, with web/remoteBrowser.ts fed by the feed's
  tab list and the tab's socket in place of the demo's `window.__remoteBrowser` hook.

The app's screenshots are in `app/`: the build's screens from a plain vite build of the branch. The
harness feeds them as the Mac mini does: the tab list on the feed, then the tab's state and a JPEG
frame on its `/ws/browser` socket. Take over goes out on that socket, and the Mac mini's answer
comes back before the pane shows that you drive. The same rules hold on them (`check.mjs`, with
each rule's break caught first).

Where the build differs from the demo:

1. **Screen 07, new: the Mac mini's own window** (its own agents, no paired Mac) while the M3
   laptop drives one of its agents' tabs. The driver bar reads "M3 laptop took over this tab", with Hand back. That Hand back ends
   remote control. The threat model asks for this (design doc section 4, rule 4), but next.patch did
   not draw it. It is the existing bar's text with no new part. The page area is empty in the
   capture because in the app the page is main's native view, which a plain browser does not draw.
2. **The tab's title** in its tab is the page's title ("Notes"), as this Mac's own tabs show it. The
   demo showed the host, "localhost:5173".
3. **Frames are drawn in the demo's `<img>`** (an object URL per frame), not the design doc's
   `<canvas>`.
4. **Driving is what the Mac mini says.** Take over sends a message and the bar changes when the
   Mac mini answers, so another Mac or the person at the mini may hold the tab instead. If so, the
   button stays Take over and a toast says who has it.
5. **Cmd keys are not sent** while you drive (the Mac mini drops them too). They stay with this
   Mac's shortcuts. A `<select>` menu does not show in the stream; its keys still work.
6. **"Slow link: a screenshot every 2 s"** keeps the approved words, but it shows only when the
   screencast goes quiet while the page changes, so the screenshots carry the page. A still page
   stays live. A slow link on its own just lowers the frame rate (frames wait for the viewers) and
   does not show it.

| # | Screen | Dark | Light |
|---|---|---|---|
| 01-06 | As the demo's screens below, from the build | `app/0N-*-dark.png` | `app/0N-*-light.png` |
| 07 | The Mac mini's own window while the M3 laptop drives Ada's tab | `app/07-host-window-dark.png` | `app/07-host-window-light.png` |

```
npx vite build --outDir /tmp/ach96-build-dist --emptyOutDir
node docs/demos/ACH-96/capture/shots.mjs /tmp/ach96-build-dist docs/demos/ACH-96/app   # 14 PNGs
node docs/demos/ACH-96/capture/check.mjs /tmp/ach96-build-dist                         # the rules, 7 screens
```

## How the demo is made

Screenshots of the real app, as in ACH-92 and ACH-98: `next.patch` is the proposed web/ change;
`capture/build.mjs` applies it to a34a32c in a temporary folder and runs a vite build; the harness
(`capture/app.mjs`) serves it with mocked data. The Mac mini tab's page is `capture/frame.html`,
rendered once to `capture/frame.png` (`capture/frame.mjs`) and fed as its frame, the way the S9.2
socket will feed frames (`window.__remoteBrowser`, web/remoteBrowser.ts).

## What changes, and what is reused

`BrowserPane` sends a paired Mac's agent tab to `RemoteBrowserPane`; this Mac's tabs are as before.
No new component: it is the same pane and parts.

| Part | Reused | For a paired Mac's tab |
| --- | --- | --- |
| `PaneFrame`, `HeaderButton`, `AddressBar` | as they are | Back, Forward, Reload and the address work only while you drive (the address is read-only while you watch). DevTools, the error count and Open in your browser are not offered: they stay on that Mac (design doc, "not exposed remotely"). |
| `DriverBar` | its dot, text and Take over / Hand back | It names the Mac ("Hal on Mac mini is using this tab"); Take over pauses the agent there exactly as here, with the existing words "You have this tab. Hal waits until you hand it back." It gains one quiet note at its end: the signed-in line while you drive (shown whole: the sentence before it gives way), or "Slow link: a screenshot every 2 s". |
| The still `<img>` the pane shows while a menu covers it | as it is | The frames, letterboxed (`object-contain`). |
| `Empty` | as it is | "Mac mini is unreachable" (the tab stays open there) and "Mac mini revoked this Mac" (pair again in Settings > Machines), in the machine's state (ACH-88). |

`web/remoteBrowser.ts` is a small store for that tab's state, its latest frame and how its pixels
arrive (`connecting`, `live`, `screenshots`): the S9.2 socket fills it.

## Screens

Each screen has a dark and a light PNG at 2480x1680 (1240x840 at 2x).

| # | Screen | Dark | Light |
|---|---|---|---|
| 01 | Watching: Hal on Mac mini is using its tab, streamed here; Take over | `01-view-dark.png` | `01-view-light.png` |
| 02 | Driving after Take over: Hal waits (the existing paused state), the signed-in line, Hand back; the address and Reload work | `02-take-over-dark.png` | `02-take-over-light.png` |
| 03 | A slow link: no frame for 2 s, so a screenshot every 2 s, said in quiet words | `03-screenshots-dark.png` | `03-screenshots-light.png` |
| 04 | The Mac mini unreachable: the tab stays open there and shows here again when it answers | `04-unreachable-dark.png` | `04-unreachable-light.png` |
| 05 | The Mac mini revoked this Mac: its tabs stop showing here | `05-revoked-dark.png` | `05-revoked-light.png` |
| 06 | Its SuperAgent opened a tab there: it never comes here (ACH-D140); only Hal's does | `06-super-absent-dark.png` | `06-super-absent-light.png` |

## Rebuild and check

From the repo root, with node_modules, and Chrome headless on port 9396 (or set `CDP_PORT`):

```
node docs/demos/ACH-96/capture/frame.mjs                        # frame.png
node docs/demos/ACH-96/capture/build.mjs /tmp/ach96-demo-dist
node docs/demos/ACH-96/capture/shots.mjs /tmp/ach96-demo-dist   # the 12 PNGs
node docs/demos/ACH-96/capture/check.mjs /tmp/ach96-demo-dist   # the rules
```

`check.mjs` first breaks each rule and confirms it is caught (ALL-N16), then runs every rule on the
six screens, dark and light: no shadows, no single-sided coloured border and no shortcut hints in
the pane; the driver bar is one quiet 28px line; the signed-in line shows whole, and only while you
drive; watching leaves the page alone and driving moves it; DevTools, errors and Open in your
browser stay on that Mac.
