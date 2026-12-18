// Golden traces of the API (ACH-260): what the TS server answers, step by step, normalised, for the
// families a client uses every day. No scenario starts an agent's turn, so each is deterministic.
// Recorded from the TypeScript server (its recorder retired at R14); every run compares with tests/contract/golden/api/.
import assert from 'node:assert/strict';
import test from 'node:test';
import { traced } from './golden.ts';

test('golden: projects are added, listed, refused and removed', () => traced('api/projects', async (trace, t) => {
  const web = (await trace.http('POST', '/api/projects', { path: t.dir('web') })).json;
  await trace.http('POST', '/api/projects', { path: t.dir('api') });
  await trace.http('POST', '/api/projects', { path: '/no/such/folder/anywhere' });
  await trace.http('POST', '/api/projects', { path: t.dir('web') });
  await trace.http('POST', '/api/projects', {});
  await t.idle();
  await trace.http('GET', '/api/state');
  assert.equal((await trace.http('DELETE', `/api/projects/${web.id}`)).status, 204);
  await trace.http('DELETE', `/api/projects/${web.id}`);
  await t.idle();
  trace.note('projects after', (await t.api.state()).projects);
}));

test('golden: agents are made, changed, read and removed', () => traced('api/agents', async (trace, t) => {
  const web = await t.api.addProject({ path: t.dir('web') });
  const ada = (await trace.http('POST', '/api/agents', { name: 'Ada', engine: 'claude', projectId: web.id })).json;
  await trace.http('POST', '/api/agents', { name: 'Bo', engine: 'codex', projectId: null, role: 'reviewer' });
  await trace.http('POST', '/api/agents', { name: 'Cy', engine: 'nope', projectId: web.id });
  await trace.http('POST', '/api/agents', { engine: 'claude', projectId: web.id });
  await trace.http('PATCH', `/api/agents/${ada.id}`, { name: 'Ada Lovelace' });
  await trace.http('PATCH', '/api/agents/00000000-0000-4000-8000-000000000000', { name: 'Nobody' });
  await t.idle();
  await trace.http('GET', `/api/agents/${ada.id}/entries`);
  await trace.http('GET', `/api/agents/${ada.id}/memory`);
  assert.equal((await trace.http('DELETE', `/api/agents/${ada.id}?worktree=keep`)).status, 204);
  await trace.http('GET', `/api/agents/${ada.id}/entries`);
  await t.idle();
  trace.note('agents after', (await t.api.state()).agents);
}));

test('golden: settings are changed and refused', () => traced('api/settings', async (trace, t) => {
  await trace.http('PATCH', '/api/settings', { superQuietFrom: '23:00', superQuietTo: '07:00', messageLimit: 20 });
  await trace.http('PATCH', '/api/settings', { superQuietFrom: '25:00' });
  await trace.http('PATCH', '/api/settings', { messageLimit: 'many' });
  await t.idle();
  trace.note('settings after', (await t.api.state()).settings);
}));

test('golden: issues are added, moved, edited and removed', () => traced('api/issues', async (trace, t) => {
  const web = await t.api.addProject({ path: t.dir('web') });
  await trace.http('POST', '/api/super/issues', { text: 'First', projectId: null });
  const two = (await trace.http('POST', '/api/super/issues', { text: 'Second\n\nWith a description.', projectId: web.id })).json;
  const second = two.issues.find((i: { title: string }) => i.title === 'Second');
  await trace.http('POST', '/api/super/issues', { text: '' });
  await trace.http('POST', `/api/super/issues/${second.id}/move`, { to: 0 });
  await trace.http('PATCH', `/api/super/issues/${second.id}`, { status: 'in_progress', priority: 'high', labels: ['ui'] });
  await trace.http('PATCH', `/api/super/issues/${second.id}`, { priority: 'asap' });
  await trace.http('DELETE', `/api/super/issues/${second.id}`);
  await trace.http('DELETE', `/api/super/issues/${second.id}`);
  await t.idle();
  trace.note('super after', (await t.api.state()).super);
}));

