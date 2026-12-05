// ACH-304: with rust.json giving "usage" to Rust, the tracker asks podcode-core's
// GET /api/usage/:engine/read and keeps the state; Rust's error is shown as Rust worded it, and
// when Rust does not answer, this process reads itself. The fallback reads here are contract-mode
// refusals and a missing Codex, so no real login is ever touched.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { EngineInfo, EngineKind } from '../shared/types.ts';
import { CONTRACT_NO_READ, readThroughRust, UsageError, UsageTracker } from '../server/usage.ts';

const KEY = 'k'.repeat(64);

/** A stand-in front door: each request is logged and answered by `answer`. */
async function frontDoor(answer: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ base: string; seen: { url?: string; key?: string }[]; close: () => void }> {
  const seen: { url?: string; key?: string }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, key: req.headers['x-podcode-user'] as string | undefined });
    answer(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
}

const json = (body: unknown) => (_req: http.IncomingMessage, res: http.ServerResponse) => {
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
};

const installed = (): Record<EngineKind, EngineInfo> => {
  const info: EngineInfo = { available: true, path: null, version: '1.0.0' };
  return { claude: info, codex: info, orcacode: info, antigravity: info };
};

test('Rust\'s windows are the read, asked with the user key', async () => {
  const door = await frontDoor(json({ windows: [{ usedPercent: 7, minutes: 300, resetsAt: 1800000000000 }, { usedPercent: 33, minutes: 10_080, model: 'gpt-x' }] }));
  try {
    const windows = await readThroughRust({ base: door.base, key: () => KEY }, 'codex');
    assert.deepEqual(windows, [{ usedPercent: 7, minutes: 300, resetsAt: 1800000000000 }, { usedPercent: 33, minutes: 10_080, model: 'gpt-x' }]);
    assert.deepEqual(door.seen, [{ url: '/api/usage/codex/read', key: KEY }]);
  } finally {
    door.close();
  }
});

test('Rust\'s error is thrown as this process would have thrown it', async () => {
  const door = await frontDoor(json({ error: 'Sign in with codex login, then refresh usage.', unavailable: true }));
  try {
    await assert.rejects(readThroughRust({ base: door.base, key: () => KEY }, 'codex'), (error: UsageError) => error instanceof UsageError && error.unavailable && error.message === 'Sign in with codex login, then refresh usage.');
  } finally {
    door.close();
  }
});

test('anything but Rust\'s answer reads as no answer', async () => {
  const answers = [
    (_req: http.IncomingMessage, res: http.ServerResponse) => { res.statusCode = 404; res.end('Not found'); },
    (_req: http.IncomingMessage, res: http.ServerResponse) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html>'); },
    json({ windows: [{ usedPercent: 'x', minutes: 300 }] }),
    json({ something: 'else' }),
  ];
  for (const answer of answers) {
    const door = await frontDoor(answer);
    try {
      assert.equal(await readThroughRust({ base: door.base, key: () => KEY }, 'claude'), null);
    } finally {
      door.close();
    }
  }
  const door = await frontDoor(json({ windows: [] }));
  try {
    assert.equal(await readThroughRust({ base: door.base, key: () => undefined }, 'claude'), null, 'no key: nothing is asked');
    assert.equal(door.seen.length, 0);
  } finally {
    door.close();
  }
});

test('when Rust does not answer, the tracker reads in-process', async () => {
  const door = await frontDoor((_req, res) => { res.statusCode = 404; res.end(); });
  try {
    const tracker = new UsageTracker(installed, undefined, { contract: true, rust: { base: door.base, key: () => KEY } });
    assert.deepEqual(await tracker.usage('claude', true), { windows: [], error: CONTRACT_NO_READ, unavailable: true });
    assert.deepEqual(await tracker.usage('codex', true), { windows: [], error: 'Codex is not installed.', unavailable: true });
    assert.deepEqual(door.seen.map(s => s.url), ['/api/usage/claude/read', '/api/usage/codex/read']);
  } finally {
    door.close();
  }
});

test('the tracker keeps Rust\'s read and its error, as with its own', async () => {
  let answer: unknown = { windows: [{ usedPercent: 42, minutes: 300 }] };
  const door = await frontDoor((req, res) => json(answer)(req, res));
  try {
    const tracker = new UsageTracker(installed, undefined, { contract: true, rust: { base: door.base, key: () => KEY } });
    const first = await tracker.usage('claude', true);
    assert.deepEqual(first.windows, [{ usedPercent: 42, minutes: 300 }]);
    answer = { error: 'Claude usage updates after your next Claude message.', unavailable: false };
    const second = await tracker.usage('claude', true);
    assert.deepEqual([second.windows, second.error, second.unavailable], [[{ usedPercent: 42, minutes: 300 }], 'Claude usage updates after your next Claude message.', undefined]);
  } finally {
    door.close();
  }
});
