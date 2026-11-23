# ACH-88: the remote-access screens in the app

Part of ACH-84. These screens are built from the ACH-86 demo, which Kai passed at 2dd3f3a (his two
last notes are in 3b0828f). The user is away (ACH-D123), so no separate look approval was asked for. This
work changes web/ only. Hal builds the client connection (server/, shared/, electron/) on
feat/ACH-88-client-connection.

Branch `feat/ACH-88-remote-ui`, rebased onto Hal's feat/ACH-88-client-connection at 968b16e. It
follows his contract: docs/ACH-88-client-api.md and shared/machines.ts.

## What is built

- **Settings, "Remote" group** (between SuperAgent and PodCode, as in the demo). It has two
  sections, Remote access and Machines. Both are listed in Search settings.
- **Remote access** (`web/remote/RemoteAccessSettings.tsx`), this Mac as the host. It is wired to
  ACH-85's local routes (docs/ACH-85-remote-api.md) and polled while the page is open.
  - **Before you start:** Local Network permission, information only. There is no state, no probe
    and no gate here; the permission matters on the laptop.
  - **Access:** the switch, with one line per `state` and `error.code`. Try again sends
    `PATCH {}`; the errors that retry by themselves say so.
  - **Network:** the address comes from `addresses`, Tailscale first, with IPv4 and IPv6 and a hint
    saying whether each is encrypted. A LAN address gets the quiet "not encrypted" line. The port
    offers "Use N+1" when it is in use. A refused address (PATCH 400 `address-refused`) changes
    nothing, and the row names it.
  - **Paired devices:**
    - Create pairing link, only while listening (the server answers 409 otherwise);
    - the pairing dialog: the QR code from the local encoder (`web/remote/qr.ts`), the countdown,
      New link, the whole link and one labelled Copy;
    - the waiting link, with Cancel link;
    - each device with its last seen, its address and when it was paired, and Revoke with its
      confirm under the row.
- **Machines** (`web/remote/MachinesSettings.tsx`), this laptop as the client.
  - **Before you start:** the Local Network row (ACH-D124), read from `GET /api/remote/local-network`
    and checked again (`?fresh=1`) when the window gets focus back. Its state is shown in quiet words
    (ACH-D99), labelled for what the probe can tell:
    - `granted`: "Allowed";
    - `blocked`: "Not allowed yet", with "Answer the macOS prompt if it’s showing, or turn PodCode on
      in System Settings > Privacy & Security > Local Network." and the VPN line;
    - `unknown`: "Can’t check right now", with a quiet "PodCode couldn’t find your local network.
      Over Tailscale you can go ahead; on a local network, check that this Mac is on the same
      network as the other Mac." It does not gate.

    Open System Settings uses the desktop app's `podcodeDesktop.system.openLocalNetworkSettings()`,
    and falls back to the System Settings URL.
  - **Add a machine:** done in place, with `POST /api/machines` `{ link, name? }`. Step 1 pastes the
    link or scans it with the camera, and says where it points before using it. Step 2 names the
    machine; left empty, it keeps the other Mac's name. Add a machine, Continue and Connect wait
    only while the permission is "Not allowed yet". "Can’t check right now" does not gate: a
    Tailscale-only laptop has no LAN gateway to probe, yet connects. The add error codes come from the contract:
    `local-network-blocked` shows "Local network blocked", never "unreachable", and
    `pairing-refused` says to make a new link.
  - **Your machines:** the snapshot's `machines`, kept live by the `machines` event (no polling).
    Each state has its own fix: connected, connecting, unreachable (Reconnect), revoked, local
    network blocked (Open System Settings) and update needed (the other Mac's `server.version`
    against this build, with Check again). Rename works in place (`PATCH /api/machines/:id`, a
    local name), and Remove asks once under the row.
- **Sidebar, option A** (`web/sidebar/Sidebar.tsx`): one section per machine, titled with its
  name, holding the usual one-line agent rows (ACH-D66) for the agents tagged `machine`. When the
  machine is not connected, its rows dim and lose their time, and the title gets a quiet word such
  as "unreachable". A machine's agents and projects are left out of the local Agents, Projects and
  Files lists.
- **Remote pane:** the same AgentPane, Transcript and Composer, with no fork. The routes take the
  namespaced ids, and the server forwards them. The only difference is the composer's folder word,
  which names the Mac from `agent.machine`: "agent-comms-harness on Mac mini".
  - Its model picker reads that machine's lists (`machines[].models`), not this Mac's.
  - The agent's "..." menu leaves out Dream now, Agent settings and Remove, which that Mac refuses
    from here (403 `remote-not-allowed`). Stop and New session stay.
