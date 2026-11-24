# ACH-85 threat model: remote access to PodCode's server

Part of ACH-84. Decisions: ACH-D121 (groundwork: opt-in private-network listen, pairing, per-device
tokens, off by default) and ACH-D122 (the laptop uses the Mac mini's agents like local ones). The
model follows Orca's Remote Server: the pairing link works like a password, each client gets its own
revocable token, and the port is never public.

## What changes

PodCode's server listens on `127.0.0.1:4320`. That listener, its loopback Host check
(`isLocalHost`, server/app.ts) and its user key (server/userAuth.ts) stay exactly as they are.

ACH-85 adds a second, separate listener:

- It is off by default. The user turns it on in Settings > Remote access, on the Mac mini itself.
- It binds one chosen address: a Tailscale address (100.64.0.0/10 or fd7a:115c:a1e0::/48) or a
  private LAN address (RFC 1918). It never binds a wildcard, loopback or public address.
- It has its own Express app and its own WebSocket handling. It never mounts the local app, so the
  local app's Host-based trust ("Host is localhost, so the caller is on this Mac") can never be
  reached from the network. A tailnet peer can send `Host: localhost`; on the remote listener that
  is simply a wrong Host.
- Every request on it needs a device token, except the one pairing route, which needs a pairing
  code instead.

## Assets

| Asset | Why it matters |
| --- | --- |
| A shell on the Mac mini | The remote API includes terminals (PTYs). A device token is therefore a login shell as the user. Everything else is secondary to this. |
| The agents and what they can do | Agents run with the user's engine logins, git credentials and files. Sending a message, approving a tool call or stopping an agent acts as the user. |
| Source code, worktrees, diffs, transcripts | Read through Changes, Work, files and transcripts. |
| `user.md`, the SuperAgent's state and settings, issues | Local only: the remote snapshot and feed leave out the profile, the `super` state (asks, issues, routines, log) and every `super*` setting, and the issue-link routes are local only. |
| Notes and decisions | Readable remotely. Personal, not secret. |
| Device tokens | Each one is the shell above, until revoked. |
| Pairing codes | Each one becomes a device token once redeemed. |
| The local user key (`x-podcode-user`) and the browser-bridge token | They guard the local listener. They must never be accepted on, or reachable from, the remote listener. |
| Signed-in web sessions in the browser tabs | Shared by every PodCode browser tab. A device watching an agent's tab sees them, and one that took it over acts as them (section 12, ACH-D131). |

## Attackers

### 1. A peer on the tailnet or the LAN

Another device on the same tailnet (a shared node, a compromised phone) or the same LAN (a cafe,
an office, a guest Wi-Fi). It can reach the port and send anything.

Mitigations:

- No token, no access. Every HTTP request and every WebSocket upgrade is checked, and the check runs
  on every request, not once per connection, so a revoke also stops a kept-alive connection.
- Tokens are 256-bit random secrets. Brute force is not a practical attack, so there is no lockout
  that a peer could use to lock the user out.
- Pairing codes are 256-bit random, single use, expire after 10 minutes, and only one is active at
  a time. A new code replaces the previous unused one.
- The pairing route is rate-limited per peer address (from the socket, never from
  `X-Forwarded-For`) and globally.
- A route list decides what the remote listener serves, and it denies by default. A route that is
  not on the remote list is not registered on the remote app at all, so it answers 404 even with a
  valid token. A test walks every route of the local app and fails if one is not classified.
- Admin actions are local-only: remote-access settings, pairing codes, the device list and revoke.
  A paired device can never create a pairing code, so it can never pair another device.
- As built in ACH-85, a device could change an agent's model, effort and service tier, and
  nothing else. The user has since widened this to full parity with a local agent (ACH-D128,
  ACH-D129): sections 7 to 9 say what a device can do now and what it still cannot.
- Terminals are shared: a device sees and can type into the user's own shells on the Mac mini, not
  only the ones it opened. This adds nothing to what a token already grants (a shell), but the user
  should know it.
- Accepted: `POST /api/remote/prove` answers 200 for a device id this PodCode has and 404 for one it
  doesn't, so a paired device can test whether a device id exists. That is negligible: device ids
  are 64-bit random, and the asking device is already the user's.
- **Plain LAN has no transport encryption.** PodCode does not add TLS. On Tailscale the traffic is
  inside WireGuard. On a LAN address a peer who can sniff the network (anyone with the Wi-Fi
  password on WPA2-Personal, a hostile switch) can read the bearer token and the whole session. The
  address list marks LAN addresses as unencrypted so the Settings UI can warn, and Tailscale is the
  recommended choice. TLS for LAN is out of scope for ACH-85.

### 2. A web page: DNS rebinding, CSRF, cross-site WebSocket

A page the user opens in any browser on a tailnet or LAN device tries to drive the API.

Mitigations:

- The token travels in the `Authorization` header (HTTP) or the WebSocket subprotocol, never in a
  cookie and never in the query string. A browser never attaches it on its own, so there is no
  ambient credential for CSRF to ride on.
- Host check: the remote listener answers only when `Host` is exactly its own `address:port`. A
  rebinding page at `evil.example` sends `Host: evil.example` and is refused before auth.
- Origin check: no Origin (Node, Electron main, curl) is allowed; a browser Origin must be exactly
  the listener's own `http://address:port`. Any other page is refused, on HTTP and on the WebSocket
  upgrade, where browsers apply no CORS of their own.
- No CORS headers are ever sent, so a browser blocks any cross-origin request that needs a custom
  header.
- The pairing code is posted in a JSON body. The pairing link carries it after a `#`, so pasting
  the link into a browser never sends it to a server or into a log.

### 3. A stolen token

The token leaks from the laptop's disk, a backup, a shell history, a log or a screenshot.

Mitigations:

- PodCode never prints, logs or returns a token after the pairing response. Pairing codes are never
  logged either (unlike the local sign-in link print in server/index.ts, which this work does not
  copy). Starting remote access logs the address and port only.
- The Mac mini stores only a SHA-256 hash of each token's secret, in `remote.json` (mode 0600). A
  copy of the data folder does not contain usable tokens. Tokens are compared in constant time.
- Each device has its own token, so revoking one does not touch the others. The device list shows
  last-seen time and address, so an unknown use stands out.
- Revoke takes effect at once: the device's event feed and terminal sockets are closed, its HTTP
  connections are destroyed, and the terminals it opened are ended.
- Accepted: revoke does not undo a request that already passed `access.verify`. Its handler can
  still finish its work (a message sent, say), while its socket is destroyed, so the reply may never
  arrive. Every later request from that device fails.
- On the laptop (ACH-88), the token is a secret of the same class as the browser-bridge token. Keep
  it out of any auto-approved read root for agents (ALL-N14), and keep it out of the renderer: the
  desktop app's main process can add the header to requests itself (ALL-N12 shows
  `onBeforeSendHeaders` reaches fetch, images and the WebSocket upgrade), or the laptop's server
  can call the Mac mini on the page's behalf.

