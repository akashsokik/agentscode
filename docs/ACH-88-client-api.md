# ACH-88 client API: other Macs' agents, here

The laptop's PodCode pairs with another Mac's PodCode (the Mac mini, through its ACH-85 remote
listener). The mini's agents then appear in the laptop's app next to the local ones and work like
them (ACH-D122). This is the contract for the screens (web/, ACH-86 and ACH-88). Types are in
shared/machines.ts. The host side is docs/ACH-85-remote-api.md.

## Who talks to whom

(In the desktop app, the server's LAN sockets to other Macs are opened by its main process: see
"In the desktop app: LAN connections go through main" below.)

- **The page never talks to another Mac.** It calls its own server (127.0.0.1:4320) as always.
- **The laptop's server holds everything else:**
  - the pairing;
  - the device token;
  - one HTTP client and one event-feed socket per machine.
- **The token never reaches the page.** It is not in any response, feed event or log.

This follows the ACH-85 Origin rule: remote calls come from a server or main process, never from a
renderer.

## Ids

Every object that comes from a machine reaches the page with its id namespaced:

```
<machineId>--<its own id>        e.g. mach_1a2b3c4d--6f0e…-agent-uuid
```

- `machineId` is `mach_` plus 8 hex digits.
- `splitRemoteId(id)` and `isRemoteId(id)` in shared/machines.ts read it.
- **Namespaced:**
  - agent `id`, `projectIds`, `workingIn.projectId`, `currentTask.fromAgentId`, and the report
    fields `toAgentId` and `conversationId`;
  - project `id`;
  - approval `id` and `agentId`;
  - terminal `id` and `projectId`;
  - entry `agentId`;
  - message `conversationId`, `fromAgentId` and `toAgentId`;
  - conversation `id` and `startedBy`;
  - in Work views, `projectId`, `agentId`, `agentIds`, `conversationId` and the `laneOwners` values.
- **Not namespaced:** entry, message, image and walkthrough ids. They are only used inside an
  agent's own routes.
- **Tagged:** agents, projects and terminals from a machine also carry
  `machine: { id, name }`.

Use the usual routes with these ids, for example `POST /api/agents/<namespaced id>/messages`. The
server strips the prefix and forwards the request to that machine.

Which ids choose the machine, and lose the prefix on the way:

- **Choose the machine:** route parameters; the query keys `agent`, `project` and `ids`; and the
  body's top-level id fields, `BODY_ID_FIELDS` in server/machineView.ts (`id`, `ids`, `agentId`,
  `agentIds`, `projectId`, `projectIds`, `from`, `fromAgentId`, `toAgentId`, `conversationId`).
  Ids nested deeper, such as an @mention's hint in a message, never choose the machine. A message
  to one of this Mac's agents that mentions a machine's agent stays on this Mac.
- **Lose the prefix:** only those query keys and body id fields, at any depth (so a mention hint's
  `id` does when the message goes to that machine). Free text never changes, even when it starts
  with `mach_…--`; nor do paths, branch names or search text.
- **Fail closed:** a route that named its target in any other field would reach this Mac's own
  route with an id it does not know, so nothing would run there or on the machine. Add such a
  field to `BODY_ID_FIELDS`.

## State and feed

The snapshot (`GET /api/state`, and the first event on `/ws`) merges in each machine's:

- `agents`, `projects` and `approvals`;
- `messages` and `conversations`.

It also includes `machines: MachineView[]`.

- `GET /api/terminals` and the `terminals` event list local and machine terminals together.
- **When a machine disconnects,** its agents and projects stay listed, with the last state seen.
  Read `machines[].state` to show them as away. Its approvals are dropped, because they can't be
  answered. Its agents keep running on that Mac.
- **When a machine is removed here,** the page gets `agentRemoved` and `projectRemoved` for each of
  its objects, and the terminals list shrinks.
- **The machine's live events** (`agent`, `agentRemoved`, `project`, `projectRemoved`, `entry`,
  `message`, `conversation`, `approval`, `approvalResolved`, `terminals`) arrive namespaced on the
  same `/ws`. They are never passed on to devices paired with this Mac (no chaining).
- **`{ type: 'machines', machines }`** arrives whenever a machine is added, renamed, removed or
  changes state. `machines[].models` holds the machine's model lists, for the composer's picker on
  its agents.

Channels, notes, issues and the SuperAgent stay per Mac. A machine's channels, profile and
SuperAgent state are not merged.

## Machines (local only)

These routes sit on the local listener, behind the loopback check and the user key.

