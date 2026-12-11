# Local browser authentication

Localhost cookies are shared by **all ports** on a host. HttpOnly, SameSite, Secure,
Partitioned cookies, or a dedicated localhost name do not make a bearer cookie safe
from an unrelated server on another port. PodCode therefore never accepts cookies
as user authentication (including cookies issued by older versions).

## Browser flow

- The server prints a one-use `/login?code=…` link, addressed to the page's origin:
  the API port when serving a production build, or the Vite port during development.
- `/login` redeems the code and returns a non-cacheable, non-frameable bootstrap
  page with `Referrer-Policy: no-referrer`. It removes the code from history, clears
  the old cookie, and gives a **separate, random, 12-hour browser session** to the
  origin's service worker using a message channel. The Electron run key is never
  sent to the browser. Tokens are not placed in redirect URLs, fragments or cookies.
- `/browser-auth-sw.js` has root scope and saves the browser session in IndexedDB.
  Both the worker and storage are isolated by scheme, hostname **and port**.
  Sign-in waits for the storage transaction before navigating to the app.
- Before reading the session or reconstructing a request, the worker validates
  the initiator, not merely the destination. Controlled non-navigation requests
  require `event.clientId` resolved through `clients.get()` to this exact origin.
  Navigations use a separate policy: original `Sec-Fetch-Site`, when exposed,
  must not indicate cross-origin (even same-site ports are untrusted), and the
  original same-origin referrer must match an existing controlled window. Chromium
  does not expose that header in `FetchEvent`, so referrer evidence is mandatory
  even when client IDs are available. No navigation client ID (`clientId`,
  `replacesClientId`, or `resultingClientId`) is proof of the initiator: a hostile
  popup can navigate a trusted opener. Missing or ambiguous evidence fails closed,
  including no-referrer links and browser reloads of API documents.
  Refused requests pass through unchanged, without session injection or metadata
  reconstruction; hostile iframe/top-level navigations, including hostile-server
  redirects into the API, cannot borrow the stored browser credential.
- The worker authenticates only same-origin `/api/` requests with
  `x-podcode-user`, including ordinary fetches/uploads, native images and native
  navigation/downloads. It omits cookies and refuses redirects, so the explicit
  header cannot follow an API redirect to an untrusted server. Other origins and
  non-API requests are never given the token. Relative URLs keep working in Vite
  (which serves the public worker and proxies `/api`, `/login`, and `/ws`).
- WebSocket handshakes bypass service workers. Before each connection, the web
  client POSTs to the authenticated `/api/auth/socket-ticket` endpoint. Its random
  ticket is valid for 30 seconds, exactly one handshake, exactly one socket path,
  and exactly the issuing browser Origin. It travels in `Sec-WebSocket-Protocol`,
  not a URL; it cannot authenticate HTTP API calls. App, terminal and paired-machine
  browser-stream sockets use this flow. Reconnects mint fresh tickets. Under
  `"core": "rust"`, podcode-core issues the app socket's (`/ws`) tickets and checks its
  handshake itself, with the same rules (ACH-452); it passes a terminal's or a browser
  stream's ticket request to the TypeScript server, which still checks those sockets.

Electron does not register this worker or mint browser tickets: main still holds
its memory-only run key and injects the existing header. API clients can continue
using explicit `x-podcode-user` authentication. Remote device auth is unchanged.

## Operational notes and limitations

Browser use requires service workers and IndexedDB (supported on localhost secure
contexts). If storage/worker access is disabled, sign-in reports an error rather
than falling back to a cookie. A browser session expires after 12 hours or when the
server exits; obtain another terminal link. Existing browser cookies stop working
on upgrade; sign in again. Changing ports or switching `localhost`/`127.0.0.1`
requires a new sign-in. Browser storage contains the expiring browser credential,
not the Electron key. It can be removed with site-data controls.

This is origin isolation, not protection from same-origin XSS, a malicious browser
extension, local OS/profile access, or another process taking over the *same*
trusted origin after PodCode stops. Don't reuse the app's port for untrusted code.
Already-open sockets keep their existing lifetime (as Electron sockets do); ticket
expiry gates new handshakes, not established connections.

## Regression checks

`node --import ./tests/isolate.ts --test tests/userAuth.test.ts tests/remoteRoutes.test.ts tests/websocket.test.ts tests/remoteServer.test.ts`

`tests/userAuth.test.ts` includes isolated real-Chromium coverage via its debugging
protocol, with a temporary profile and ephemeral test servers: login, reload,
fetch, native image and download/navigation, successful socket ticket redemption,
replay rejection, hostile cross-port cookie/storage isolation, and a Vite-style
proxy. Hostile iframe and top-level navigations (direct and via redirects) are
checked against headers actually observed by the API server: every probe must
arrive without auth, not merely produce an unreadable CORS response. Same-origin
native image, iframe and explicit top-level API navigation remain authenticated;
app reload preserves the session for subsequent fetches. Ambiguous API-document
reloads and no-referrer links fail closed. A hostile popup opened by the signed-in
page navigating its trusted opener is also checked server-side for absent auth.
Route coverage also classifies the worker and socket-ticket endpoint local-only.
It uses macOS Chrome if installed; elsewhere set `PODCODE_TEST_CHROME` to a
Chromium executable (otherwise that browser test explicitly skips). No live app
or data is used. Unit/integration checks also cover legacy cookie rejection,
route-wide authorization, session/ticket expiry, wrong socket path/Origin, and
unchanged Electron header authentication.