### 4. A lost laptop

Mitigations:

- Revoke the laptop's device on the Mac mini (Settings > Remote access). Its sockets close and its
  terminals end immediately.
- Turning remote access off closes the listener and every remote connection.
- Pairing a replacement laptop needs a new code, which only the Mac mini's own window can create.

### 5. Local processes on the Mac mini, including PodCode's own agents

Agents run as the same OS user as PodCode.

- The pairing code exists only in memory and in the local Settings response. It is never written to
  disk, so an agent cannot read a pending code.
- The local admin routes sit behind the existing user key, which agents do not hold.
- **Known limit:** an agent that can write files as the user can edit `remote.json`: turn remote
  access on and add a device hash it knows. The file is read only at startup, so this takes effect
  after the next restart, and the device would show in the device list. This is the same class of
  limit as the browser-bridge token file (ALL-N14): PodCode's protection against its own agents
  rests on agents not touching `~/.podcode`. Do not put the data folder inside any auto-approved
  write root. A stronger fix (keeping the device list under a key in the macOS Keychain held by the
  desktop app) is out of scope for ACH-85.

### 6. Local processes on the laptop, and the LAN relay (ACH-89)

In the desktop app, the laptop's LAN connections to a paired machine go through a relay the app's
main process opens on 127.0.0.1 (docs/ACH-88-client-api.md).

