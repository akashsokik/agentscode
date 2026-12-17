// ACH-555: the p-s paired-mail assertions against two disposable native cores.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { peerId } from '../shared/remote.ts';
import { startRust, type Target } from './contract/target.ts';
import { pairingLink, STANDS_FOR, turnOn } from './contract/remoteDevice.ts';
import { waitFor } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();

async function disk(t: Target) {
  await t.idle();
  return JSON.parse(fs.readFileSync(path.join(t.home, 'state.json'), 'utf8'));
}
async function call(t: Target, token: string, tool: string, args: Record<string, unknown> = {}) {
  const r = await t.api.comms(token, tool, args);
  assert.equal(r.status, 200, r.text);
  return r.json?.podcodeMidTurnMail ? r.json.result : r.json;
}
async function paired() {
  const mini = await startRust({env: {PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR}});
  let laptop: Target | undefined;
  try {
    await mini.api.settings({superWake: false, superMorning: false});
    const project = await mini.api.addProject({path: mini.dir('site')});
    const ada = await mini.api.createAgent({name: 'Ada', engine: 'claude', projectId: project.id});
    const port = await turnOn(mini);
    laptop = await startRust({env: {PODCODE_CONTRACT_MACHINES_DIAL: `${STANDS_FOR}=${port}`}});
    await laptop.api.settings({superWake: false, superMorning: false});
    const lee = await laptop.api.createAgent({name: 'Lee', engine: 'claude', role: 'lead', projectIds: null});
    const added = await laptop.http('POST', '/api/machines', {link: await pairingLink(mini)});
    assert.equal(added.status, 201, added.text);
    const view = added.json;
    await waitFor(async () => (await laptop!.http('GET', '/api/machines')).json[0]?.state === 'connected', 'paired native core', 8000);
    await laptop.api.send(lee.id, 'Work with the mini.');
    const turn = await laptop.engines.nextTurn({text: 'Work with the mini.'});
    return {mini, laptop, ada, lee, turn, view, ns: (id: string) => `${view.id}--${id}`, close: async () => { await laptop!.stop(); await mini.stop(); }};
  } catch (error) { await laptop?.stop(); await mini.stop(); throw error; }
}

test('paired native mail arrives, replies in the next turn and reconnects without duplicate delivery', async () => {
  const t = await paired();
  const {mini, laptop, ada, lee, turn, ns, view} = t;
  try {
    const listed = await call(laptop, turn.token!, 'list_agents');
    const remoteAda = listed.find((a: any) => a.id === ns(ada.id));
    assert.ok(remoteAda);
    assert.equal(remoteAda.machine, view.name);
    assert.equal(remoteAda.canMessage, true);
    const receipt = await call(laptop, turn.token!, 'send_message', {to_agent_id: ns(ada.id), text: 'Please check the build on the mini.'});
    assert.equal(receipt.toAgentId, ns(ada.id));
    assert.equal(receipt.fromAgentId, lee.id);
    assert.equal(receipt.toName, 'Ada');
    assert.match(receipt.id, /^mach_[0-9a-f]{8}--/);
    assert.ok(['queued', 'delivering'].includes(receipt.status), receipt.status);
    const sent = await waitFor(async () => (await disk(mini)).messages.find((m: any) => m.fromAgentId === peerId(view.deviceId, lee.id)), 'message on mini');
    assert.equal(sent.toAgentId, ada.id);
    assert.equal(sent.fromName, 'Lee');
    assert.equal(receipt.id, ns(sent.id));
    const adaTurn = await mini.engines.nextTurn({text: 'Please check the build on the mini.'});
    assert.match(adaTurn.prompt, new RegExp(`Message ID: ${sent.id}`));
    const reply = await call(mini, adaTurn.token!, 'reply', {message_id: sent.id, text: 'Build is green on the mini.', expects_reply: true});
    assert.equal(reply.toAgentId, peerId(view.deviceId, lee.id));
    await waitFor(async () => (await disk(mini)).messages.find((m: any) => m.id === reply.id)?.status === 'delivered', 'reply collected', 8000);
    const copy = await waitFor(async () => (await disk(laptop)).messages.find((m: any) => m.id === ns(reply.id)), 'reply here');
    assert.equal(copy.fromAgentId, ns(ada.id));
    assert.equal(copy.toAgentId, lee.id);
    assert.equal(copy.replyTo, receipt.id);
    assert.equal(copy.conversationId, receipt.conversationId);
    assert.equal(laptop.engines.turns.length, 1);
    await turn.complete();
    const answerTurn = await laptop.engines.nextTurn({text: 'Build is green on the mini.'});
    assert.match(answerTurn.prompt, /Build is green on the mini\./);
    assert.match(answerTurn.prompt, new RegExp(`Message ID: ${copy.id}`));
    assert.equal((await disk(laptop)).agents.find((a: any) => a.id === lee.id).currentTask.fromAgentId, ns(ada.id));
    await adaTurn.complete();
    await waitFor(async () => (await disk(laptop)).messages.find((m: any) => m.id === receipt.id)?.status === 'delivered', 'receipt delivered', 8000);
    const answer = await call(laptop, answerTurn.token!, 'reply', {message_id: copy.id, text: 'Thanks, merging.'});
    assert.equal(answer.toAgentId, ns(ada.id));
    assert.equal(answer.replyTo, copy.id);
    const there = (await disk(mini)).messages.find((m: any) => m.fromAgentId === peerId(view.deviceId, lee.id) && m.text === 'Thanks, merging.');
    assert.ok(there);
    assert.equal(there.replyTo, reply.id);
    assert.equal(there.conversationId, sent.conversationId);
    const reconnect = await laptop.http('POST', `/api/machines/${view.id}/reconnect`);
    assert.equal(reconnect.status, 200, reconnect.text);
    await waitFor(async () => (await laptop.http('GET', '/api/machines')).json[0]?.state === 'connected', 'reconnected');
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal((await disk(laptop)).messages.filter((m: any) => m.id === ns(reply.id)).length, 1);
    assert.equal(laptop.engines.turns.length, 2);
    const merged = (await laptop.api.state()).messages;
    assert.equal(merged.filter((m: any) => m.text === 'Build is green on the mini.').length, 1);
    assert.equal(merged.filter((m: any) => m.text === 'Please check the build on the mini.').length, 1);
    // The repeated receive/lost-ack assertions are covered by the exact native
    // paired_mail_replays_the_typescript_managers_trace_byte_for_byte receive steps.
  } finally { await t.close(); }
});

