#!/usr/bin/env node
// What a window reconnecting costs the server (ACH-238): bytes sent and server CPU for the old reload
// (every transcript the window ever opened, whole) against the resume (only those on screen, from an
// entry 100 back). Synthetic transcripts sized like a busy day's, in a temp data dir it removes; the
// server runs in this process (the client reads bodies as bytes, so its own cost stays out of the CPU).
// Usage: node scripts/reconnect-bench.mjs [--shown 2]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';

const arg = name => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const shownCount = Number(arg('--shown')) || 2;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-reconnect-bench-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const store = new Store(path.join(dir, 'data'));
store.load();
const sizes = [60, 24, 18, 17, 16, 5, 4, 4, 3, 2, 1, 1];
const ids = sizes.map((_, i) => `agent${i}`);
for (const [i, mb] of sizes.entries()) {
  const id = ids[i];
  store.agents.set(id, { id, name: `Agent ${i}`, projectIds: [] });
  const out = fs.openSync(path.join(dir, 'data', 'transcripts', `${id}.jsonl`), 'w');
  let size = 0, n = 0;
  while (size < mb * 1e6) {
    let chunk = '';
    for (let k = 0; k < 200; k++, n++) {
      const kind = n % 3 === 0 ? 'agent' : 'tool';
      chunk += `${JSON.stringify({ id: `${id}-${n}`, agentId: id, kind, ts: 1796400000000 + n, text: 'x'.repeat(200 + (n % 7) * 300), ...(kind === 'tool' ? { tool: { name: 'Bash', input: { command: 'ls' }, result: 'y'.repeat(1500 + (n % 5) * 800) } } : {}) })}\n`;
      if (n % 4 === 0) chunk += `${JSON.stringify({ id: `${id}-${n}`, agentId: id, done: true })}\n`;
    }
    fs.writeSync(out, chunk);
    size += Buffer.byteLength(chunk);
  }
  fs.closeSync(out);
}
const engine = { available: false, path: null, version: null };
const manager = new AgentManager(store, new Hub(), { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
manager.init();
const key = new UserKey();
const server = createApp(manager, undefined, undefined, key).listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async url => Buffer.byteLength(Buffer.from(await (await fetch(base + url, { headers: { [USER_HEADER]: key.token } })).arrayBuffer()));
const measure = async (label, urls) => {
  const cpu0 = process.cpuUsage(); const t0 = performance.now();
  const bytes = (await Promise.all(urls.map(get))).reduce((a, b) => a + b, 0);
  const cpu = process.cpuUsage(cpu0); const ms = performance.now() - t0;
  console.log(`${label.padEnd(58)} ${(bytes / 1e6).toFixed(2).padStart(6)} MB  ${((cpu.user + cpu.system) / 1000).toFixed(0).padStart(5)} ms CPU  ${ms.toFixed(0).padStart(5)} ms wall  (${urls.length} requests)`);
};
console.log(`${sizes.length} synthetic transcripts: ${sizes.join(', ')} MB; ${shownCount} on screen`);
const reload = ids.map(id => `/api/agents/${id}/entries`);
await measure('old reconnect, cold cache (every transcript, whole)', reload);
await measure('old reconnect, warm cache (ACH-231 merged)', reload);
// The window's lists, as the last full load left them; anchors RESUME_OVERLAP (100) back.
const lists = await Promise.all(ids.slice(0, shownCount).map(async id => (await (await fetch(`${base}/api/agents/${id}/entries`, { headers: { [USER_HEADER]: key.token } })).json())));
const resume = ids.slice(0, shownCount).map((id, i) => `/api/agents/${id}/entries?${new URLSearchParams({ from: lists[i][Math.max(0, lists[i].length - 100)].id })}`);
await measure(`new reconnect (${shownCount} on screen, from 100 back)`, resume);
server.close();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
