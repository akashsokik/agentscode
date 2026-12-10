# Desktop channel (ACH-331, R13a)

Status: library only. `desktop_channel.rs` is exported from `lib.rs`; it is not registered in
`main.rs`. Electron still starts the existing utility process and current front-door stdin still
accepts `{"userKey":"…"}`. R13 must replace those bindings together. No Electron, server, renderer
or preload behavior changes in this slice.

## Transport and framing

Electron main spawns its own `podcode-core` with piped stdin/stdout. Main writes to the child's
stdin; core writes to stdout. Only that inherited pipe is trusted: this is not an HTTP route,
remote-machine capability or agent tool. The browser bridge stays on its existing authenticated
WebSocket, `/browser-bridge`, with its bridge token. It is not multiplexed here.

Every frame is a UTF-8 JSON object followed by LF, at most 65,536 bytes before LF. CRLF is accepted
as JSON trailing whitespace. Embedded newlines are JSON string escapes. Reads may contain part
of a frame or many frames. No length prefix, blank lines, ready text or logs occur on this stream.
In R13, diagnostics (including the current `podcode-core listening ...` line and TS child output)
must go to stderr; stdout becomes exclusively the protocol. Raw frame bodies, keys, relay
secrets and safeStorage inputs/outputs must never be logged. The library's errors and Frame
Debug output contain no payloads or ids.

```json
{"v":1,"kind":"request","id":"core-1","payload":{"type":"podcode:secret","op":"seal","data":"example"}}
{"v":1,"kind":"reply","id":"core-1","payload":{"type":"podcode:secret","ok":true,"data":"base64"}}
{"v":1,"kind":"event","payload":{"type":"podcode:renderer-error","error":null}}
```

`kind` is `request`, `reply` or `event`. Requests/replies require a nonempty string id of at most
128 UTF-8 bytes; events omit it. Core generates monotonically increasing `core-N` ids, never
reused on a connection. Main should generate `main-N`. Reply ids belong to the requesting peer;
reply matching also checks the payload's `type`. Unknown, duplicate, wrong-channel and late replies
are ignored. Unknown versions, unknown envelope fields, unsupported payload types, malformed JSON,
invalid UTF-8, oversized frames and EOF mid-frame close the channel. Payloads retain their existing
parentPort fields except `id`, which moves to the envelope. Payload `id` is rejected to avoid two
competing correlation fields. The future main adapter reinserts the envelope id before calling an
existing handler and removes it from its reply. Payloads are held as RawValue, so escaped lone UTF-16 surrogates in JS renderer strings survive
framing byte for byte. `payload_value()` is optional and refuses those values without changing them.
Each handler still validates its operation and data;
the transport only validates the envelope and channel name.

## Channels and timeouts

| Direction | Kind / payload type | Payload and behavior |
| --- | --- | --- |
| Core to main | request `podcode:user-token` | `{token,relayKey}`: each 64 lowercase hex digits. Main installs the request-header hook (the token only) before replying `{type:"podcode:user-token",ok:true}` with the same id, and passes both to the server on its stdin line. The relay key never reaches a window: `POST /__core/desktop` requires it (`x-podcode-relay`) beside the user's key, so only the server main started can ask for sealing or LAN relays (ACH-421). Core's `publish_keys` waits up to 3 s for that acknowledgement. |
| Main to core | request `podcode:user-token?` | Core answers `{type:"podcode:user-token",token}` with the query id, using the same in-memory key. For an already ready connection this supports reinstallation after reload; it does not rotate the key. |
| Core to main | request `podcode:lan` | `op:"relay",machineId:string|null,host,port`, or `op:"probe",fresh:boolean`. Deadline 8 s, matching `LAN_TIMEOUT_MS`. |
| Main to core | reply `podcode:lan` | `{ok:true,port?,secret?,status?}` or `{ok:false,error,code?}`, unchanged from `LanReply`. A relay's secret is 32 bytes in base64url. Main remains responsible for paired-address/private-network checks and opening sockets under the app's Local Network permission. |
| Core to main | event `podcode:lan` | `op:"machines",machines:[{id,host,port,active}]`, or `op:"done",host,port`. No reply. Revocation/address changes close old relays in main; done closes the pairing relay. |
| Core to main | request `podcode:secret` | `op:"seal"|"open",data:string`. Deadline 3 s, matching `SEAL_TIMEOUT_MS`. At most 4096 UTF-16 input units, as main's current `answerSecret` requires. |
| Main to core | reply `podcode:secret` | `{ok:boolean,data?:string}`. Only `ok:true` with nonempty string data succeeds. Missing/empty/non-string data, refusal, timeout, disconnection or I/O failure becomes `None` in ChannelSealer, matching TS's `null`. |
| Main to core | event `podcode:renderer-error` | `error:null` clears the current page's error, otherwise `{kind:"uncaught"|"gone",message,source?,at}`. The future core handler applies the same validation/caps as `rendererErrorFrom` and updates health. Main replays its current error when a new core starts. |

