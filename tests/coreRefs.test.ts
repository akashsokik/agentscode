import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { coreRefsContext, coreRefsResult } from '../server/coreRefs.ts';
import { UserKey } from '../server/userAuth.ts';
import { HttpError } from '../server/errors.ts';
import { splitMidTurnMail } from '../server/comms/tools.ts';
import { harness, projectDir, settle } from './helpers.ts';

test('the refs bridge requires the local desktop key, not a browser session or agent token', async () => {
  const h = harness(); const auth = new UserKey();
  const server = createApp(h.manager, undefined, undefined, auth).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (headers: http.OutgoingHttpHeaders, operation = 'context', body = {}) => new Promise<{ status: number }>((resolve, reject) => {
    const req = http.request(`${base}/api/internal/refs/${operation}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, res => {
      res.resume(); res.on('end', () => resolve({ status: res.statusCode! }));
    });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  try {
    for (const headers of [{}, { authorization: 'Bearer agent-token' }, { 'x-podcode-user': 'bad' }]) assert.equal((await call(headers)).status, 401);
    assert.equal((await call({ 'x-podcode-user': auth.newBrowserSession() })).status, 403);
    assert.equal((await call({ 'x-podcode-user': auth.token, host: 'evil.example' })).status, 403);
    assert.equal((await call({ 'x-podcode-user': auth.token, origin: 'https://evil.example' })).status, 403);
    assert.equal((await call({ 'x-podcode-user': auth.token })).status, 200);
    assert.equal((await call({ 'x-podcode-user': auth.token }, 'result', { tool: 'ref_get', token: 'expired', result: {} })).status, 401);
  } finally { await h.manager.shutdown(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('each Rust result rechecks the caller; only successful main non-Claude reads take mail, once', async () => {
  const h = harness();
  try {
    const p = h.manager.addProject({ path: projectDir(h.dir, 'refs') });
    const lead = await h.manager.create({ name: 'Lead', role: 'lead', projectId: p.id, engine: 'claude' });
    h.manager.setProjectLead(p.id, lead.id, { kind: 'user' });
    const token = async (id: string) => { await h.manager.send(id, 'Read refs.'); await settle(); return h.runner(id).ctx.commsToken!; };
    const leadToken = await token(lead.id);
    for (const engine of ['codex', 'claude'] as const) {
      const agent = await h.manager.create({ name: engine, projectId: p.id, engine });
      const credential = await token(agent.id);
      await h.manager.commsTool(leadToken, 'send_message', { to_agent_id: agent.id, text: `Refs mail for ${engine}`, expects_reply: false });
      await settle();
      const sideTokens = (h.manager as unknown as { sideTokens: Map<string, string> }).sideTokens;
      sideTokens.set('side-test', agent.id);
      assert.equal(splitMidTurnMail(coreRefsResult(h.manager, 'side-test', 'ref_get', { id: 'ALL-N1' })).mail, null);
      sideTokens.delete('side-test');
      assert.throws(() => coreRefsResult(h.manager, 'side-test', 'ref_get', {}), e => e instanceof HttpError && e.status === 401);
      assert.throws(() => coreRefsResult(h.manager, credential, 'note_add', {}), e => e instanceof HttpError && e.status === 400);
      // Context requests do not consume mail, and the result contains no caller-supplied identity.
      h.manager.checkCoreReadCaller(credential, 'ref_search'); coreRefsContext(h.manager);
      const result = splitMidTurnMail(coreRefsResult(h.manager, credential, 'ref_search', { results: [] }));
      assert.deepEqual(result.result, { results: [] });
      if (engine === 'codex') assert.match(result.mail ?? '', /Refs mail for codex/);
      else { assert.equal(result.mail, null); assert.match(h.runner(agent.id).ctx.midTurnMail?.() ?? '', /Refs mail for claude/); }
      assert.equal(splitMidTurnMail(coreRefsResult(h.manager, credential, 'ref_get', {})).mail, null);
      const tokens = (h.manager as unknown as { tokens: Map<string, string> }).tokens;
      tokens.delete(agent.id);
      assert.throws(() => coreRefsResult(h.manager, credential, 'ref_get', {}), e => e instanceof HttpError && e.status === 401);
    }
  } finally { await h.manager.shutdown(); }
});

test('tool metadata does not scan citation history', async () => {
  const h = harness();
  try {
    const mentions = h.manager.coreRefsSources().mentions;
    let scans = 0;
    const original = mentions.counts.bind(mentions);
    mentions.counts = () => { scans++; return original(); };
    assert.deepEqual(coreRefsContext(h.manager, 'ALL-N1', false), { projects: [], counts: {}, citations: [] });
    assert.equal(scans, 0);
    coreRefsContext(h.manager);
    assert.equal(scans, 1, 'HTTP views still receive live counts');
  } finally { await h.manager.shutdown(); }
});
