# ACH-113: "machine", not "Mac", in remote-access text (proposal)

ACH-D146: the user asked for more general wording, "machine" rather than "Mac". The user approved
every row, including 67 and 75 (ACH-D147), and all 84 are applied on `feat/ACH-113-wording`, rebased
on main 3e2815d (which has ACH-112). The line numbers below are from the proposal and have since
moved; each string is unique enough to find.

Scope: every user-facing string about paired computers in web/, server/ errors, shared/ and
electron/ on main f9f1e53, plus Hal's ACH-112 strings on `feat/ACH-112-remote-messaging` (3e2815d,
in Kai's review, not edited here). Line numbers are on those commits. Texts are shown as they read
on screen (`’` shows as ’).

Rules used:

- **This computer:** "this Mac" and "this laptop" become **"this machine"**.
- **The paired computer:** "the other Mac", "another Mac" and "that Mac" become **"the other machine"**,
  **"another machine"** and **"that machine"**. "your laptop" (the device that pairs) becomes
  **"another machine"** or **"the other machine"**.
- **Kept as is:**
  - Machine names, such as "Mac mini" or the device name "M3 laptop".
  - "macOS" wherever the step is genuinely macOS-only (Local Network permission, System Settings).
  - "device" for a paired device in Remote access.

| # | Where | Surface | Current text | Proposed text |
|---|---|---|---|---|
| 1 | web/remote/remoteText.ts:11 | Remote access, address help | Picked from this Mac’s network. Tailscale is encrypted and works wherever both Macs are signed in. | Picked from this machine’s network. Tailscale is encrypted and works wherever both machines are signed in. |
| 2 | web/remote/remoteText.ts:12 | Remote access, Local Network row | This Mac only receives connections; the permission matters on the Mac you connect from. | This machine only receives connections; the permission matters on the machine you connect from. |
| 3 | web/remote/remoteText.ts:13 | Machines, Local Network row (and 2 lines built on it, :114-116) | PodCode needs it to reach your other Mac on the network. | PodCode needs it to reach your other machine on the network. |
| 4 | web/remote/remoteText.ts:20 | Remote access status | Off. PodCode answers only on this Mac. | Off. PodCode answers only on this machine. |
| 5 | web/remote/remoteText.ts:21 | Remote access status | On. Paired devices reach this Mac at {url}. | On. Paired devices reach this machine at {url}. |
| 6 | web/remote/remoteText.ts:24 | Remote access status | On, but nothing can connect: this Mac has no Tailscale or LAN address. Trying again every 30 seconds. | On, but nothing can connect: this machine has no Tailscale or LAN address. Trying again every 30 seconds. |
| 7 | web/remote/remoteText.ts:25 | Remote access status | On, but nothing can connect: {address} is not on this Mac right now. Trying again every 30 seconds. | On, but nothing can connect: {address} is not on this machine right now. Trying again every 30 seconds. |
| 8 | web/remote/remoteText.ts:56 | Remote access, refused address | (…was refused:) it means every address on this Mac, public ones included | (…was refused:) it means every address on this machine, public ones included |
| 9 | web/remote/remoteText.ts:59 | Remote access, address row | No Tailscale or LAN address on this Mac. Start Tailscale here, or join your network. | No Tailscale or LAN address on this machine. Start Tailscale here, or join your network. |
| 10 | web/remote/remoteText.ts:70 | Remote access, port row | Your devices use this port. PodCode keeps localhost:4320 for this Mac. | Your devices use this port. PodCode keeps localhost:4320 for this machine. |
| 11 | web/remote/remoteText.ts:116 | Machines, Local Network row ("Can’t check right now") | …Over Tailscale you can go ahead; on a local network, check that this Mac is on the same network as the other Mac. | …Over Tailscale you can go ahead; on a local network, check that this machine is on the same network as the other machine. |
| 12 | web/remote/RemoteAccessSettings.tsx:121 | Remote access, Paired devices | Creating a pairing link waits until this Mac is listening again. | Creating a pairing link waits until this machine is listening again. |
| 13 | web/remote/RemoteAccessSettings.tsx:144 | Remote access, Revoke confirm | It disconnects at once, its terminals close, and it can’t reach this Mac again until you pair it with a new link. | It disconnects at once, its terminals close, and it can’t reach this machine again until you pair it with a new link. |
| 14 | web/remote/RemoteAccessSettings.tsx:148 | Remote access, no devices (on) | No devices yet. Pair your laptop to use this Mac’s agents from it. | No devices yet. Pair another machine to use this machine’s agents from it. |
| 15 | web/remote/RemoteAccessSettings.tsx:148 | Remote access, no devices (off) | No devices yet. Turn on access, then pair your laptop. | No devices yet. Turn on access, then pair another machine. |
| 16 | web/remote/RemoteAccessSettings.tsx:182 | Pairing code dialog | On your laptop, open PodCode, then Settings, Machines, **Add a machine**. Scan this code or paste the link. | On the other machine, open PodCode, then Settings, Machines, **Add a machine**. Scan this code or paste the link. |
| 17 | web/remote/MachinesSettings.tsx:94 | Machines, Add a machine (step 1) | Step 1 of 2. On the other Mac: Settings, Remote access, Create pairing link. | Step 1 of 2. On the other machine: Settings, Remote access, Create pairing link. |
| 18 | web/remote/MachinesSettings.tsx:105 | Machines, Add a machine | Hold the code up to this laptop’s camera. | Hold the code up to this machine’s camera. |
| 19 | web/remote/MachinesSettings.tsx:120 | Machines, Add a machine, Name | How it shows in your sidebar. Left empty, it keeps the other Mac’s name. | How it shows in your sidebar. Left empty, it keeps the other machine’s name. |
| 20 | web/remote/MachinesSettings.tsx:124 | Machines, Add a machine, Address (Tailscale) | From the link. Tailscale: encrypted, and it works wherever both Macs are signed in. | From the link. Tailscale: encrypted, and it works wherever both machines are signed in. |
| 21 | web/remote/MachinesSettings.tsx:137 | Machines, Add a machine (blocked) | Nothing is wrong with the other Mac. Connect waits for Local Network permission, above. | Nothing is wrong with the other machine. Connect waits for Local Network permission, above. |
| 22 | web/remote/MachinesSettings.tsx:137 | Machines, Add a machine | Connecting uses the link up. This laptop keeps its own key, which the other Mac can revoke. | Connecting uses the link up. This machine keeps its own key, which the other machine can revoke. |
| 23 | web/remote/MachinesSettings.tsx:187 | Machines, Remove confirm | This laptop forgets it and its key. Its agents keep running there. To revoke this laptop there too, use that Mac’s Remote access. | This machine forgets it and its key. Its agents keep running there. To revoke this machine there too, use that machine’s Remote access. |
| 24 | web/remote/MachinesSettings.tsx:192 | Machines, empty list | No machines yet. Add your always-on Mac to use its agents here. | No machines yet. Add an always-on machine to use its agents here. |
| 25 | web/remote/MachinesSettings.tsx:225 | Scan the pairing code dialog | Hold the other Mac’s code up to the camera. | Hold the other machine’s code up to the camera. |
| 26 | web/remote/machines.ts:40 | Machines row status (update needed) | Update needed · it runs PodCode {version}, this laptop {version}. Update the older one, then check again. | Update needed · it runs PodCode {version}, this machine {version}. Update the older one, then check again. |
| 27 | web/remote/machines.ts:55 | Add a machine, pasted link | This is not a PodCode pairing link. Copy it again from the other Mac. | This is not a PodCode pairing link. Copy it again from the other machine. |
| 28 | web/remote/machines.ts:57 | Add a machine, pasted link | This link points at {host}, which is not a Tailscale or private address. Pick another address on the other Mac. | This link points at {host}, which is not a Tailscale or private address. Pick another address on the other machine. |
| 29 | web/remote/machines.ts:65 | Add a machine, error | The link was used, expired or replaced. Make a new one on the other Mac. | The link was used, expired or replaced. Make a new one on the other machine. |
| 30 | web/remote/machines.ts:66 | Add a machine, error | No answer at that address. Check that PodCode is open on the other Mac and that both are on the same network or tailnet. | No answer at that address. Check that PodCode is open on the other machine and that both are on the same network or tailnet. |
| 31 | web/remote/machines.ts:85 | Sidebar Machines row tooltip (revoked) | {Mac mini} no longer accepts this Mac | {Mac mini} no longer accepts this machine |
| 32 | web/settingsSections.ts:75 | Settings, Remote access description | Use this Mac’s agents from your other Macs, over Tailscale or a private network. Nothing is opened to the internet. Off until you turn it on. | Use this machine’s agents from your other machines, over Tailscale or a private network. Nothing is opened to the internet. Off until you turn it on. |
| 33 | web/settingsSections.ts:76 | Settings, Machines description | Other Macs whose agents you use here. Their agents keep running there when this laptop sleeps or closes. | Other machines whose agents you use here. Their agents keep running there when this machine sleeps or closes. |
| 34 | web/settingsIndex.ts:50 | Settings search result | This Mac only receives connections; it matters on the Mac you connect from | This machine only receives connections; it matters on the machine you connect from |
| 35 | web/settingsIndex.ts:55 | Settings search result | PodCode needs it to reach your other Mac on the network | PodCode needs it to reach your other machine on the network |
| 36 | web/settingsIndex.ts:56 | Settings search result | Other Macs whose agents you use here | Other machines whose agents you use here |
| 37 | web/dialogs/NewAgentDialog.tsx:160 | New agent, Machine row | Where it runs. The projects, engines and models below are that Mac's. | Where it runs. The projects, engines and models below are that machine's. |
| 38 | web/dialogs/NewAgentDialog.tsx:167 | New agent, Machine picker option | This Mac | This machine |
| 39 | web/dreams.ts:240 | Dreaming stats, another machine's agent | Agents with dreaming off are counted on each Mac separately, so this agent on another Mac has no baseline here. | Agents with dreaming off are counted on each machine separately, so this agent on another machine has no baseline here. |
| 40 | web/work/workData.ts:59 | Work view, a machine's project | That Mac no longer has this project. | That machine no longer has this project. |
| 41 | web/panes/BrowserPane.tsx:208 | Browser, paired tab, revoked (ACH-96) | {Mac mini} revoked this Mac | {Mac mini} revoked this machine |
| 42 | web/panes/BrowserPane.tsx:212 | Browser, paired tab, unreachable (ACH-96) | The tab stays open there. It shows here again when that Mac answers. | The tab stays open there. It shows here again when that machine answers. |
| 43 | web/panes/BrowserPane.tsx:232 | Browser, paired tab: the name when the machine is gone ("Connecting to …", "Hal on …", "Signed-in sessions on … are visible here.") | that Mac | that machine |
| 44 | web/panes/BrowserPane.tsx:101 | Browser, the host window's driver bar (ACH-96, ACH-D144) | {M3 laptop} took over this tab | No change: "M3 laptop" is the device's own name |
| 45 | server/remoteServer.ts:227 | Pairing refused (shown on the pairing machine) | That pairing link was used, expired or replaced. Make a new one on the Mac you are pairing with. | That pairing link was used, expired or replaced. Make a new one on the machine you are pairing with. |
| 46 | server/remoteServer.ts:262, :283, :314 | Error: a field a paired machine may not change | Not accepted from a paired Mac: {fields}. | Not accepted from a paired machine: {fields}. |
| 47 | server/remoteServer.ts:268 | Error: SuperAgent settings | The SuperAgent's {fields} can only be changed on its own Mac. | The SuperAgent's {fields} can only be changed on its own machine. |
| 48 | server/remoteServer.ts:330 | Error: remove the SuperAgent | The SuperAgent can only be removed on its own Mac. | The SuperAgent can only be removed on its own machine. |
| 49 | server/remoteServer.ts:359 | Error: SuperAgent memory | The SuperAgent’s memory, dreams and soul are kept on its own Mac. | The SuperAgent’s memory, dreams and soul are kept on its own machine. |
| 50 | server/remoteServer.ts:375 | Error: PR detail | Only the pull requests of the projects’ own repositories can be read from a paired Mac. | Only the pull requests of the projects’ own repositories can be read from a paired machine. |
| 51 | server/machines.ts:503 | Machine state (revoked), shown in Machines and its tooltip | {name} no longer accepts this Mac (it was removed there). Pair again with a new link. | {name} no longer accepts this machine (it was removed there). Pair again with a new link. |
| 52 | server/machines.ts:768 | Add a machine, error | That is not a PodCode pairing link. Copy it again from the other Mac's Settings > Remote access. | That is not a PodCode pairing link. Copy it again from the other machine's Settings > Remote access. |
| 53 | server/machines.ts:787 | Add a machine, error | That pairing link was used, expired or replaced. Make a new one on the other Mac. | That pairing link was used, expired or replaced. Make a new one on the other machine. |
| 54 | server/machines.ts:789 | Add a machine, error | The other Mac has too many paired devices. Remove one there first. | The other machine has too many paired devices. Remove one there first. |
| 55 | server/machines.ts:791 | Add a machine, error | The other Mac answered {status}. Is it running PodCode with remote access on? | The other machine answered {status}. Is it running PodCode with remote access on? |
| 56 | server/machines.ts:1033 | Error: an older PodCode there | {name} runs an older PodCode that cannot do this from another Mac. Update PodCode there. | {name} runs an older PodCode that cannot do this from another machine. Update PodCode there. |
| 57 | server/machines.ts:1038 | Error: revoked | {name} no longer accepts this Mac. | {name} no longer accepts this machine. |
| 58 | server/machines.ts:1080 | Error: revoked | The other Mac refused this device. | The other machine refused this device. |
| 59 | server/machines.ts:1210, :1223 | Browser and stream close reasons (ACH-96) | That Mac is not reachable. | That machine is not reachable. |
| 60 | server/machines.ts:1245 | Browser stream close reasons (ACH-96) | That tab does not show on other Macs. / Too many views of that Mac’s tabs are open. / That Mac’s browser is not running. | That tab does not show on other machines. / Too many views of that machine’s tabs are open. / That machine’s browser is not running. |
| 61 | server/machines.ts:1253 | Browser stream close reason (ACH-96) | That Mac closed the tab’s stream. | That machine closed the tab’s stream. |
| 62 | server/browserStreams.ts:142 | Browser stream refusal (ACH-96) | The browser needs the PodCode desktop app on that Mac. | The browser needs the PodCode desktop app on that machine. |
| 63 | server/browserStreams.ts:146 | Browser stream refusal (ACH-96) | Only agents’ tabs show on other Macs. | Only agents’ tabs show on other machines. |
| 64 | server/browserStreams.ts:147 | Browser stream refusal (ACH-96) | The SuperAgent’s tabs stay on its own Mac. | The SuperAgent’s tabs stay on its own machine. |
| 65 | server/browserStreams.ts:157 | Browser stream refusal (ACH-96) | Too many views of that Mac’s tabs are open here. Close one first. | Too many views of that machine’s tabs are open here. Close one first. |
| 66 | server/browserStreams.ts:300 | Browser, Take over refused (toast, ACH-96) | Another Mac has this tab now. It goes back to its agent when they hand it back. | Another machine has this tab now. It goes back to its agent when they hand it back. |
| 67 | server/browserStreams.ts:300 | Browser, Take over refused (toast, ACH-96) | Someone at that Mac has this tab now. Wait for them to hand it back. | Someone on that machine has this tab now. Wait for them to hand it back. |
| 68 | server/remoteControl.ts:37 | Remote access, address error | {address} is not an address of this Mac right now. | {address} is not an address of this machine right now. |
| 69 | server/remoteControl.ts:138 | Remote access, address error | This Mac has no Tailscale address. Start Tailscale, or choose one of its LAN addresses. | This machine has no Tailscale address. Start Tailscale, or choose one of its LAN addresses. |
| 70 | server/remoteControl.ts:139 | Remote access, address error | This Mac has no Tailscale or private LAN address. Start Tailscale, or join a private network. | This machine has no Tailscale or private LAN address. Start Tailscale, or join a private network. |
| 71 | server/remoteControl.ts:146 | Remote access, address error | {address} is not an address of this Mac right now. Is Tailscale running? | {address} is not an address of this machine right now. Is Tailscale running? |
| 72 | electron/browser.ts:616 | Browser stream refusal, in main (ACH-96) | Only agents’ tabs show on other Macs. | Only agents’ tabs show on other machines. |
| 73 | electron/browser.ts:701 | Browser, file chooser refused (toast, ACH-96) | Choosing a file does not work from another Mac. Use that Mac, or hand back and ask the agent. | Choosing a file does not work from another machine. Use that machine, or hand back and ask the agent. |
| 74 | electron/browser.ts:725 | Browser, Take over refused (ACH-96) | Someone at that Mac has this tab now. Wait for them to hand it back. | Someone on that machine has this tab now. Wait for them to hand it back. |
| 75 | shared/autonomy.ts:111 | Settings, Autonomy (push guard). Not about pairing; listed because D146 is general | Agents' ordinary force-pushes and deletes of pushed history are refused on this Mac (…) | Agents' ordinary force-pushes and deletes of pushed history are refused on this machine (…) |
| 76 | server/comms/mailbox.ts:300 (ACH-112) | Error to an agent: messaging first | An agent on another Mac can be answered from here, not messaged first. | An agent on another machine can be answered from here, not messaged first. |
| 77 | server/comms/mailbox.ts:428 (ACH-112) | Message status: not delivered | The other Mac could not deliver it. | The other machine could not deliver it. |
| 78 | server/comms/mailbox.ts:439 (ACH-112) | Message status: machine removed | The other Mac was removed. | The other machine was removed. |
| 79 | server/machines.ts:797 (ACH-112) | Error: an older PodCode there | {name} runs an older PodCode whose agents cannot take messages from another Mac. Update PodCode there. | {name} runs an older PodCode whose agents cannot take messages from another machine. Update PodCode there. |
| 80 | server/machines.ts:828, :857 (ACH-112) | Error: revoked | The other Mac refused this device. | The other machine refused this device. |
| 81 | server/manager.ts:2367 (ACH-112) | Error to an agent: the name when the machine has none | the other Mac | the other machine |
| 82 | server/manager.ts:2368 (ACH-112) | Error to an agent: the SuperAgent there | {name} is {machine}'s SuperAgent; it takes messages only from agents on its own Mac. | {name} is {machine}'s SuperAgent; it takes messages only from agents on its own machine. |
| 83 | server/manager.ts:3607 (ACH-112) | Error: delivery failed | The other Mac could not take that. | The other machine could not take that. |
| 84 | server/remoteServer.ts:420 (ACH-112) | Error: SuperAgent messages | The SuperAgent takes messages only from agents on its own Mac. | The SuperAgent takes messages only from agents on its own machine. |

