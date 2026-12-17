# ACH-85 remote API

PodCode on one Mac (the Mac mini) can let paired devices (the laptop's PodCode) drive its agents
over a private network (ACH-D121, ACH-D122). This page is the contract for the Settings page
(ACH-86) and the laptop side (ACH-88). Security reasoning is in docs/ACH-85-threat-model.md.

Code: server/remoteAddress.ts (address rules), server/remoteAccess.ts (pairing, tokens, devices),
server/remoteServer.ts (the remote listener), server/remoteControl.ts (on/off and Settings routes),
server/remoteRoutes.ts (what is remote and what is local only), shared/remote.ts (types, link
helpers).

## Two listeners

| | Local | Remote |
| --- | --- | --- |
| Address | `127.0.0.1:4320`, always | One chosen private address, default port 4330; off by default |
| Auth | The user key (`x-podcode-user`), unchanged | A device token, per paired device |
| Routes | Everything | Only the remote list below; everything else is 404 |
| Host check | Loopback names | Exactly the listener's `address:port` |
| Origin check | PodCode's own pages | None, or exactly `http://address:port` |

The remote listener has its own Express app. It never mounts the local one.

## Settings > Remote access (local only)

These routes are on the local listener only, behind its loopback and user-key checks. A paired
device can never reach them, so it can never pair another device or change these settings.

### `GET /api/remote` returns `RemoteStatus`

```ts
{
  enabled: boolean;
  address: string | null;      // chosen address; turning on with none picks the Tailscale one
  port: number;                // default 4330
  state: 'off' | 'listening' | 'error';
  error: null | { code: RemoteErrorCode; message: string };
  url: string | null;          // 'http://100.101.102.103:4330' while listening
  addresses: { address, family: 4 | 6, kind: 'tailscale' | 'lan', encrypted: boolean, interface }[];
  devices: { id, name, createdAt, lastSeenAt, lastAddress }[];
  pairing: { expiresAt: number } | null;   // never the code
}
```

`RemoteErrorCode` is one of:

| Code | Meaning |
| --- | --- |
| `no-private-address` | The Mac has no Tailscale address, and none was chosen. If the list is empty, it has no LAN address either. Retried every 30 s. |
| `address-refused` | Returned only by PATCH as a 400: the address is not allowed. |
| `address-not-on-machine` | The chosen address is not on any interface right now, for example because Tailscale is down. Retried every 30 s. |
| `port-in-use` | Something else listens on that port at that address. Retried every 30 s. |
| `listen-failed` | Any other listen error. |

LAN addresses have `encrypted: false`. Traffic to them is plain HTTP, so the page should warn and
recommend Tailscale. There is no live feed event for this state, so poll while the page is open.

### `PATCH /api/remote` with `{ enabled?, address?, port? }` returns `RemoteStatus`

- A field that is missing keeps its value.
- `address: null` clears the choice.
- `port` must be an integer from 1024 to 65535.
- A refused address returns 400 `{ error, code: 'address-refused' }` and changes nothing.
- An empty body re-applies the saved settings, which is a retry after an error.

### `POST /api/remote/pairing` returns 201 `{ link, expiresAt }`

- The link looks like `podcode://100.101.102.103:4330/pair#<code>`.
- The code is 256 random bits and sits after the `#`.
- It works once and expires after 10 minutes. A new link replaces the unused one.
- It is shown only in this response (`Cache-Control: no-store`). It is never logged, never stored
  on disk, and never shown again.
- Only while listening; otherwise 409.

`parsePairingLink(link)` (shared/remote.ts) returns `{ host, port, code }`.

### Other Settings routes

- `DELETE /api/remote/pairing` cancels the link. Returns 204.
- `GET /api/remote/devices` returns the device list. The same list is in `RemoteStatus`.
- `GET /api/remote/local-network` (`?fresh=1`) returns the macOS Local Network permission
  (ACH-D124). See "Checking the permission" below.
- `DELETE /api/remote/devices/:id` revokes a device. Returns 204, or 404 if there is no such
  device. Revoking at once:
  - forgets the token;
  - closes the device's feed and terminal sockets;
  - destroys its open HTTP connections;
  - ends the terminals it opened.
  The user's own terminals stay.

## Pairing (remote listener, no token)

`POST /api/remote/pair` with the JSON body `{ code, name }`.

- The `code` comes from the link's fragment.
- The `name` is how the device is listed, for example "M3 MacBook Air". It is trimmed to one line
  of at most 64 characters.

| Status | Body |
| --- | --- |
| 201 | `{ token, device, machine, instanceId, apiVersion, server }`. Store the token as a secret. It is never shown again. |
| 403 | The code is wrong, used, expired or replaced. |
| 409 | The device limit (50) is reached. |
| 429 | Too many attempts, with `Retry-After`. The limit is 5 per minute per peer address and 20 per minute in total. |

The code is read from the body only, never from the query string.

## Calling the remote listener

Every request:

- Sends `Host: <address>:<port>` exactly, with IPv6 in brackets. A client that connects to the URL
  from the link does this already.
- Sends no `Origin`, or exactly `http://<address>:<port>`. Call from the laptop's server or the
  desktop app's main process, not from a page on another origin: no CORS headers are ever sent.
- Carries the token as `Authorization: Bearer <token>`. A token in the query string or in a cookie
  is ignored, and the request gets 401.

| Status | Meaning |
| --- | --- |
| 401 + `WWW-Authenticate: Bearer realm="PodCode"` | No token, a bad token, or the device was revoked. Pair again. |
| 403 | Wrong Host or Origin. |
| 404 `{ "error": "Not found." }` | The route is not remote, or does not exist. |

`GET /api/remote/hello` returns `RemoteHello`:

```ts
{ device, machine, instanceId, platform, apiVersion, server: { version, commit, build } }
```

Use it to check a token, to name the machine, and to compare builds.

- `instanceId` (`inst_` and 16 hex digits) names this PodCode whatever address reached it. It is
  random, made once and kept in remote.json, never derived from a host name. A client that pairs
  by both the LAN and the Tailscale address uses it to keep one machine (ACH-88). It is a claim, not
  a secret, so a client merges on it only after a proof:

`POST /api/remote/prove` `{ deviceId, nonce }`, with a device token (any of this PodCode's).

- It answers `{ proof }` for one of this PodCode's devices. The proof is HMAC-SHA256 keyed with
  the SHA-256 of that device's secret, over `podcode-prove|<this listener's address:port>|<nonce>`.
- An unknown device, or a nonce that is not 22 to 128 url-safe characters, gets 404.
- Neither the secret nor its hash can be recovered from a proof.
- The address in the proof is the listener's own, so a proof passed on from another host does not
  match the address the client asked.

- `apiVersion` is `REMOTE_API_VERSION` (shared/remote.ts, now 1). It goes up when a remote route
  or event changes incompatibly. When it differs from the client's, say so plainly: "The Mac mini
  runs an older or newer PodCode; update both."
- `server` comes from the build stamp beside the page (`build.json`). Without one, `version` falls
  back to package.json and `commit` and `build` are null.
- The pairing response carries the same `apiVersion` and `server`.
- `GET /api/health` is never remote, so there is no version line without a token.

### Sockets

- `/ws` is the event feed. It sends a snapshot, then the open terminals, then live events.
- `/ws/terminal/:id` carries a terminal's bytes, as on the local listener.

Authenticate with either:

- the `Authorization: Bearer <token>` header (Node, Electron main); or
- the subprotocols `podcode.v1` and `podcode.token.<token>` (browsers cannot set headers). The
  server answers with `podcode.v1` and never echoes the token. Offering the token protocol without
  `podcode.v1` gets 400.

Refusals are plain HTTP answers to the upgrade request:

| Status | Meaning |
| --- | --- |
| 401 | Bad token. |
| 403 | Wrong Host or Origin. |
| 404 | Any other path, including `/browser-bridge`. |

The first event is the remote snapshot (`RemoteSnapshot`, shared/remote.ts), the same as
`GET /api/state` returns here. It differs from the local snapshot in three ways:

- no `profile` (user.md);
- no `super` (the SuperAgent's asks, issues, routines and log);
- `settings` without the SuperAgent's (every `super*` key).

`home` stays, so a client can show paths on the Mac mini as `~/...`.

After it, the feed sends only these event types (`REMOTE_EVENTS`):

- `agent`, `agentRemoved`, `project`, `projectRemoved`;
- `entry`, `message`, `conversation`;
- `channel`, `channelRemoved`, `post`;
- `approval`, `approvalResolved`;
- `terminals`, `models`, `refs`;
- `memory`, `dream`, `soulProposal` (since ACH-100, ACH-D130). A `dream` goes without its
  `profile` ops, what it learned about the user for user.md (`remoteDream`).

`super`, `settings`, `profile`, `build` and any later full `snapshot` are not sent. A client reads settings, without the `super*` keys, from the snapshot
only. A new event type stays off remote sockets until someone adds it to the list.

## Remote routes

The handlers are the same as on the local listener (server/app.ts `apiRoutes`), with the same
bodies and answers.

| Area | Routes |
| --- | --- |
| Agents, status, transcripts | `GET /api/state` (the remote snapshot: agents, projects, approvals, messages, conversations, channels, settings without the SuperAgent's, engines, models, home, platform; never the profile or the SuperAgent's state), `GET /api/agents/:id/entries`, `GET /api/agents/:id/produced`, `GET /api/agents/:id/commands` |
| Send, queue, stop | `POST /api/agents/:id/messages` (queued when busy; its @mentions resolve to this machine's agents and projects only, never a third machine's, ACH-105), `POST /api/agents/:id/attachments`, `GET /api/agents/:id/attachments/:file`, `POST /api/agents/:id/stop`, `POST /api/agents/:id/seen`, `POST /api/agents/:id/new-session`, `POST /api/approvals/:id`, `PATCH /api/agents/:id` (model, effort and service tier only, as the composer's picker; any other field is 403) |
| Transcript images and walkthroughs | `GET /api/agents/:id/browser-shots/:file`, `GET /api/agents/:id/walkthroughs`, `.../walkthroughs/:wid`, `.../walkthroughs/:wid/markdown`, `.../walkthroughs/:wid/images/:file` |
| Messages and delegations | Carried in the snapshot and on the feed (`message`, `conversation`); `POST /api/conversations/:id/stop` |
| Channels | `GET`/`POST /api/channels/:id/posts`, `POST /api/channels/:id/attachments`, `GET /api/channels/:id/attachments/:file`, `POST /api/channels/:id/seen` |
| Terminals | `GET /api/terminals`, `POST /api/terminals` (the device owns it), `GET /api/terminals/busy`, `DELETE /api/terminals/:id`, socket `/ws/terminal/:id`. A device sees, attaches to and types into every terminal, the user's own shells on the Mac mini included; revoke ends only the ones it opened. |
| Changes | `GET /api/git/status`, `GET /api/git/diff`, `GET /api/files/tree`, `GET /api/files/read`, `GET /api/files/list` |
| Work | `GET /api/work`, `GET /api/work/changes`, `GET /api/work/diff` |
| Notes and decisions | `GET /api/refs`, `GET /api/refs/search`, `GET /api/refs/:id` |

All git these routes run goes through `readGit` (server/work.ts, ALL-N15). The remote API adds no
git of its own.

## Creating and deleting agents, adding a project (ACH-92, ACH-D127, ACH-D128, ACH-D129)

A paired device may create and delete agents on this Mac, and add one of this Mac's folders as a
project, so the other Mac's agents work exactly like local ones (ACH-D128). Each route needs the
device token like every other, and each has its own handler on the remote listener (the shared
handler is never mounted there):

| Route | What a device may send | What it gets |
| --- | --- | --- |
| `POST /api/agents` | Exactly the fields of a local create, `REMOTE_CREATE_FIELDS` (shared/remote.ts, equal to `CreateAgentRequest`'s keys): `name`, `engine`, `projectIds` (this Mac's ids, or `null` for all of its projects), `projectId`, `model`, `effort`, `serviceTier`, `autonomy`, `useMcp`, `role`, `instructions`, `avatar`, `worktree`, `branch`, `task`, `mentionHints`. Any other key (`__proto__` too) is 403 `field-not-allowed`. | 201, the agent. The local create's checks and 400s apply: existing projects, a worktree only in a git project, no `super` role. |
| `DELETE /api/agents/:id` | `?worktree=keep` (the default), `remove` or `discard`, as locally. | 204. The SuperAgent is 403 `super-not-allowed`. |
| `POST /api/projects` | `{ path, name? }` only (`create` or any other key is 403 `field-not-allowed`). `path` is absolute and already a folder. Its real path (symlinks resolved) must be inside this Mac user's home, not the home itself, not hidden (no part starting with `.`), not `~/Library` and not PodCode's data folder. | 201, the project. Never creates a folder. |
| `GET /api/remote/folders?path=` | A folder inside the home (the home itself when left out); the same real-path rules. | `RemoteFolderListing`: folder names and real paths only, never files; hidden folders, `~/Library`, the data folder and links out of the home left out; at most `REMOTE_FOLDERS_MAX` (500), `truncated` past that. |

A refused folder answers `{ error, code }` with a `RemoteFolderError` code: `path-not-absolute`,
`folder-not-found` (404), `not-a-folder`, `folder-unreadable`, `folder-outside-home`,
`folder-is-home`, `folder-hidden`, `folder-library` or `folder-data-dir` (400). Hello's
`capabilities` lists `agents:create`, `agents:delete`, `projects:add` and `folders`. A PodCode from
before ACH-92 has none of these routes (404) and no `capabilities`.

## An agent's memory, dreams and soul proposal (ACH-100, ACH-D130)

A paired device reads and edits a host agent's memory, dreams and soul proposal as for a local
agent: `GET /api/agents/:id/memory`, `PATCH` and `DELETE /api/agents/:id/memory/:entryId`,
`GET /api/agents/:id/dreams`, `POST /api/agents/:id/dream` (Dream now), `POST
/api/agents/:id/dreams/:dreamId/undo` and `POST /api/agents/:id/soul-proposal`. Bodies and answers
are the local ones, with two differences: a dream record (in the dreams list, the undo answer and the
`dream` event) comes without `profile`, the ops it made on user.md; and for the SuperAgent each of
these routes is 403 `super-not-allowed`, and its events of these kinds are not sent. The profile stays on this Mac
(ACH-85), and so do `GET /api/dream-stats` (every agent's numbers) and the `/api/profile` routes.

## Changing agents and projects, cleanup and models (ACH-93, ACH-D128, ACH-D129, ACH-D132)

| Route | What a device may send | What it gets |
| --- | --- | --- |
| `PATCH /api/agents/:id` | Exactly the fields of a local PATCH, `REMOTE_AGENT_FIELDS` (shared/remote.ts, equal to `AgentPatch`'s keys): `name`, `autonomy`, `model`, `effort`, `serviceTier`, `role`, `instructions`, `dreaming`, `avatar`, `projectIds` (this Mac's ids). Any other key is 403 `field-not-allowed`. On the SuperAgent only `REMOTE_SUPER_FIELDS` (`model`, `effort`, `serviceTier`); anything else is 403 `super-not-allowed`. | The agent, as locally, with the local 400s. Before ACH-93 this route took only model, effort and service tier. |
| `PATCH /api/projects/:id` | `{ name }` only (any other key 403 `field-not-allowed`). | The project. |
| `DELETE /api/projects/:id` | Nothing. | 204. Its folder stays. 409 while an agent starts in it. |
| `DELETE /api/agents/:id/walkthroughs/:wid` | Nothing. | 204. |
| `POST /api/work/cleanup` | `CleanupRequest` (shared/work.ts): `projectId`, `folders`, `branches`, `forceFolders`. | `CleanupResult`: what was removed and what was skipped and why, with the local rules (section 9 of the threat model). |
| `POST /api/models/refresh` | Nothing. | The model lists, and a `models` event on the feed. |

Hello's `capabilities` adds `agents:edit`, `projects:edit`, `walkthroughs:delete`, `work:cleanup`
and `models:refresh`.

## The archive of removed agents (ACH-94, ACH-D128)

`GET /api/archive/agents` answers a paired device as locally, `ArchivedAgent[]` (shared/archive.ts),
newest first, read only, without the SuperAgent's entries. Hello's `capabilities` adds `archive`.
Restoring an archived agent does not exist yet, on this Mac or remotely.

## Pull requests and usage meters (ACH-97, ACH-D133)

A paired device reads what this Mac reads with its own logins, and gets only the results:

| Route | What it gets |
| --- | --- |
| `GET /api/github/prs?refresh=1` | `PrPageData` (shared/prs.ts): the projects' open and recently merged PRs, read with this Mac's `gh` login. |
| `GET /api/github/prs/detail?repo=&number=&refresh=1` | `PrDetail`: one PR's files and commits. The same 400 as locally for a bad repo or number (a repo part that is exactly '.' or '..' is bad; a leading dot, as in org/.github, is fine: ACH-102); 403 `repo-not-allowed` for a repo that is none of this Mac's projects' GitHub remotes (as the list maps them). |
| `GET /api/usage/:engine` and `POST /api/usage/:engine/refresh` | `EngineUsage` (shared/types.ts): the subscription windows and an error line, read with the engine's own login. 404 for an engine without usage here. |

All four are read only; nothing that writes to GitHub is remote (there is no such route). The gh
token, the engines' keychain entries and OAuth tokens never leave this Mac, and the usage reader is
the one this Mac's own windows use, so a device never makes it read the logins twice. Hello's
`capabilities` adds `prs` and `usage`.

## Agents' messages from a paired device (ACH-112, ACH-D128)

A paired device's agents message, delegate to and answer this Mac's agents. Hello's `capabilities`
adds `messages`. On this Mac such an agent's id is `remote:<deviceId>:<its agent id>` (shared/remote.ts
`peerId`), from the token's device only.

| Route | Body and answer |
| --- | --- |
| `POST /api/remote/messages` | `RemoteMessageRequest`: `id` (the device's own id for the message: the same id again is the same message, 201 with the first one), `fromAgentId`, `fromName`, `toAgentId` (an agent here), `text` (1 to 10,000), `expectsReply`, and `replyTo` for an answer to one of this Mac's messages to that agent, `delegation` for a task. Unknown fields are 400. 201 `PeerMessage`, this Mac's record. 403 `super-not-allowed` for the SuperAgent; 403 for an answer to a message not addressed to that device's agent; 409 for a paused agent, a stopped conversation or a used-up budget; 404 for an unknown agent. A delegation's `project` and `issue` are that device's and are not kept. A new conversation (no `replyTo`, not a retry) past the device's cap, 30 every 10 minutes, is 429 `too-many-conversations` with `Retry-After` (ACH-105). |
| `GET /api/remote/messages/pending` | `PeerMessage[]`: this Mac's agents' answers waiting for that device's agents, oldest first. |
| `POST /api/remote/messages/:id/collected` | `{ status?: 'delivered' \| 'cancelled' }` (delivered by default): the device took the answer, or could not. 404 for a message that is not for that device's agents. |

The device collects an answer when its `message` event arrives on the feed (to a
`remote:<its id>:…` agent, `queued`) and, after each connect, from the pending list. This Mac's
agents can only answer a device's agents, never message them first. Each device's `GET /api/state`,
socket snapshot and feed leave out other devices' agents' mail (messages to or from their agents,
conversations they started).

## Local-only routes

Every other route is local only. `LOCAL_ONLY_ROUTES` in server/remoteRoutes.ts lists each one with
the reason. The groups are:

| Group | Routes |
| --- | --- |
| Required by ACH-85 | Remote settings, pairing codes, devices and revoke (`/api/remote*`); the login code (`GET /login`); storage and storage cleanup (`/api/storage*`, including the Finder reveal) |
| Agents' own credentials on this Mac | `POST /api/comms`, `/api/push-guard/*`, `GET /api/health` |
| Disk and settings | `/api/fs`, `/api/fs/mkdir`, `PATCH /api/settings`. Models refresh (ACH-93), Pull requests and usage meters (ACH-97) are remote, results only. |
| Reshaping and deleting | Channel create, patch and delete. Agent create, change and delete, project add, rename and remove, walkthrough delete, cleanup, models refresh and the archive list are remote since ACH-92, ACH-93 and ACH-94 (sections above). |
| The user on this Mac | Dream stats across every agent, the profile (user.md), the SuperAgent (setup, asks, issues, routines, undo), and the issue links (`/api/refs/:id/issues`, `/api/issues/:issueId/decisions`; the `/api/notes/:id/issues` alias went at R14), which return issue keys and titles |

The desktop app's browser bridge socket (`/browser-bridge`) is local only too.

tests/remoteRoutes.test.ts fails when a route of the local app is not in exactly one of the two
lists. The remote listener registers only the remote list, so a route that is not on it answers
404 even with a valid token.

## macOS Local Network privacy

Since macOS 15, an app needs the Local Network privilege to *make* connections to the local
network. It does not need it to listen and accept them. Apple's TN3179 table says "Listening for
and accepting incoming TCP connections" is not gated and "Making an outgoing TCP connection" is.

- **The host (this listener) needs nothing.** The Mac mini only listens and accepts.
  - It may still see an OS prompt the first time it binds 100.x. When the macOS Application
    Firewall is on, a program that starts accepting connections on a network address can get
    "Do you want the application PodCode to accept incoming network connections?". If the user
    denies it, or nobody answers on a headless Mac mini, paired devices time out instead of
    connecting. The listener itself still reports `listening`.
  - A signed app may be allowed without a prompt ("Automatically allow downloaded signed
    software"). Check System Settings > Network > Firewall on the mini, and answer the prompt with
    someone at the screen, before testing from the laptop.
- **The client (ACH-88) needs the privilege.** The laptop's PodCode connects out to the Mac mini.
  - The packaged app must declare `NSLocalNetworkUsageDescription`. Add `NSBonjourServices` too if
    it ever browses for or advertises Bonjour services.
  - Settings lists the permission as a prerequisite (ACH-D124).
  - While it is denied, connections to LAN addresses fail with `EHOSTUNREACH`/`ENETUNREACH` ("No
    route to host") even though the internet works (ALL-N18). We saw this on the M3 on 2026-11-23:
    shells started by PodCode could not reach even 192.168.0.1.
  - TN3179 defines the local network as broadcast-capable interfaces (Wi-Fi, Ethernet), not VPN.
    So a Tailscale address on a `utun` interface is probably not gated, but the technote does not
    say so outright. Check it on the Mac mini rather than assume.
  - A VPN that blocks LAN traffic (such as NordVPN) gives the same symptom.
- **Exempt processes:** launchd daemons, programs running as root, and command-line tools run from
  Terminal or over SSH are exempt. Their results say nothing about the packaged app, so test
  reachability from the app itself.
- **Tests:** keep any LAN end-to-end test optional. CI and `npm test` use loopback only: the remote
  listener is bound to 127.0.0.1 with the Host header set to a 100.x address
  (tests/remoteServer.test.ts). The permission check below is tested with an injected connect
  (tests/localNetwork.test.ts).

### Checking the permission: `GET /api/remote/local-network` (local only)

This is the check ACH-D124 asks for, so Settings can list the permission as a prerequisite. macOS
has no API to read the privilege, so PodCode probes for it (server/localNetwork.ts). It reads the
default gateway from the routing table (`route -n get default`), opens one TCP connection to it on
port 80, sends nothing and closes it.

It returns `LocalNetworkStatus`:

```ts
{ state: 'granted' | 'blocked' | 'unknown'; reason; message; checkedAt }
```

| What the probe saw | `state` | `reason` |
| --- | --- | --- |
| Connected, refused (`ECONNREFUSED`, `ECONNRESET`) or timed out (1.5 s) | `granted` | `connected`, `refused`, `timeout` |
| `EHOSTUNREACH` or `ENETUNREACH` | `blocked` | `unreachable` |
| No private LAN gateway on a LAN interface (no Wi-Fi or Ethernet, or the default route goes through a VPN) | `unknown` | `no-gateway` |
| Anything else (`EHOSTDOWN`, `EACCES`, a failed probe) | `unknown` | `ambiguous` |
| Not macOS, or macOS before 15 | `granted` | `not-macos`, `not-required` |

- A result is kept for 30 s. `?fresh=1` checks again, for example when the user comes back from
  System Settings. Concurrent checks share one probe.
- It runs only when this route is called: never at start and never from `GET /api/remote`.
- Nothing is logged.
- On this M3, run from a shell PodCode started, it answered `blocked` / `unreachable` in 5 ms.

How far to trust it:

- **A VPN that blocks LAN traffic looks the same as a denied permission.** NordVPN's LAN blocking
  gives the same `EHOSTUNREACH`. The message mentions both causes.
- **"Not asked yet" cannot be told apart from "blocked".** macOS shows its prompt the first time
  the app connects to the LAN, so the probe itself may make the prompt appear. Until the user
  answers, connections fail the same way as when the permission is denied. Re-check with
  `?fresh=1` after the prompt is answered.
- **`granted` means only that macOS let a packet out.** A timeout counts as `granted` even if the
  router is down, because a denied permission fails at once, not after a wait.
- **Exempt processes report `granted`.** A server started from Terminal (`npm run dev`) is exempt,
  so it reports `granted` whatever the packaged app may do. In the packaged app the check runs in
  the app's main process (ACH-89), so it reflects `com.agentscode.app`, the identity the user's
  "PodCode" switch covers. The server's PodCode Helper is a separate identity macOS never prompts
  for.
- **Tailscale is not probed.** The probe tests the LAN only. A `utun` path to a Tailscale address
  is probably not gated (see above), so `blocked` does not prove that a Tailscale connection will
  fail.
- **The Mac being paired with does not need this.** It only listens. A `blocked` there does not
  stop paired devices from reaching it. The check matters on the Mac that connects out (ACH-88).

Not part of ACH-85; these belong to the ACH-88 client:

- the button that opens System Settings (`x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork`);
- `NSLocalNetworkUsageDescription` in the packaged Info.plist (electron-builder `extendInfo`).

## Storage

`<data folder>/remote.json`, mode 0600, holds:

- the switch, the address and the port;
- each device's id, name, created and last-seen times, last address and the SHA-256 of its token
  secret.

It holds no token and no pairing code. It is read once, at start.
