import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { OPEN_AUTH } from '../server/userAuth.ts';
import { harness, projectDir } from './helpers.ts';

// ACH-117: /api/health tells an agent whose turn only waits for the user's answer to a question
// (askingUser) from one doing real work, so scripts/restart-desktop.sh --when-idle need not wait
// for the user. busyAgents keeps counting both, as before.

const question = { type: 'question' as const, toolName: 'AskUserQuestion', title: 'Which shade?', detail: '', description: '', canAlwaysAllow: false };

async function health(port: number) {
  return await (await fetch(`http://127.0.0.1:${port}/api/health`)).json() as { busyAgents: number; askingUser: number; queued: number };
}

test('askingUser: only a turn waiting on a question with nothing else running; any tool, permission or plan request is real work', async () => {
  const h = harness();
  const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
  const oz = await h.manager.create({ name: 'Oz', engine: 'claude', projectIds: [project.id] });
  const server = createApp(h.manager, undefined, undefined, OPEN_AUTH).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const { port } = server.address() as { port: number };
    h.manager.send(oz.id, 'Make the light theme better.');
    const runner = h.runner(oz.id);
    const hooks = runner.ctx.hooks;
    assert.deepEqual(await health(port), { ok: true, busyAgents: 1, askingUser: 0, queued: 0, held: 0, window: false, rendererError: null } as unknown as Awaited<ReturnType<typeof health>>, 'working: busy, not asking');

    // It asks the user: the question's own tool call is in flight, and nothing else.
    hooks.entry({ id: 'ask-1', kind: 'tool', text: '', tool: { name: 'AskUserQuestion', summary: 'Which shade?', status: 'running' } });
    const controller = new AbortController();
    const answered = hooks.approval(question, controller.signal);
    let now = await health(port);
    assert.deepEqual([now.busyAgents, now.askingUser], [1, 1]);
    assert.deepEqual(h.manager.onlyAskingUser(), [oz.id]);

    // A command still running beside the question: real work, so not only asking.
    hooks.entry({ id: 'bash-1', kind: 'tool', text: '', tool: { name: 'Bash', summary: 'npm test', status: 'running' } });
    now = await health(port);
    assert.deepEqual([now.busyAgents, now.askingUser], [1, 0]);
    hooks.entry({ id: 'bash-1', kind: 'tool', text: '', tool: { name: 'Bash', summary: 'npm test', status: 'ok' } });
    assert.equal((await health(port)).askingUser, 1, 'once it answered, only the question is left');

    // A permission request open as well: the agent is about to do real work.
    const permission = hooks.approval({ type: 'tool', toolName: 'Bash', title: 'Run npm install?', detail: '', description: '', canAlwaysAllow: true }, controller.signal);
    assert.equal((await health(port)).askingUser, 0);
    const toolApproval = h.manager.snapshot().approvals.find(a => a.type === 'tool')!;
    h.manager.resolveApproval(toolApproval.id, { allow: false, message: 'No.' });
    await permission;
    assert.equal((await health(port)).askingUser, 1);

    // The user answers: working again, not asking.
    const ask = h.manager.snapshot().approvals.find(a => a.type === 'question')!;
    h.manager.resolveApproval(ask.id, { allow: true, answers: { 'Which shade?': 'Warmer' } });
    await answered;
    hooks.entry({ id: 'ask-1', kind: 'tool', text: '', tool: { name: 'AskUserQuestion', summary: 'Which shade?', status: 'ok' } });
    now = await health(port);
    assert.deepEqual([now.busyAgents, now.askingUser], [1, 0]);

    // A plan review is not a question either.
    void hooks.approval({ type: 'plan', toolName: 'ExitPlanMode', title: 'Plan ready', detail: '', description: '', canAlwaysAllow: false, plan: 'x' }, controller.signal);
    assert.equal((await health(port)).askingUser, 0);
    controller.abort();

    // The turn ends: nothing in flight is remembered into the next one.
    runner.complete();
    assert.deepEqual([(await health(port)).busyAgents, (await health(port)).askingUser], [0, 0]);
    h.manager.send(oz.id, 'Next.');
    void hooks.approval(question, new AbortController().signal);
    assert.equal((await health(port)).askingUser, 1, 'no stale tool call from the last turn holds it');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('removing an agent forgets its tool calls in flight (ACH-117, Kai)', async () => {
  const h = harness();
  const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
  const oz = await h.manager.create({ name: 'Oz', engine: 'claude', projectIds: [project.id] });
  h.manager.send(oz.id, 'Run the tests.');
  h.runner(oz.id).ctx.hooks.entry({ id: 'bash-1', kind: 'tool', text: '', tool: { name: 'Bash', summary: 'npm test', status: 'running' } });
  const inFlight = (h.manager as unknown as { toolsInFlight: Map<string, Map<string, string>> }).toolsInFlight;
  assert.deepEqual([...(inFlight.get(oz.id)?.values() ?? [])], ['Bash']);
  await h.manager.remove(oz.id);
  assert.equal(inFlight.has(oz.id), false);
  assert.deepEqual(h.manager.onlyAskingUser(), []);
});
