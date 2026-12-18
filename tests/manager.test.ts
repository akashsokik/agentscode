// ACH-554: manager.ts scenarios now run through the native core and real engine protocol.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, test, type TestContext } from 'node:test';
import type { Agent, Entry, PeerMessage } from '../shared/types.ts';
import { waitFor } from './helpers.ts';
import { ContractHttpError, replaceStandIn, startRust, type Target } from './contract/target.ts';
import type { StubTurn } from './contract/engine/hub.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

// A fresh merge worktree has no built core yet (ACH-518): build it before the first startRust.
before(async () => { await ensureRustTestBinaries(); });

function status(error: unknown): number {
  assert.ok(error instanceof ContractHttpError, `expected ContractHttpError, got ${String(error)}`);
  return error.status;
}
async function team(t: TestContext, resultOnly = false) {
  const h = await startRust(resultOnly ? { seed: (_home, run) => {
    // The old FakeRunner emitted turnEnd.summary without an assistant event. Preserve that
    // exact protocol input here: the ordinary stub's complete(reply) emits both.
    const source = fs.readFileSync(new URL('./contract/engine/stub.mjs', import.meta.url), 'utf8').replace(/^#![^\n]*\n/, '');
    const result = source.replace("const [engine = 'unknown', ...argv] = process.argv.slice(2);", "const engine = 'claude'; const argv = process.argv.slice(2);")
      .replace('if (reply) driver.say({ text: reply });\n        end({ subtype:', 'end({ subtype:');
    fs.writeFileSync(path.join(run, 'bin', 'claude-result.mjs'), result);
    replaceStandIn(run, 'claude', '#!/bin/sh\n. "$(dirname "$0")/hub.env"\nexec node "$(dirname "$0")/claude-result.mjs" "$@"\n');
  } } : {}); t.after(() => h.stop());
  await h.api.settings({ superPaused: true });
  const project = await h.api.addProject({ path: h.dir('app') });
  const ada: Agent = await h.api.createAgent({ name: 'Ada', engine: 'claude', projectId: project.id });
  const bo: Agent = await h.api.createAgent({ name: 'Bo', engine: 'codex', projectId: project.id, role: 'reviewer' });
  return { ...h, project, ada, bo };
}
const agent = async (h: Target, id: string): Promise<Agent> => (await h.api.state()).agents.find((a: Agent) => a.id === id);
const entries = (h: Target, id: string): Promise<Entry[]> => h.api.entries(id);
const messages = async (h: Target): Promise<PeerMessage[]> => (await h.api.state()).messages;
const turns = (h: Target, token: string | null) => h.engines.turns.filter(turn => turn.token === token);
async function send(h: Target, id: string, text: string) {
  await h.api.send(id, text);
  try { return await h.engines.nextTurn({ text }); } catch (error) {
    throw new Error(`${String(error)}; agent: ${JSON.stringify(await agent(h,id))}; entries: ${JSON.stringify(await entries(h,id))}`);
  }
}
async function complete(h: Target, id: string, turn: StubTurn, text?: string) {
  await turn.complete(text);
  await waitFor(async () => (await agent(h,id)).status !== 'working', 'turn result committed');
}
async function call(h: Target, token: string, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await h.http('POST', '/api/comms', { tool, args }, { 'x-podcode-user': '', Authorization: `Bearer ${token}` });
  if (result.status !== 200) throw new ContractHttpError('POST', '/api/comms', result);
  return result.json?.podcodeMidTurnMail ? result.json.result : result.json;
}

test('turn markers say which prompt each turn runs, even when it was queued mid-turn', async t => {
  const h = await team(t);
  const first = await send(h,h.ada.id,'First');
  await h.api.send(h.ada.id,'Second'); await h.idle();
  assert.equal(turns(h,first.token).length,1,'the second message waits behind the first turn');
  await first.complete('Did the first.');
  await h.engines.nextTurn({ token: first.token!, text: 'Second' });
  assert.equal(turns(h,first.token).length,2);
  const all = await entries(h,h.ada.id);
  const users=all.filter(e=>e.kind==='user'); const markers=all.filter(e=>e.kind==='turn');
  assert.equal(markers.length,2); assert.equal(markers[0].turn?.entryId,users[0].id); assert.equal(markers[1].turn?.entryId,users[1].id);
  const index=(id:string)=>all.findIndex(e=>e.id===id); const firstDone=all.findIndex(e=>e.kind==='done');
  assert.ok(index(users[1].id)<firstDone,'the queued prompt sits inside the first turn');
  assert.ok(index(markers[1].id)>firstDone,'its turn starts after the first one finished');
});
test('a peer turn is marked with the message it handles', async t => {
  const h=await team(t); const turn=await send(h,h.ada.id,'Ask Bo');
  const receipt=await call(h,turn.token!,'send_message',{to_agent_id:h.bo.id,text:'Review it'});
  await h.engines.nextTurn({engine:'codex',text:'Review it'});
  const all=await entries(h,h.bo.id); const marker=all.find(e=>e.kind==='turn');
  assert.equal(marker?.turn?.source,'agent'); assert.equal(marker?.turn?.messageId,receipt.id); assert.ok(all.some(e=>e.id===`peer:${receipt.id}`));
});
test('a user task runs, and the turn result lands in the transcript', async t => {
  const h=await team(t,true); const turn=await send(h,h.ada.id,'Add a health check endpoint');
  assert.equal(turns(h,turn.token).length,1); assert.match(turn.prompt,/Add a health check endpoint/); assert.equal((await agent(h,h.ada.id)).status,'working');
  await complete(h,h.ada.id,turn,'Added GET /health.\n\nAdded the endpoint and a test.');
  const a=await agent(h,h.ada.id); assert.equal(a.status,'done'); assert.equal(a.lastSummary,'Added the endpoint and a test.');
  assert.deepEqual((await entries(h,h.ada.id)).map(e=>e.kind),['system','user','turn','done']);
});
test('agents message each other through the comms tools, end to end', async t => {
  const h=await team(t); const events=await h.ws(); t.after(()=>events.close());
  const ada=await send(h,h.ada.id,'Ask Bo to review the auth module'); const adaToken=ada.token!;
  assert.ok(adaToken,'each provider process gets a comms token');
  const roster=await call(h,adaToken,'list_agents'); assert.deepEqual(roster.map((r:{id:string;canMessage:boolean})=>[r.id,r.canMessage]),[[h.bo.id,true]]);
  const receipt=await call(h,adaToken,'send_message',{to_agent_id:h.bo.id,text:'Please review src/auth.ts'}); assert.equal(receipt.status,'queued');
  const bo=await h.engines.nextTurn({engine:'codex',text:'Please review src/auth.ts'});
  assert.equal(turns(h,bo.token).length,1);
  const marker=(await entries(h,h.bo.id)).find(e=>e.kind==='turn');
  assert.equal(marker?.turn?.source,'agent'); assert.equal(marker?.turn?.messageId,receipt.id); assert.match(bo.prompt,/Please review src\/auth\.ts/);
  const reply=await call(h,bo.token!,'reply',{message_id:receipt.id,text:'Found one issue in token refresh.'}); assert.equal(reply.toAgentId,h.ada.id);
  await complete(h,h.bo.id,bo,'Reviewed auth.'); await h.idle();
  assert.equal((await messages(h)).find(m=>m.id===receipt.id)?.status,'delivered'); assert.equal(turns(h,adaToken).length,1);
  await ada.complete('Asked Bo.'); const next=await h.engines.nextTurn({token:adaToken,text:'Found one issue in token refresh'});
  assert.equal(turns(h,adaToken).length,2); assert.match(next.prompt,/Found one issue in token refresh/);
  const peerIds=async(id:string)=>(await entries(h,id)).filter(e=>e.kind==='peer').map(e=>e.peer?.id);
  assert.deepEqual(new Set(await peerIds(h.ada.id)),new Set([receipt.id,reply.id])); assert.deepEqual(new Set(await peerIds(h.bo.id)),new Set([receipt.id,reply.id]));
  await events.next(e=>e.type==='message'); assert.ok(events.messages.some(e=>e.type==='message'));
});
test('comms calls need a live token and an active turn', async t => {
  const h=await team(t);
  await assert.rejects(call(h,'','list_agents'),e=>status(e)===401); await assert.rejects(call(h,'made-up','list_agents'),e=>status(e)===401);
  const ada=await send(h,h.ada.id,'Do something'); const token=ada.token!;
  await assert.rejects(call(h,token,'delete_everything'),e=>status(e)===400);
  await complete(h,h.ada.id,ada);
  await assert.rejects(call(h,token,'send_message',{to_agent_id:h.bo.id,text:'late'}),e=>status(e)===409);
  assert.ok(Array.isArray(await call(h,token,'read_messages')));
});
test('stop retires the token and cancels the collaboration', async t => {
  const h=await team(t);
  // HTTP responses cross an event-loop boundary. Hold Bo's user turn so the message remains
  // queued, just as the original synchronous fixture stopped Ada before its scheduled drain.
  await send(h,h.bo.id,'Hold this turn while the sender is stopped');
  const ada=await send(h,h.ada.id,'Coordinate with Bo');
  const receipt=await call(h,ada.token!,'send_message',{to_agent_id:h.bo.id,text:'Start on the parser'});
  assert.equal((await messages(h)).find(m=>m.id===receipt.id)?.status,'queued');
  await h.api.stop(h.ada.id);
  await assert.rejects(call(h,ada.token!,'list_agents'),e=>status(e)===401);
  assert.equal((await messages(h)).find(m=>m.id===receipt.id)?.status,'cancelled'); assert.equal((await agent(h,h.ada.id)).status,'idle');
});
test('plan-only agents cannot start conversations', async t => {
  const h=await team(t); await h.api.updateAgent(h.ada.id,{autonomy:'readonly'}); const turn=await send(h,h.ada.id,'Plan it');
  await assert.rejects(call(h,turn.token!,'send_message',{to_agent_id:h.bo.id,text:'Implement it'}),e=>status(e)===403);
});
test('set_task_summary updates the visible current task', async t => {
  const h=await team(t); const turn=await send(h,h.ada.id,'A long request about many things');
  await call(h,turn.token!,'set_task_summary',{summary:'Owns src/api/*; adding /health'});
  assert.equal((await agent(h,h.ada.id)).currentTask?.summary,'Owns src/api/*; adding /health');
});
test('agent names stay unique, and projects with agents cannot be removed', async t => {
  const h=await team(t);
  await assert.rejects(h.api.createAgent({name:'ada',engine:'claude',projectId:h.project.id}),e=>status(e)===409);
  await assert.rejects(h.api.removeProject(h.project.id),e=>status(e)===409);
  await h.api.removeAgent(h.bo.id); await h.api.removeAgent(h.ada.id); await h.api.removeProject(h.project.id);
  assert.equal((await h.api.state()).projects.length,0);
});
test('a restart settles running agents and unfinished mail', async t => {
  const h=await team(t); const turn=await send(h,h.ada.id,'Work');
  await call(h,turn.token!,'send_message',{to_agent_id:h.bo.id,text:'Help'});
  await h.engines.nextTurn({engine:'codex',text:'Help'});
  const previous=h.engines.turns.length; await h.restart();
  assert.equal((await agent(h,h.ada.id)).status,'idle');
  const again=await h.engines.nextTurn({engine:'codex',text:'Help'}); await h.idle();
  const help=(await messages(h)).find(m=>m.text==='Help')!; assert.equal(help.status,'delivering');
  const marker=(await entries(h,h.bo.id)).filter(e=>e.kind==='turn').at(-1);
  assert.ok(h.engines.turns.slice(previous).includes(again) && marker?.turn?.messageId===help.id);
});