## Kept as is

- **macOS-only setup steps:**
  - `LOCAL_NETWORK_BLOCKED` (web/remote/remoteText.ts:15): "macOS is blocking PodCode from your local network. Turn it on in System Settings > Privacy & Security > Local Network."
  - The prompt line at :115: "Answer the macOS prompt…".
  - The tooltip word at web/remote/machines.ts:86: "is blocked by macOS Local Network".
- **Names:**
  - Machine names in every sentence (`friendlyMachineName`, "Mac mini").
  - Device names ("M3 laptop", row 44).
  - The ACH-98 name suffix ("Ada · Mac mini").
- **Not shown to users:**
  - Search keywords in web/settingsIndex.ts (`'remote mac mini …'`, `'… laptop'`).
  - `IS_MAC` platform detection (web/platform.ts:2).
  - Comments.
  - The reasons in `LOCAL_ONLY_ROUTES` (server/remoteRoutes.ts:110, :120, :130: "pairs with another Mac", "probes this Mac's Local Network permission", "scripts on this Mac"). Those are developer notes the route tests read. The build can reword them for consistency; it is not required.

## For the build, after the user's OK

- ACH-112's rows (76-84) go in on that branch, or in a follow-up once it merges, since it is in Kai's review.
- Tests quote some of these strings and their test names use the words. Update these with the build, keeping each test's intent:
  - agentName, browserStreams, machines, mentionMachines, pairingLinks;
  - remoteAddress, remoteArchive, remoteBrowser*, remoteCreate*, remoteMemoryUi;
  - remoteParityUi, remotePrsUsage, remoteRoutes, remoteServer, remoteSuperMemory;
  - remoteUi, sidebarSections.
- Docs and demo READMEs are not part of this list.