- **The risk without a guard:** a loopback port on its own is open to every process on the laptop.
  Any of them could connect and get a raw TCP path to that one paired `host:port`, on PodCode's
  Local Network grant. That includes a process macOS has denied Local Network, such as an agent's
  CLI the user never allowed. The device token would still guard PodCode on the other Mac, but the
  raw path itself is the leak.
- **Closed by a per-relay secret:**
  - When main opens a relay, it makes 32 random bytes and gives them to the server with the port,
    over parentPort only. They are never logged or written anywhere.
  - Every connection to the relay must start with exactly those bytes within 2 s. Main compares
    them in constant time and only then dials the machine; it strips the secret and relays the rest.
  - A wrong secret, no secret or a slow sender is dropped before main dials anything. Each relay
  has its own secret.
- **Residual risk:** what is left is a process that can read the server's memory or its parentPort
  messages. That process runs as the user and already has everything the server has.
- **The window is small in any case:**
  - a relay closes after 60 s with no open connection, or 15 s for a pairing relay;
  - it closes at once on remove, revoke or a change of address;
  - every new connection is checked again against the machine list.
- **What it can reach:** only an address that passes the bind-address rules below, so never a
  public address or this Mac's own loopback server.
- **Its port** is never logged.

### 7. A paired device creates and deletes agents, and adds projects (ACH-92, ACH-D127, ACH-D128, ACH-D129)

The user decided that a paired Mac may create and delete agents on this Mac and add a project here,
so the other Mac's agents work exactly like local ones (ACH-D128). This widens what a device token
can do. A token was already a shell (terminals), so this adds no new power over the Mac. It does
make the agent side reachable without the terminal:

- **Creating an agent: full parity with a local create (ACH-D129).**
  - A device may set every field the local New agent dialog sets: autonomy (including `full`,
    which bypasses permission prompts), role, instructions, the user's MCP servers (`useMcp`), its
    own worktree and branch, and a first task. The user accepted that a misused device token can
    create an agent in bypass mode.
  - The body must be exactly fields of a local create (`REMOTE_CREATE_FIELDS`, kept equal to
    `CreateAgentRequest` by its type). Any other key, `__proto__` and `constructor` included, is
    403 before anything is made.
  - The local checks still apply: its projects must already exist here (or none, for all of them),
    a worktree only in a git project, never the SuperAgent's role.
- **Deleting an agent:** every worktree option a local remove has: `keep` (the default), `remove`
  (stops at uncommitted changes, as locally) and `discard`, which throws them away. The other Mac
  shows the same confirm as this one. The SuperAgent cannot be removed from another Mac (403).
- **Adding a project:**
  - The folder must already exist. PodCode never creates one from a remote request (`create` is
    403; creating folders is ACH-93).
  - Its real path, symlinks resolved, must be inside this Mac user's home, below the home itself and
    not hidden. That keeps out `~/.ssh`, `~/.podcode` and every dot folder, `~/Library` (in any
    letter case), PodCode's data folder wherever it is, and everything outside the home
    (`/System`, `/Library`, `/private`, other users).
  - An agent given that project can work in it, which is what the user asked for.
- **The folder picker:** lists folder names and paths only, never files, under the same real-path
  rules, at most 500 at a time. It tells the device which folders exist in the home, which a
  terminal would also tell it.
