/** Socket handshakes cannot carry custom headers and do not pass through service workers.
 * A one-use, path+Origin-bound 30s ticket goes in the protocol header, never in a URL. */
export async function authenticatedSocket(url: string): Promise<WebSocket> {
  if (/\bElectron\//.test(navigator.userAgent)) return new WebSocket(url);
  const response = await fetch('/api/auth/socket-ticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: new URL(url).pathname }),
  });
  if (!response.ok) throw new Error('This browser is not signed in to PodCode. Use a new sign-in link.');
  const { ticket } = await response.json() as { ticket: string };
  return new WebSocket(url, `podcode-ticket.${ticket}`);
}