| Route | Answer |
| --- | --- |
| `GET /api/machines` | `MachineView[]` |
| `POST /api/machines` `{ link, name? }` | 201 `MachineView`, or `{ error, code }` (below) |
| `PATCH /api/machines/:id` `{ name }` | `MachineView` (a local display name; the other Mac is not told). An empty name is 400 `bad-name`. |
| `DELETE /api/machines/:id` | 204. Closes the connection and forgets the token here. It does **not** revoke the device on the other Mac; do that in that Mac's Settings > Remote access (its device id is `deviceId`). |
| `POST /api/machines/:id/reconnect` | `MachineView`. Tries now and resets the backoff. Also the way out of `update-needed`. |

### Adding a machine

`POST /api/machines` takes the pairing link and parses it with `parsePairingLink`. The link's host
must pass the same address check the host uses (`checkBindAddress`: Tailscale or private LAN). A
link pointing at a public or loopback address is `bad-link`. It then trades the code for a token. It sends this Mac's host name as the device name. Errors:

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `bad-link` | Not a PodCode pairing link. |
| 502 | `unreachable` | No answer at that address and port. |
| 502 | `local-network-blocked` | macOS blocked the connection: Local Network permission, or a VPN. |
| 403 | `pairing-refused` | The link was used, expired or replaced. Make a new one on the other Mac. |
| 429 | `rate-limited` | Too many tries; `error` says when to try again. |
| 409 | `machine-full` | The other Mac has too many paired devices. |
| 502 | `pairing-failed` | Any other answer. |

Pairing again with a machine already in the list replaces its token and keeps its id. That is how
a `revoked` machine is brought back. An `instanceId` is only a claim: every device paired with a
PodCode hears it in hello. So it never merges on its own:

| The new pairing | Result |
| --- | --- |
| Same `instanceId`, same host and port | The same machine, without a proof. This has the same exposure as the last row: whatever answers at a paired machine's address can take over its record. That is kept on purpose, because re-pairing after a revoke has no device left to prove with. |
| Same `instanceId`, another address (LAN, then Tailscale) | The same machine **only if the new address proves it holds the stored machine's device secret**. Otherwise a new machine, with the address added to its name. The stored machine's record and token stay exactly as they were. |
| Same host and port, another `instanceId` | Another PodCode is there now: a new machine. |
| Same host and port, no `instanceId` on one side (paired before ids) | The same machine. |

The proof (`POST /api/remote/prove` on the host, docs/ACH-85-remote-api.md) works like this:

- This Mac asks with the new pairing's token, sending the stored device's id and a fresh nonce.
- The host answers HMAC-SHA256, keyed with the SHA-256 of that device's secret, over its own
  `address:port` and the nonce.
- Only the PodCode holding that device can answer.
- The stored token never leaves this Mac. Sending it to an unproven address would hand it to
  whoever answers there.
- The answer is bound to the address, so a host that passes the question on to the real machine
  and hands its answer back fails.

So pairing the Mac mini by its LAN address and later by its Tailscale address keeps one machine,
with the newer address, not two with every agent twice. Each pairing still adds a device on the
other Mac. Revoke the one no longer used in that Mac's Settings > Remote access.

### States (`MachineView.state`)

| State | Meaning | Retried |
| --- | --- | --- |
| `connecting` | Saying hello or opening the feed. | n/a |
| `connected` | Live. | n/a |
| `unreachable` | No answer: asleep, off, Tailscale down, wrong address. | Yes, with backoff (2 s doubling to 60 s; `retryAt`). |
| `local-network-blocked` | `EHOSTUNREACH`/`ENETUNREACH`: Local Network permission or a VPN (ACH-D124). | Yes, with backoff. |
| `update-needed` | The other Mac's `apiVersion` differs from this one's (`REMOTE_API_VERSION`). | No. Update one Mac, then reconnect. |
| `revoked` | The other Mac answered 401 to the token: this device was removed there. | No. Pair again. |

`message` holds one sentence to show for every state but `connected`.

Timeouts are sized for a LAN or tailnet:

- 5 s to connect;
- 20 s for a forwarded request;
- 90 s of silence on the feed before it counts as dropped (the other Mac pings every 30 s).

## What works on a machine's agents

Each route below works with a namespaced id. Its other ids (`projectId` in a body, `agent` or
`project` in a query) may be namespaced too.