test('golden: channels, notes and thread replies', () => traced('api/channels', async (trace, t) => {
  const web = await t.api.addProject({ path: t.dir('web') });
  const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id });
  const channel = (await trace.http('POST', '/api/channels', { name: 'Release Prep', topic: 'Ship v2', memberIds: [ada.id] })).json;
  await trace.http('POST', '/api/channels', { name: 'release-prep', memberIds: [] });
  await trace.http('POST', '/api/channels', { name: 'x', memberIds: ['nobody'] });
  // Notes only: a post that mentions a member would start its turn.
  const root = (await trace.http('POST', `/api/channels/${channel.id}/posts`, { text: 'The release is on Friday.', mentions: [] })).json;
  await trace.http('POST', `/api/channels/${channel.id}/posts`, { text: 'Noted, thanks.', mentions: [], threadId: root.id });
  await trace.http('POST', `/api/channels/${channel.id}/posts`, { text: '', mentions: [] });
  await t.idle();
  await trace.http('GET', `/api/channels/${channel.id}/posts`);
  await trace.http('PATCH', `/api/channels/${channel.id}`, { topic: 'Ship v3' });
  assert.equal((await trace.http('DELETE', `/api/channels/${channel.id}`)).status, 204);
  await trace.http('GET', `/api/channels/${channel.id}/posts`);
}));

test('golden: the profile and routines', () => traced('api/profile-routines', async (trace) => {
  const added = (await trace.http('POST', '/api/profile', { text: 'Keep replies short.', why: 'Reads on a phone.' })).json;
  await trace.http('POST', '/api/profile', { text: 'Keep replies short.' });
  await trace.http('PATCH', `/api/profile/${added.entries[0].id}`, { text: 'Keep replies very short.' });
  await trace.http('GET', '/api/profile');
  const routine = (await trace.http('POST', '/api/super/routines', { name: 'Morning', instruction: 'Brief me.', projectId: null, schedule: { kind: 'daily', at: '08:30' } })).json;
  await trace.http('POST', '/api/super/routines', { name: 'Bad', instruction: 'x', schedule: { kind: 'daily', at: 'noon' } });
  await trace.http('PATCH', `/api/super/routines/${routine.routines[0].id}`, { enabled: false });
  await trace.http('DELETE', `/api/super/routines/${routine.routines[0].id}`);
}));

test('golden: refusals: no key, a wrong key, another origin, an unknown route', () => traced('api/refusals', async (trace) => {
  await trace.http('GET', '/api/state', undefined, { 'x-podcode-user': 'nope' });
  await trace.http('GET', '/api/state', undefined, { 'x-podcode-user': 'f'.repeat(64) });
  await trace.http('PATCH', '/api/settings', { messageLimit: 3 }, { Origin: 'https://evil.example' });
  await trace.http('GET', '/api/nope');
  await trace.http('POST', '/api/comms', { tool: 'list_agents', args: {} }, { Authorization: 'Bearer nope' });
  await trace.http('GET', '/api/health');
}));

test('golden: the app socket says snapshot, terminals and build on connect, then live events', () => traced('ws/connect', async (trace, t) => {
  const web = await t.api.addProject({ path: t.dir('web') });
  await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id });
  await t.idle();
  const ws = await t.ws();
  await ws.next(m => m.type === 'build', 'the build');
  trace.frames('on connect', ws.messages.slice(0, 3));
  const before = ws.messages.length;
  // In no project: Ada works on web only, so it is ready for nobody and no claim turn starts (ACH-131,
  // ACH-300); the frames are the issue's alone.
  await t.api.addIssue({ text: 'Live one', projectId: null });
  // What the window gets for it (a superPatch since ACH-257), and the view it then holds.
  const live = await ws.next(m => ws.messages.indexOf(m) >= before && (m.type === 'super' || m.type === 'superPatch'), 'the SuperAgent change');
  trace.frames('after an issue', [live]);
  trace.note('the view after it', await ws.superView(view => view.issues.length === 1, 'a view with the issue'));
  await ws.close();
}));