- **Accepted:** a stolen token can now create agents with any autonomy, the user's MCP servers and
  a first task, which run with this Mac's engine logins and spend on them. Revoking the device ends
  its access at once (section 3). Agents it already created stay until someone removes them on this
  Mac or from another paired Mac; revoking does not remove them.
- **Changing an existing agent** is section 9 (ACH-93).

### 8. A paired device reads and edits an agent's memory, dreams and soul (ACH-100, ACH-D130)

The user decided that a paired Mac may read and edit a host agent's memory, dreams and soul
proposal, as for a local agent. A device token can now:

- read what an agent remembered, edit or forget an entry;
- see its dreams (what changed in memory and why, its diary), start one with Dream now (which
  spends on this Mac's engine login) and undo one;
- accept or reject a soul proposal, which rewrites soul.md (instructions it could already set under
  ACH-D129).

**Where it stops:** the SuperAgent's memory, dreams and soul stay on this Mac: each of these
routes is 403 `super-not-allowed` for it, and its `memory`, `dream` and `soulProposal` events never
reach a remote socket (`SUPER_LOCAL_ROUTES`, server/remoteServer.ts). user.md stays on this Mac (ACH-85). A dream's `profile` ops, what it learned
about the user, are removed from every dream a device gets (list, undo answer, feed event), and
`/api/profile*` and `GET /api/dream-stats` stay local only. Undoing a dream from another Mac still
undoes its user.md changes here, as a local undo does; the device just never sees them.

**Accepted:** a stolen token can read and rewrite agents' memory and souls, and through an undo
remove what a dream added to user.md. Revoking the device ends that at once (section 3); what it
already changed stays (an accepted soul proposal keeps a backup of the old soul.md in the agent's
history).

### 9. A paired device changes agents and projects, cleans up and refreshes models (ACH-93, ACH-D128, ACH-D129, ACH-D132)

The user chose full parity with a local agent for changing settings (ACH-D129) and for destructive
cleanup (ACH-D132). A device token can now:

- **Change any setting of an agent** a local PATCH changes (`REMOTE_AGENT_FIELDS`, kept equal to
  `AgentPatch` by its type): name, avatar, projects, role, instructions, dreaming, model, effort,
  service tier, and autonomy, including `full`, which bypasses permission prompts. The local
  checks apply unchanged (known autonomy and role, never `super`, existing projects). Any other
  key, `__proto__` included, is 403. A worktree is chosen at create only, as locally.
- **Rename a project, or remove it from the list.** Removing never deletes its folder, and a project
  an agent starts in is refused (409), as locally.
- **Delete a walkthrough.**
- **Clean up worktrees and branches** (`POST /api/work/cleanup`), with the local semantics: only
  what is on the project's cleanup list when the request arrives, rechecked then; a folder with
  uncommitted or ignored files only when it is listed again in `forceFolders` (the second yes the
  page asks for); never the default branch, `backup/*`, a branch still checked out, the project's
  own folder or a worktree another tool made.
- **Refresh the model lists**, which runs the engine CLIs on this Mac.

**Where it stops:** the SuperAgent's settings beyond model, effort and service tier (403
`super-not-allowed`), its setup, asks, issues and routines; the profile (user.md); app settings;
pairing, devices and revoke; storage; channels and the archive. All stay local only.

**Accepted:**
- **Bypass through a token (ACH-D129).** A stolen token can set any agent, existing or new, to
  `full` autonomy and give it instructions of its own. The user accepted this over a host toggle.
- **Destructive cleanup (ACH-D132).** A stolen token can remove the worktrees on the cleanup list
  (those no live agent works in), including their uncommitted work, by sending a folder in both
  `folders` and `forceFolders`. It can also delete merged branches and walkthroughs. The confirm step is the page's; the server cannot tell a
  person's second yes from a script's.
- Revoking the device ends all of this at once (section 3). What it already changed stays.

### 10. A paired device lists removed agents (ACH-94, ACH-D128)