| Area | Routes |
| --- | --- |
| Transcript and composer | `GET /api/agents/:id/entries`, `POST /api/agents/:id/messages` (queued when busy), `POST /api/agents/:id/attachments`, `GET /api/agents/:id/attachments/:file`, `GET /api/agents/:id/browser-shots/:file`, `GET /api/agents/:id/commands`, `GET /api/agents/:id/produced`, walkthrough reads |
| Control | `POST /api/agents/:id/stop`, `POST /api/agents/:id/seen`, `POST /api/agents/:id/new-session`, `POST /api/approvals/:id`, `POST /api/conversations/:id/stop` |
| Model picker | `PATCH /api/agents/:id` with only `model`, `effort` and `serviceTier`; anything else is 403 from the other Mac |
| Terminals | `POST /api/terminals` `{ projectId: <namespaced> }` opens a shell there. `DELETE /api/terminals/:id` and `GET /api/terminals/busy` take mixed ids. The socket `/ws/terminal/<namespaced id>` is relayed byte for byte, with flow control: while either side has more than 1 MB waiting to go out, the relay stops reading the other side until it drains below 256 KB. So a slow page or a slow LAN never grows memory, and on the machine the terminal pauses its shell. Keystrokes sent before the machine's terminal opens wait, up to 1 MB. |
| Changes | `GET /api/git/status`, `GET /api/git/diff`, `GET /api/files/tree`, `GET /api/files/read`, `GET /api/files/list`, with `?agent=` or `?project=` namespaced |
| Work | `GET /api/work?project=<namespaced>`, `GET /api/work/changes`, `GET /api/work/diff`. `GET /api/work` with no project lists this Mac's projects only. |

### When a forwarded request fails

The answer is `{ error, code }` (`MachineRequestError`):

| Status | `code` | Meaning |
| --- | --- | --- |
| 502 | `machine-unreachable` | No answer, or no answer in time. |
| 502 | `local-network-blocked` | macOS blocked the connection. |
| 502 | `machine-revoked` | The other Mac refused the token. The machine turns `revoked`. Its 401 is never passed on, because the page would read it as its own key failing. |
| 502 | `update-needed` | The machine is in `update-needed`. |
| 404 | `machine-gone` | The id names a machine that is no longer paired here. |

The other Mac's own answers (404 for an unknown agent, 403 for a field it refuses, and so on) are
passed through as they are.

**Every other route** with a machine's id is refused here, without calling the other Mac, as 403
`{ error, code: 'remote-not-allowed' }`. The error reads "That can't be done from here on an agent
on <machine name>. Use PodCode on that Mac."

The refused routes include:

- channels (create, change, remove) and the archive of removed agents;
- the SuperAgent's own routes, the profile, app settings, storage, pairing and devices.

Since ACH-93 (ACH-D128, ACH-D129, ACH-D132), changing any of an agent's settings, renaming and
removing a project, deleting a walkthrough and work cleanup are passed on like any machine request,
by their namespaced ids. A models refresh for a machine is `POST /api/models/refresh` with
`{ machineId }`; without it, it refreshes this Mac's lists as before. Offer each only where
`machines[].capabilities` lists it: `agents:edit` (an agent change beyond model, effort and service
tier), `projects:edit`, `walkthroughs:delete`, `work:cleanup` and `models:refresh`. Against a
machine without it this Mac answers 409 `not-supported` itself; a model, effort or service tier
change still works there. On a machine's SuperAgent only model, effort and service tier change; the
rest is 403 `super-not-allowed` from that Mac.

An agent's memory, dreams and soul proposal are passed on since ACH-100 (ACH-D130), and its
`memory`, `dream` and `soulProposal` events reach this Mac's page with the agent's id namespaced
(its dreams without their user.md part).

The routes are the ACH-85 classification: `REMOTE_ROUTES` and `LOCAL_ONLY_ROUTES` in
server/remoteRoutes.ts.

### Creating and deleting agents there, adding its projects (ACH-92, ACH-D127, ACH-D128)

Offer these only when `machines[].capabilities` lists them. `machines[].engines` is that Mac's
engines (path, version, installed or not), for the New agent dialog's Engine row.