test('paired native delegations return reports and a SuperAgent reads the remote transcript', async () => {
  const t = await paired();
  const {mini, laptop, ada, lee, turn, ns, view} = t;
  try {
    const receipt = await call(laptop, turn.token!, 'delegate_task', {to_agent_id: ns(ada.id), kind: 'review', task: 'Review feat/x at abc1234.', acceptance_criteria: 'Typecheck and tests pass.', project: 'ALL'});
    assert.equal(receipt.delegation?.kind, 'review');
    const sent = await waitFor(async () => (await disk(mini)).messages.find((m: any) => m.fromAgentId === peerId(view.deviceId, lee.id)), 'delegation on mini');
    assert.equal(sent.delegation?.task, 'Review feat/x at abc1234.');
    assert.equal(sent.delegation?.project, undefined);
    const adaTurn = await mini.engines.nextTurn({text: 'Review feat/x at abc1234.'});
    assert.match(adaTurn.prompt, /REVIEW: Review feat\/x at abc1234\./);
    const report = await call(mini, adaTurn.token!, 'report_result', {message_id: sent.id, outcome: 'passed', summary: 'Looks right.', evidence: 'npm test: 12 passed.'});
    const copy = await waitFor(async () => (await disk(laptop)).messages.find((m: any) => m.id === ns(report.id)), 'report here', 8000);
    assert.deepEqual(copy.report, {outcome: 'passed', summary: 'Looks right.', evidence: 'npm test: 12 passed.'});
    await turn.complete();
    const reportTurn = await laptop.engines.nextTurn({text: 'REVIEW RESULT: PASSED'});
    assert.match(reportTurn.prompt, /REVIEW RESULT: PASSED/);
    const delegations = await call(laptop, reportTurn.token!, 'list_delegations');
    assert.equal(delegations.find((d: any) => d.messageId === receipt.id)?.state, 'passed');
    const sup = await laptop.api.createSuper();
    await laptop.api.send(sup.id, 'What is Ada doing on the mini?');
    const superTurn = await laptop.engines.nextTurn({text: 'What is Ada doing on the mini?'});
    const read = await call(laptop, superTurn.token!, 'read_transcript', {agent_id: ns(ada.id), limit: 50});
    assert.equal(read.agent.id, ns(ada.id));
    assert.equal(read.agent.machine, view.name);
    assert.ok(read.entries.some((e: any) => e.kind === 'peer' && e.text?.includes('Review feat/x at abc1234.')), JSON.stringify(read.entries));
    const byName = await call(laptop, superTurn.token!, 'read_transcript', {agent_id: 'Ada'});
    assert.equal(byName.agent.id, ns(ada.id));
  } finally { await t.close(); }
});