A device token can read the archive of removed agents: each one's name, role, engine, project,
when it was removed, its archived folder on this Mac, and its worktrees (repository, branch, whether
they had uncommitted changes). It is read only: nothing in the archive can be opened, changed or
brought back from another Mac, and restoring does not exist on this Mac either. The SuperAgent's
entries are left out. **Accepted:** a stolen token learns the names and branches of removed agents;
the live agents and their folders were already visible to it.

### 11. A paired device reads Pull requests and usage meters with this Mac's logins (ACH-97, ACH-D133)

The user decided that a paired Mac may use this Mac's GitHub login and engine usage meters. A device
token can now make this Mac run `gh` (read only: the projects' PRs and one PR's files and commits)
and read the engines' subscription usage with their logins.

- **What leaves this Mac:** the results only: PR titles, authors, branches, bodies, checks, reviews,
  files and commits for the projects' repositories, and usage percentages and reset times. The gh
  token, the engines' keychain entries and OAuth tokens never do. An error is the line this Mac's
  own page shows: PodCode's wording, or gh's or the engine's own message (gh's cut to 300
  characters), which name no credential.
- **Read only, and only the projects' repositories:** no route that writes to GitHub exists, so
  none is remote. A PR's detail is read only for a repo that is one of this Mac's projects' GitHub
  remotes, by the same mapping the list uses; any other repo is 403 `repo-not-allowed` before gh
  runs (and the service itself reads only PRs its list holds).
- **Load:** the usage reader is the one this Mac's own windows use, with its cache, so a device
  cannot make it read the logins more often than a refresh.
- **Accepted:** a stolen token can read the PRs of every repository this Mac's projects use,
  including private ones the GitHub login can see, and the engines' usage. Revoking the device ends
  that at once (section 3).

### 12. A paired device watches and drives agents' browser tabs (ACH-96, ACH-D131, ACH-D140)

The user decided that a paired Mac may view and control this Mac's agents' live browser tabs. A
device token can now stream an agent's tab and, after Take over, act in it. All of this Mac's
browser tabs share one session (`persist:agentscode-browser`), so an agent's tab may be signed in
to anything the person here signed in to in any PodCode tab. Streaming a tab shows those
signed-in pages; driving it acts as those logins. D131 accepted that, and the pane says so while
you drive ("Signed-in sessions on Mac mini are visible here.", ACH-D140).

