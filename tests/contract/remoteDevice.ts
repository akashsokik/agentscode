// ACH-552: the contract listener binds only to loopback. Send the simulated LAN
// Host header so these checks exercise the same boundary as a paired device.
import assert from 'node:assert/strict';
import http from 'node:http';
import { freePort, type Target } from './target.ts';

export const STANDS_FOR = '100.64.0.7';

type Answer = { status: number; headers: http.IncomingHttpHeaders; text: string; json: any };

/** One request to the LAN listener, as a paired device sends it: its Host is the listener's address. */
export function device(port: number, method: string, route: string, options: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: route, agent: false,
      headers: { Host: `${STANDS_FOR}:${port}`, ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Turns remote access on at a free port: the LAN port. */
export async function turnOn(t: Target): Promise<number> {
  const port = await freePort();
  const on = await t.http('PATCH', '/api/remote', { enabled: true, port });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.json.state, 'listening', on.text);
  assert.equal(on.json.url, `http://${STANDS_FOR}:${port}`);
  return port;
}

export async function pairingLink(t: Target): Promise<string> {
  const made = await t.http('POST', '/api/remote/pairing');
  assert.equal(made.status, 201, made.text);
  assert.equal(made.headers.get('cache-control'), 'no-store', 'shown once, never cached');
  return made.json.link as string;
}