- **Primitives:** Row gets a description tone (warn and danger). Select gets option hints, a menu
  width and `disabled`.

## Screens

These are screenshots of the real app: a vite build with mocked API data, served through Chrome's
request interception, with nothing listening on 4320. Each screen has a dark and a light PNG at
2480x1680 (1240x840 at 2x).

| # | Screen | Dark | Light |
|---|---|---|---|
| 01 | Remote access off (`state: off`) | `01-host-off-dark.png` | `01-host-off-light.png` |
| 02 | On, Tailscale address and port (`listening`, `url`) | `02-host-on-dark.png` | `02-host-on-light.png` |
| 03 | The address list: Tailscale IPv4 and IPv6, LAN not encrypted | `03-host-address-dark.png` | `03-host-address-light.png` |
| 04 | A LAN address: the quiet "not encrypted" line | `04-host-on-lan-dark.png` | `04-host-on-lan-light.png` |
| 05 | Create pairing link: QR code, countdown, the whole link, one Copy | `05-host-pair-dark.png` | `05-host-pair-light.png` |
| 06 | An unused link with the dialog closed, with Cancel link | `06-host-pair-waiting-dark.png` | `06-host-pair-waiting-light.png` |
| 07 | Paired devices, with Revoke's confirm under the row | `07-host-devices-dark.png` | `07-host-devices-light.png` |
| 08 | Error: `no-private-address` | `08-host-error-address-dark.png` | `08-host-error-address-light.png` |
| 09 | Error: `address-not-on-machine` | `09-host-error-gone-dark.png` | `09-host-error-gone-light.png` |
| 10 | Error: `port-in-use`, with Use 4331 | `10-host-error-port-dark.png` | `10-host-error-port-light.png` |
| 11 | A refused address (PATCH 400), nothing changed | `11-host-error-refused-dark.png` | `11-host-error-refused-light.png` |
| 12 | Error: `listen-failed`, the server's message | `12-host-error-listen-dark.png` | `12-host-error-listen-light.png` |
| 13 | Machines: every state | `13-machines-dark.png` | `13-machines-light.png` |
| 14 | Local Network permission Not allowed yet: Add a machine waits | `14-machines-blocked-dark.png` | `14-machines-blocked-light.png` |
| 15 | Local Network permission Can’t check right now: Add a machine stays enabled | `15-machines-unknown-dark.png` | `15-machines-unknown-light.png` |
| 16 | Add a machine, step 1: the link pasted | `16-add-link-dark.png` | `16-add-link-light.png` |
| 17 | Add a machine while Not allowed yet: Continue waits | `17-add-link-blocked-dark.png` | `17-add-link-blocked-light.png` |
| 18 | Add a machine, step 2: name it | `18-add-name-dark.png` | `18-add-name-light.png` |
| 19 | Connect fails, "No route to host": Local network blocked | `19-add-local-network-dark.png` | `19-add-local-network-light.png` |
| 20 | Sidebar, option A: the Mac mini's section | `20-sidebar-dark.png` | `20-sidebar-light.png` |
| 21 | A local pane and a remote pane side by side | `21-pane-split-dark.png` | `21-pane-split-light.png` |
| 22 | The Mac mini unreachable: its section dims | `22-unreachable-dark.png` | `22-unreachable-light.png` |

The existing hints on New agent and SuperAgent are unchanged. The rules check below applies to the
surfaces this work adds: Settings, its dialogs, the machine sections and the composers.

## Rebuild and check

From the repo root, with node_modules, and Chrome headless on port 9388:

```
npx vite build --outDir /tmp/ach88-dist --emptyOutDir
node docs/demos/ACH-88/capture/shots.mjs /tmp/ach88-dist    # the 44 PNGs
node docs/demos/ACH-88/capture/check.mjs /tmp/ach88-dist    # the rules
```

`check.mjs` ports the ACH-86 demo's rules to the real app. It first breaks each rule and confirms
that it is caught (ALL-N16). It then runs every rule on all 22 screens, dark and light:
- no box, text or drop shadow;
- no single-sided coloured border;
- no shortcut hints (no `kbd`, no shortcut text);
- every sidebar agent row is one 30px line;
- the machine's state word is quiet;
- the LAN note is the quiet line;
- gating: on the laptop, Add a machine, Continue and Connect wait only while "Not allowed yet", and a
  line says why; "Allowed" and "Can’t check right now" let the user go on, with quiet lines; on the
  host, nothing waits for it, and Create pairing link follows listening only;
- no text is cut off in Settings or its dialogs;
- the QR code decodes, with Chrome's BarcodeDetector, to exactly the link; the link shows whole;
  there is one Copy;
- a remote pane is a local pane: both composers have the same elements and classes, and the remote
  folder word names the Mac.