| Do | Call on this Mac | Answer |
| --- | --- | --- |
| New agent on a machine | `POST /api/agents` with `MachineCreateAgentRequest` (shared/machines.ts): `machineId` plus every field of a local create. Ids in it are that machine's namespaced ids (`projectIds`, `projectId`, `mentionHints[].id`); `projectIds: null` is all of its projects. | 201, the new agent, namespaced and tagged with the machine. It also arrives on the feed like any of that machine's agents. A key that is not a create field is 403 `field-not-allowed` from the other Mac. |
| Delete one of its agents | `DELETE /api/agents/<namespaced id>`, with `?worktree=keep` (the default), `remove` or `discard`. | 204. Its SuperAgent is 403 `super-not-allowed`. |
| Add one of its folders as a project | `POST /api/projects` with `MachineAddProjectRequest`: `machineId`, `path` (a real folder in that Mac's home), `name?`. | 201, the project, namespaced. A refused folder is 400 (404 for `folder-not-found`) with its `RemoteFolderError` code. |
| Pick that folder | `GET /api/machines/:id/folders?path=`, local only, passed on to its `GET /api/remote/folders`. | `RemoteFolderListing` with that Mac's paths; folders only. The same folder codes. |
| Its removed agents (ACH-94) | `GET /api/machines/:id/archive`, local only, passed on to its `GET /api/archive/agents`. Offer it where `capabilities` lists `archive`. | `ArchivedAgent[]` with `id` and `projectId` namespaced and `machine` set, as its live agents were; never its SuperAgent's. 409 `not-supported` from a machine without `archive`. `GET /api/archive/agents` stays this Mac's own. |
| Its Pull requests (ACH-97) | `GET /api/machines/:id/prs?refresh=1` and `GET /api/machines/:id/prs/detail?repo=&number=&refresh=1`, local only, passed on to its `/api/github/prs` routes (only those query keys). Offer where `capabilities` lists `prs`. | `PrPageData` with each PR's `agentId` and `projects[].id` namespaced; `PrDetail` as it is. Read with that Mac's GitHub login. |
| Its engines' usage (ACH-97) | `GET /api/machines/:id/usage/:engine` and `POST /api/machines/:id/usage/:engine/refresh`, local only, passed on to its `/api/usage` routes. Offer where `capabilities` lists `usage`. | `EngineUsage`, read with that Mac's engine logins; its own 404 for an engine without usage there. |

`machineId`, or a namespaced id among the body's ids, is what sends a create or a project add to
that machine. With `machineId` the request goes there or is refused, never to this Mac: an unknown
machine is 404 `machine-gone`, and a `machineId` that is not text or does not match every id in the
body is 400 `remote-not-allowed`. Without either, the same routes act on this Mac as before. The
server removes `machineId` and the id prefixes before passing the request on.

When the machine cannot take the request, this Mac answers with its own code instead of passing an
answer through: 502 `machine-unreachable`, `local-network-blocked`, `machine-revoked` or
`update-needed` as for every machine request (502 `machine-unreachable` too while its first hello
has not answered), and 409 `not-supported` when its PodCode is from before ACH-92 (no capability in
its hello), so an older Mac's 404 is never read as "not found".

### This Mac's agents message a machine's agents (ACH-112, ACH-D128)

An agent's comms tools take a machine's agents by their namespaced ids (server/pairedMail.ts):

- `list_agents` adds each paired machine's agents, with `machine` (its name) and `canMessage`:
  false for a machine's SuperAgent, and while the machine is not connected or its hello lacks
  `messages`. A machine's agents share no project with this Mac's, so awareness `project` cannot
  apply to them: they are listed unless awareness is `off` (an agent on every project and the
  SuperAgent see them anyway).
- `send_message` and `delegate_task` to `<machineId>--<id>` are checked here as for a local agent
  (turn, plan-only, lead, paused, the conversation's budget), then sent to the machine's
  `POST /api/remote/messages` with a new id, tried twice with the same id within the tool's 10 s.
  The receipt is this Mac's copy of the message (`<machineId>--<its id>`), in the conversation a
  local message would join, so whether the user asked for the work (the SuperAgent's holds and
  wake budget) carries over to the answers. Its status follows the machine's feed. No decision
  hint goes along, and a delegation's project code and issue stay here (the handoff text names the
  issue; its report is logged on it here).
- The machine's agent's answer arrives on the feed (or from the pending list after a connect). This
  Mac keeps its own copy (`<machineId>--<id>`, from the namespaced agent, in the conversation of the
  message it answers) and delivers it as a turn like any message, then tells the machine it was
  collected. Anything that does not answer a message this Mac's agent sent that agent is refused.
  A report on a delegation is logged on its issue here. The machine counts its own budget for the
  thread too.
- `reply` to such a copy goes back to the machine as an answer; `read_transcript` (the
  SuperAgent's) reads `GET /api/agents/:id/entries` there, by namespaced id or by a name no agent
  here has.
- Errors are the agent's tool error: not connected yet, unreachable, no longer accepted (the machine
  turns `revoked`), an older PodCode there (no `messages`), or the machine's own refusal as it
  worded it. Nothing is kept here as sent when it failed.
- The merged state shows these messages once: as this Mac's copies, never also as the machine's.

## Local Network permission (laptop only)

- **The check:** the Machines page calls `GET /api/remote/local-network` (ACH-85, `?fresh=1` to
  re-check) and gates "Add a machine" on it (ACH-D124). The host's Remote access page never
  probes.
- **The packaged app** declares `NSLocalNetworkUsageDescription` (package.json, `build.mac.extendInfo`).
  PodCode does not use Bonjour, so it has no `NSBonjourServices`.
- **Opening the setting:** in the desktop app, `window.podcodeDesktop.system.openLocalNetworkSettings()`
  opens System Settings > Privacy & Security > Local Network. It resolves `false` outside macOS.

### In the desktop app: LAN connections go through main (ACH-89)

macOS grants Local Network separately to each code identity.

- The user's "PodCode" switch covers the app, `com.agentscode.app`.
- It does not cover the PodCode Helper (`com.agentscode.app.helper`). The server runs in that
  Helper as an Electron utility process.
- The Helper never shows a prompt of its own, so on a new user's Mac every LAN connection it made
  failed with `EHOSTUNREACH`.

So in the desktop app the server never opens a socket to a machine itself:

1. **The server asks main for a relay.** It sends `{ machineId, host, port }` over parentPort
   (server/lanProtocol.ts, server/lanClient.ts). `machineId` is null while pairing with a link's
   address.
2. **Main checks and listens.** It answers with a port on **127.0.0.1** (electron/lanRelay.ts). It
   does so only if the address passes `checkBindAddress` (Tailscale or private LAN) and, for a
   paired machine, the machine is in the list the server last sent, is not revoked, and is still at
   that address.
3. **Main relays.** Each connection to that port is piped to the machine by main, the app macOS
   knows, with stream backpressure both ways.
4. **Every connection opens with the relay's secret.** Main gives each relay 32 random bytes with
   its port. HTTP, the event feed and terminal sockets all connect to the relay port and write the
   secret first, through `createConnection` on the HTTP client and on both WebSocket clients. Main
   reads exactly 32 bytes within 2 s and compares them in constant time. It dials the machine only
   on a match, then strips the secret. Anything else is dropped before main dials, so other
   processes on this Mac cannot use the relay.
5. **Requests keep the machine's own headers.** After the secret, each connection carries the
   machine's own `Host` header and the device token, so the other Mac's checks see nothing
   different. Relayed HTTP requests use one connection each, with no keep-alive pool.

Main enforces these rules:

- **Every new connection is checked again:** the machine is still paired and not revoked, at the
  same address, and the address is still private. Otherwise main refuses it and closes the relay.
- **Relays close by themselves:** on remove, revoke or a change of address, as soon as the server's
  machine list says so, and after 60 s with no open connection (15 s for a pairing relay, which also
  closes when pairing ends). A new one is made on demand.
- **Errors still say why:** a new relay first reaches the machine once, so the server still learns
  `EHOSTUNREACH`, `ECONNREFUSED` or `ETIMEDOUT`, and the machine states stay right.
- **Nothing about a relay is logged,** its port and secret least of all.

The Local Network check (`GET /api/remote/local-network`) runs in main the same way, so it measures
`com.agentscode.app`, the identity the user can allow.

Outside the desktop app (`npm run dev`, tests, or a server the app did not start), the server
connects directly as before. In the desktop app it never does: if main does not answer within 8 s,
the connection fails with `ETIMEDOUT` and the machine backs off. Falling back to the Helper would
bring the bug back.
The Helper's plist is deliberately left without `NSLocalNetworkUsageDescription`: the fix is not
to make the Helper ask, but for the app to make the connection.

## Where the token is kept

`<data folder>/machines.json`, mode 0600, holds each machine's id, name, host, port, device id and
token. The token is sealed when it can be:

- **In the desktop app,** the server asks the app's main process to seal it with Electron
  `safeStorage`. On macOS that key is held in the Keychain under the app's signature, so the file
  alone (or an agent reading it) gets only an encrypted blob. The entry is marked
  `"seal": "safeStorage"`.
- **Without the desktop app** (`npm run dev`, or a server the app did not start), `safeStorage` is
  out of reach. The token is kept in the 0600 file as it is (`"seal": "none"`), the same protection
  as remote.json on the host.
- **A sealed token** can only be opened while the desktop app runs the server. Otherwise that
  machine shows `unreachable` with a message saying so, and is retried with backoff. A slow
  answer from the app at start does not leave it stuck.

Removing a machine deletes its entry. Revoking the device stays a host-side action.