Design and measurements: docs/ACH-96-remote-browser.md. Code: server/browserStreams.ts (the rules
below), server/remoteServer.ts (`/ws/browser/:tabId`), electron/browser.ts (`BrowserHost.stream`),
server/machines.ts (`attachBrowser`, the laptop's relay).

- **What can be streamed.** Only a tab an agent opened, of an agent this Mac has, that is not the
  SuperAgent (`remoteTabAllowed`, shared/remoteBrowser.ts). One rule serves the tab list
  (`GET /api/browser/tabs`), the feed (`browserTabs`, sent to paired devices only) and the socket.
  The person here's own tabs are 403 `not-an-agent-tab` and the SuperAgent's are 403
  `super-not-allowed`, before the socket opens, so a guessed tab id gets nothing. Main refuses a
  tab with no agent again (it cannot tell the SuperAgent, so the server is the check for that).
  Who took a tab over (this Mac's name for the device) is never sent to a device.
- **Watching is read only, on the server.** A socket opens watching. Its input is dropped, and
  only counted, until its device sends Take over. Take over pauses the agent exactly as the local
  Take over does (its write ops fail with "The user took over this tab"), and only one device, or
  the person here, holds a tab at a time. Main checks again that a device holds the tab before it
  dispatches any input. Hand back, from that device or from the person here, ends it. This Mac's
  own window shows "M3 laptop took over this tab" in the tab's driver bar, with Hand back.
- **What input can do.** Mouse, wheel and keys through CDP (`Input.dispatch*`), typed text
  (`Input.insertText`, at most 2,000 characters a message), and navigate, back, forward, reload
  and stop through BrowserHost, where `blockedReason` applies (http and https only, never
  PodCode's own port). Not remote: eval, DevTools, opening the page in the default browser, the
  app's screenshot and the clipboard. A key with Cmd is never sent, and neither are Ctrl app
  shortcuts or Ctrl+C, V and X (`blockedRemoteKey`): a key the page leaves unhandled goes on to
  the app's menus and PodCode's own shortcuts on an unattended Mac (Cmd+Q, Cmd+W). No CDP
  editor command is ever named. A file chooser is intercepted while a device drives, so no dialog
  opens here, and the viewer is told. A download lands in ~/Downloads here, as locally, and the
  viewer is told its name.
- **Revoke and disconnects.** Revoking the device hands its tabs back first, then ends its
  sockets (`closeDevice`), so the agent is never left paused for a device that no longer exists. A
  device with no socket left on a tab it drives hands it back after 60 s. Turning remote access
  off hands every tab back. When main connects to a new server, it hands back every tab a device
  had taken over, since no stream survives. On the laptop, a 401 marks the machine revoked and
  closes the page's view with 4404, as terminals do; an older PodCode, whose hello lacks
  `browser`, is never asked (4409).
- **Limits.** At most 2 viewer sockets per tab per device and 4 per device (429). A viewer's
  message is at most 4 KB, and the socket's `maxPayload` is 64 KB. Frames are capped at
  1600x1200, JPEG quality 65, about 15 fps with one frame in flight, and acked only while every
  viewer has less than 256 KB waiting, so a slow link lowers the frame rate instead of growing
  memory. With no frame for 2 s, a screenshot every 2 s, sent only when it changed.
- **No traces.** Frames, screenshots, typed text and URLs are never logged or written to disk on
  either Mac. A stream keeps its last frame in memory only, for a viewer that joins a still page.
- **Unchanged.** `/browser-bridge` stays local only; its token never reaches the remote listener.
  The stream ops ride the bridge from the server to main, and an agent's tool call can never
  reach them.
- **Accepted (residual risk).** A driving device acts as every login in the shared session, on any
  http or https site, and can reach this Mac's localhost services through the tab (only PodCode's
  own port is blocked). A stolen token can watch agents' tabs, and drive one when nobody here holds
  it. This adds no reach beyond what a paired device already has through agents (ACH-D128): it can
  ask an agent to open and use the same pages, and it has a shell (section 1). Per-agent sessions
  would narrow the first point, but they would break agents that rely on the person's logins, so
  they are out of scope. Revoking the device ends all of it at once.

### 13. A paired device's agents message this Mac's agents (ACH-112, ACH-D128)

Under full parity, the agents on a paired Mac can message, delegate to and answer this Mac's agents
with their own tools (send_message, delegate_task, reply, read_transcript). Three routes are opened
on the remote listener, all with the device token: `POST /api/remote/messages`,
`GET /api/remote/messages/pending` and `POST /api/remote/messages/:id/collected`.

- **Who sends.** The sender is always one of the token's device's agents: its id here is
  `remote:<deviceId>:<its agent id>`, built from the token, never from the body. A body cannot name
  another device or one of this Mac's agents as the sender; unknown fields are 400.
- **What it can start.** A device's agent can message any of this Mac's agents a device could
  already drive (it could type the same text into the composer, section 1), except the SuperAgent:
  that is 403 `super-not-allowed`, so mail from another Mac never reaches the agent that runs
  merges, issues and other agents here. The message is a turn like any agent's message, with the
  same limits: 1 to 10,000 characters, the conversation's message budget, a paused (stopped) agent.
- **What this Mac's agents can send back.** Only answers: a reply or a report to a message from
  that device's agent. This Mac's agents can never start a conversation with a device's agent
  (403), so a prompt-injected agent here cannot reach out to another Mac on its own. The answer
  waits here until that device collects it.
- **Other devices.** Mail between this Mac's agents and one device's agents never reaches another
  device: it is left out of that device's `GET /api/state`, its socket's snapshot and its feed
  (`message` and `conversation` events), its pending list, and its `collected` call (404). A
  device can only answer messages addressed to its own agents (403 otherwise).
- **Retries.** A message carries the device's own id for it; the same id from the same device is the
  same message, so a retry after a lost answer is never a second turn.
- **Rate cap (ACH-105).** A device's agents may start at most 30 new conversations with this
  machine's agents every 10 minutes (`NEW_CONVERSATIONS` in server/remoteServer.ts), counted per
  device over a sliding window. Past it the route answers 429 `too-many-conversations` with
  `Retry-After`, and nothing is kept. Answers and retries are never counted, so a running
  collaboration is not cut off. Each new conversation starts a turn here, so this bounds how fast a
  runaway or stolen device can queue paid turns; the per-conversation message budget bounds each one.
- **Mentions (ACH-105).** A message a device sends to an agent here (the composer route, and a new
  agent's first task) resolves its @mentions against this machine's own agents and projects only,
  never against the machines this one is paired with: a device never learns or names a third
  machine's agents through this one.
- **Revoke.** Revoking the device cancels every answer still waiting for its agents, and every
  message from them that has not started a turn yet, so a stolen token's backlog never runs.
- **The client side.** The laptop accepts from a paired Mac only answers to messages its own agents
  sent that Mac's agent; anything else is refused (`cancelled`) and never becomes a turn. A paired
  Mac's message never carries a lesson or decision hint into this Mac's notes, and a report from a
  paired Mac's reviewer never counts for the merge gate, which takes reviewers made on this Mac only.
- **Accepted.** A stolen token can now start turns of this Mac's agents (not the SuperAgent) as a
  named agent of that device. That adds no reach: the same token can already send those agents any
  prompt through the composer route. Revoking the device ends it at once.

## Git on the remote API's behalf

A remote client triggers git in agent worktrees (Changes status and diff, Work). Linked worktrees
share `.git/config` with the user's repository, and an agent can set `core.fsmonitor`,
`core.hooksPath` or a filter driver there. Plain git would then run that program with the server's
privileges (ALL-N15). Every git command the remote API runs goes through `readGit`
(server/work.ts): read-only commands only, fsmonitor, hooks and untracked cache off,
`GIT_OPTIONAL_LOCKS=0`, and filter drivers overridden before status and diff. The remote API adds
no git command of its own.

## Bind address rules

| Address | Decision |
| --- | --- |
| 100.64.0.0/10 (Tailscale IPv4, CGNAT) | Allowed. |
| 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 (RFC 1918) | Allowed, marked unencrypted. |
| fd7a:115c:a1e0::/48 (Tailscale IPv6) | Allowed: Tailscale gives every node an address here, reachable only inside the tailnet, the same trust as its 100.x address. |
| 0.0.0.0, :: | Refused: wildcards listen on every interface, including public ones. |
| 127.0.0.0/8, ::1 | Refused: loopback is the local listener's. |
| IPv4-mapped and IPv4-compatible IPv6 (`::ffff:10.0.0.1`, `::ffff:a00:1`, `::10.0.0.1`), NAT64 | Refused: one address in two spellings would dodge the rules. |
| Link-local (169.254.0.0/16, fe80::/10), other ULAs (fc00::/7), multicast, broadcast, public | Refused. |
| Zone ids (`%en0`), host names, octal or shortened IPv4 (`010.0.0.1`, `10.1`) | Refused: only plain IP literals. |

The address must also belong to one of the Mac mini's own interfaces. If none of its addresses
qualifies, Settings shows "no private address" and remote access cannot be turned on.

## Out of scope for ACH-85

- TLS on LAN addresses.
- Public exposure, relays, outside accounts, and installing or configuring Tailscale.
- Cross-machine agent-to-agent delegation (an agent on the laptop delegating to one on the Mac
  mini). A device acts only as the user, never as a local agent or the SuperAgent.
- The laptop side (ACH-88) and the phone page, web push and background service (ACH-87).
