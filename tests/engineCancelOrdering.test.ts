import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { startEngineHub } from './contract/engine/hub.ts';

test('ACH-522: ACP cancellation reaches the hub before a host can retire the completed process', { timeout: 15_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach522-cancel-'));
  const hub = await startEngineHub({ dir });
  // Deterministic fast-host boundary: the process disappears at the write of the cancelled
  // prompt response. Notification over the separate hub socket must already have left it.
  const preload = path.join(dir, 'retire-on-response.mjs');
  fs.writeFileSync(preload, `const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...args) => {
  if (String(chunk).includes('"stopReason":"cancelled"')) process.exit(0);
  return write(chunk, ...args);
};\n`);
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href,
    path.join(import.meta.dirname, 'contract/engine/stub.mjs'), 'agy', 'acp'], {
    cwd: dir, env: { ...process.env, ...hub.env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.resume();
  const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: dir, mcpServers: [] } });
    send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { prompt: [{ type: 'text', text: 'Hold this turn' }] } });
    const turn = await hub.nextTurn({ engine: 'agy' }, 5_000);
    send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: turn.sessionId } });
    assert.equal(await turn.cancelled, 'cancel', stderr);
    assert.deepEqual(await exited, [0, null], stderr);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
