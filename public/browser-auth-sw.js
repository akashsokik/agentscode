/* No cookies, URL credentials, or page-global token. IndexedDB and this worker are
 * scoped to the exact origin (scheme, host AND port). Electron never registers it. */
const database = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('podcode-browser-auth', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('session');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function session(token) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('session', token === undefined ? 'readonly' : 'readwrite');
      const store = tx.objectStore('session');
      const request = token === undefined ? store.get('token') : store.put(token, 'token');
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  if (event.data?.type !== 'podcode:sign-in' || !/^[a-f0-9]{64}$/.test(event.data.token)) return;
  event.waitUntil((async () => {
    const client = await self.clients.get(event.source?.id);
    if (!client || new URL(client.url).origin !== self.location.origin) return;
    await session(event.data.token);
    event.ports[0]?.postMessage({ ok: true });
  })());
});
// A destination worker also receives navigations FROM hostile origins. Never
// infer the initiator from any destination/replaced client (including client IDs).
async function trustedInitiator(event) {
  const request = event.request;
  const trusted = client => client && new URL(client.url).origin === self.location.origin;
  if (request.mode !== 'navigate') {
    return !!event.clientId && trusted(await self.clients.get(event.clientId));
  }
  // Check original browser metadata before rebuilding the Request: rebuilding
  // launders Sec-Fetch-Site to same-origin. same-site is NOT same-origin (ports).
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') return false;
  if (site === 'none') return false;
  // Chromium omits Sec-Fetch-Site from FetchEvent headers, and navigation
  // client IDs cannot prove who initiated a navigation: a hostile popup can
  // navigate a trusted opener. Require genuine original same-origin referrer
  // evidence matching a controlled app window, never a destination client ID.
  // Missing/ambiguous evidence (including no-referrer navigations) fails closed.
  const referrer = request.referrer;
  if (!referrer || new URL(referrer).origin !== self.location.origin) return false;
  return (await self.clients.matchAll({ type: 'window' })).some(client => client.url === referrer);
}
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  // Never attach credentials to another origin, static assets, previews, or redirects.
  if (url.origin !== self.location.origin || !url.pathname.toLowerCase().startsWith('/api/')) return;
  event.respondWith((async () => {
    if (!await trustedInitiator(event)) return fetch(event.request);
    const token = await session();
    const headers = new Headers(event.request.headers);
    if (token) headers.set('x-podcode-user', token);
    return fetch(new Request(event.request, { headers, mode: 'same-origin', credentials: 'omit', redirect: 'error' }));
  })());
});