The Rust transport returns LAN reply payloads unchanged; it does not yet implement `MachineRoute`.
R12's consumer must preserve the current `parentPortLan` behavior: missing relay answers mean
`ETIMEDOUT`; refusal uses the supplied code or `ERELAYREFUSED`; success needs a valid port and
32-byte decoded secret. It connects to `127.0.0.1` and sends that prefix first, while preserving the
paired machine's HTTP Host and token. It must **never** fall back to a direct LAN socket after a
relay failure. A failed/timed-out probe produces the existing unknown/ambiguous status with the
current clock time. These are consumer obligations, not behavior added by this transport slice.

safeStorage stays in Electron main. It checks app readiness and encryption availability, seals
using `encryptString` and base64, and opens using `decryptString`. The Rust Sealer seam is object
safe: `kind() -> SealKind`, `seal/open(&str) -> SealFuture (output Option<String>)`. `ChannelSealer::new` uses
`SealKind::SafeStorage` and the fixed 3 s timeout. `SealKind`, `SealFuture` and `Sealer`
are re-exported from `remote_store` (ACH-328), so `ChannelSealer` implements the exact
trait consumed by `MachineStore`. The module does not write machines.json or decide
plaintext fallback. Existing MachineStore policy
remains: inability to seal can use the protected 0600 plaintext record, while inability to open an
already sealed token must not invent a token or treat ciphertext as plaintext.

## Startup and lifetime

1. Main attaches pipe readers before starting core requests and keeps the child stdin open.
2. Core creates its fresh UserKey in memory, installs its request/event consumer and calls
   `publish_user_key`. The key is never an argv/env value or a file. Main installs its header hook
   and acknowledges. An unsuccessful acknowledgement/timeout aborts startup; there is no unauthenticated
   listener fallback. R13 must await this success **before binding or answering the public API**.
3. Core can now accept requests. Main's existing health/readiness checks still determine whether
   to show the renderer. A key-query arriving during startup is answered with the same key but is
   not a substitute for the core-initiated publication acknowledgement.
4. Main sends renderer error state and core sends the current paired-machine list. Main retains
   safeStorage and LAN relay ownership for the whole connection.

`Client::connect(reader, writer)` returns the cloneable client, a bounded incoming request/event
receiver and the owning `Connection`. R13 supplies stdin/stdout exactly once and keeps Connection
alive. Its shutdown task selects `client.closed()` alongside signals/process failures. Stdin EOF
means main died and must trigger the existing ordered core shutdown (stop accepting, stop work,
release relays/resources, exit), preserving ACH-253. No channel operation exits the process itself.
Conversely, core death/EOF tells main to discard the key and pending calls, close that child's
relays, and apply its existing failure/restart UI. A restarted child gets a new connection, key,
request counter and machine/error replay. No pending request survives restart.

Every request deadline includes waiting for the serialized writer, write/flush, and response.
Cancelling or timing out after a complete write removes its pending entry; late replies are ignored
and operations are not automatically retried. Cancellation during a partial write closes the
channel, because another frame cannot safely follow a truncated JSON line. A broken writer,
protocol error or EOF fails all pending calls. Dropping Connection cancels its reader and pending
calls; owners should also drop their Client clones to release both pipe halves. At most 128
outgoing calls and 32 incoming request/events are retained. A full outgoing table returns Busy;
a full/dropped incoming consumer closes the connection instead of blocking reply dispatch.
The binding must continuously drain the incoming receiver and supervise channel termination.

In attached/headless mode there is no parent pipe. Keep the existing separate policies: login-link
user authentication, direct LAN access, plainSealer's 0600 storage, and the token-authenticated
browser WebSocket. Do not instantiate this client over inherited closed stdin for headless mode.

## Evidence and checks

Sources at the slice base: `server/index.ts`, `server/userAuth.ts`, `server/lanProtocol.ts`,
`server/lanClient.ts`, `server/machineSecrets.ts`, `server/machineStore.ts`,
`shared/rendererErrors.ts`, `electron/main.ts`, `electron/lanRelay.ts`; see also PLAN §4.7 and
inputs/inventory-edges-check §4/§6. The new envelope, key acknowledgement, bounds and disconnect
rules are the R13 protocol design; they are not claimed as existing TS behavior.

`testdata/desktop-channel/oracle.mjs` calls the real TypeScript parentPortSealer and parentPortLan
against an in-memory peer. It records secret success/refusal/invalid-result/timeout semantics, LAN
requests/replies, machine/done notifications, renderer clear/error payloads and exported constants.
IDs are normalized away because the envelope owns them. It does not invoke safeStorage, create
LAN sockets, call providers or start Electron. Rust tests consume these committed fixtures; codec
and concurrency tests add fragmented/coalesced reads, out-of-order/late replies, timeout/cancellation,
key acknowledgement, pending limits and disconnect behavior.

```sh
node --import ./tests/isolate.ts rust/podcode-core/testdata/desktop-channel/oracle.mjs --check
cargo test --locked --manifest-path rust/Cargo.toml -p podcode-core
cargo clippy --locked --manifest-path rust/Cargo.toml -p podcode-core --all-targets -- -D warnings
```

Full checks go through `scripts/heavy.mjs`; typecheck and npm test also run with isolated homes and
no Git identity. There is no live desktop or installed-app verification in this library slice.
