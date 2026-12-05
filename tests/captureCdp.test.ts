import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import test, { type TestContext } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { connect } from '../scripts/capture-kit/cdp.ts';

type Request = { id: number; method: string; sessionId?: string; params: Record<string, unknown> };

async function mockChrome(t: TestContext, onRequest: (request: Request, socket: WebSocket) => boolean) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => { for (const client of server.clients) client.terminate(); return new Promise<void>(resolve => server.close(() => resolve())); });
  server.on('connection', socket => socket.on('message', data => {
    const request = JSON.parse(String(data)) as Request;
    if (onRequest(request, socket)) return;
    const result = request.method === 'Target.createTarget' ? { targetId: 'target' }
      : request.method === 'Target.attachToTarget' ? { sessionId: 'session' } : {};
    socket.send(JSON.stringify({ id: request.id, result }));
  }));
  await new Promise<void>(resolve => server.once('listening', resolve));
  const browser = await connect(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, 1000);
  t.after(() => browser.close());
  return browser;
}

test('CDP: a peer that never upgrades fails the handshake within its budget', async t => {
  const sockets = new Set<Socket>();
  const server = http.createServer();
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('upgrade', () => { /* Deliberately never answer the handshake. */ });
  t.after(() => { for (const socket of sockets) socket.destroy(); return new Promise<void>(resolve => server.close(() => resolve())); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  await assert.rejects(connect(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, 50), /did not open its connection within 50 ms/);
});

test('CDP: an unanswered command fails by name; a late reply cannot satisfy the next command', async t => {
  let delayed: { request: Request; socket: WebSocket } | undefined;
  const browser = await mockChrome(t, (request, socket) => {
    if (request.method !== 'Runtime.evaluate') return false;
    if (!delayed) delayed = { request, socket };
    else socket.send(JSON.stringify({ id: request.id, result: { result: { value: 42 } } }));
    return true;
  });
  const page = await browser.newPage();
  await assert.rejects(page.eval('never answers'), /No answer to Runtime.evaluate within 1000 ms/);
  delayed!.socket.send(JSON.stringify({ id: delayed!.request.id, result: { result: { value: 'late' } } }));
  assert.equal(await page.eval('answers'), 42);
});

test('CDP: disconnect rejects pending commands and further sends', async t => {
  const browser = await mockChrome(t, (request, socket) => {
    if (request.method !== 'Runtime.evaluate') return false;
    socket.close();
    return true;
  });
  const page = await browser.newPage();
  await assert.rejects(page.eval('disconnect'), /Chrome closed the connection/);
  await assert.rejects(page.eval('already closed'), /connection is closed/);
});

test('CDP: caller cleanup rejects pending commands immediately', async t => {
  let received!: () => void;
  const requestReceived = new Promise<void>(resolve => { received = resolve; });
  const browser = await mockChrome(t, request => {
    if (request.method !== 'Runtime.evaluate') return false;
    received();
    return true;
  });
  const page = await browser.newPage();
  const rejected = assert.rejects(page.eval('waiting'), /connection closed by caller/);
  await requestReceived;
  browser.close();
  await rejected;
});

test('CDP: navigation requires its load event and reports failures instead of silently timing out', async t => {
  const browser = await mockChrome(t, (request, socket) => {
    if (request.method !== 'Page.navigate') return false;
    if (request.params.url === 'http://fixture/loaded') {
      // The event can arrive before the command response.
      socket.send(JSON.stringify({ method: 'Page.loadEventFired', sessionId: request.sessionId }));
    }
    socket.send(JSON.stringify({ id: request.id, result: request.params.url === 'http://fixture/error' ? { errorText: 'net::ERR_FAILED' } : {} }));
    return true;
  });
  const page = await browser.newPage();
  await page.goto('http://fixture/loaded');
  await assert.rejects(page.goto('http://fixture/error'), /navigation failed: net::ERR_FAILED/);
  await assert.rejects(page.goto('http://fixture/no-load', 50), /did not finish navigation within 50 ms/);
});
