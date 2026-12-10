// The Machines scenarios oracle.mjs runs against server/machines.ts (ACH-374). Pure data: cases.json
// carries each scenario with what TypeScript did at every step, and src/machines replays the same
// steps. Each step drives one chain at a time, so both sides record in one order.
//
// Answers to the machine calls are queued per address (`host:port`), each one of:
//   { status, json } | { status, type, text, headers } | { error, code } | { prove: <token> }
// `prove` answers POST /api/remote/prove with deviceProof keyed by that token's secret.

export const T1 = `dev_0123456789abcdef.${'A'.repeat(43)}`;
export const T2 = `dev_fedcba9876543210.${'B'.repeat(43)}`;
export const T3 = `dev_1111222233334444.${'C'.repeat(43)}`;
export const M1 = { id: 'mach_0123abcd', name: 'Mac mini', host: '100.64.0.7', port: 4330, deviceId: 'dev_0123456789abcdef', addedAt: 1000, instanceId: 'inst_0123456789abcdef' };
export const M2 = { id: 'mach_89abcdef', name: 'Studio.local', host: '192.168.1.20', port: 4330, deviceId: 'dev_fedcba9876543210', addedAt: 2000 };
const A1 = `${M1.host}:${M1.port}`;
const A2 = `${M2.host}:${M2.port}`;
const stored = (record, token, seal = 'none') => ({ ...record, seal, token });
const CODE = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';

const ALL_CAPS = ['messages', 'browser', 'agents:create', 'agents:delete', 'projects:add', 'folders', 'agents:edit', 'projects:edit', 'walkthroughs:delete', 'work:cleanup', 'models:refresh', 'archive', 'prs', 'usage', 'not-a-capability'];
const hello = (over = {}) => ({ status: 200, json: { device: { id: M1.deviceId, name: 'Laptop' }, machine: 'mini.local', capabilities: ALL_CAPS, instanceId: M1.instanceId, platform: 'darwin', apiVersion: 1, server: { version: '0.9.0', commit: 'abc1234', build: null }, ...over } });
const oldHello = { status: 200, json: { device: { id: M2.deviceId, name: 'Laptop' }, machine: 'Studio.local', instanceId: 'inst_fedcba9876543210', platform: 'darwin', apiVersion: 1, server: { version: '0.5.0', commit: null, build: null } } };
const json = (status, body) => ({ status, json: body });

const remoteSnapshot = {
  agents: [{ id: 'a1', name: 'Mini Ada', engine: 'claude', projectId: 'p1', status: 'idle' }, { id: 'a2', name: 'Mini Bo', engine: 'codex', projectId: null, status: 'working' }],
  projects: [{ id: 'p1', name: 'site', path: '/Users/mini/site' }],
  approvals: [{ id: 'ap1', agentId: 'a1', tool: 'Bash', input: { command: 'ls' } }],
  conversations: [
    { id: 'c1', startedBy: 'a1', participants: ['a1', 'a2'], state: 'open' },
    { id: 'c2', startedBy: `remote:${M1.deviceId}:a-local`, participants: ['a1'], state: 'open' },
  ],
  messages: [
    { id: 'mm1', conversationId: 'c1', fromAgentId: 'a1', toAgentId: 'a2', text: 'hello', status: 'delivered' },
    { id: 'mm2', conversationId: 'c2', fromAgentId: `remote:${M1.deviceId}:a-local`, toAgentId: 'a1', text: 'from the laptop', status: 'delivered' },
    { id: 'mm3', conversationId: 'c2', fromAgentId: 'a1', toAgentId: `remote:${M1.deviceId}:a-local`, text: 'answer', status: 'queued' },
  ],
  models: { claude: { models: ['opus'], default: 'opus' } },
  engines: { claude: { available: true, version: '2.0' }, codex: { available: false }, orcacode: { available: true } },
  settings: { theme: 'dark' },
};

const events = [
  { type: 'agent', agent: { id: 'a3', name: 'Mini Cy', engine: 'claude', projectId: 'p1', status: 'idle' } },
  { type: 'agent', agent: { id: 'a1', name: 'Mini Ada', engine: 'claude', projectId: 'p1', status: 'working' } },
  { type: 'agentRemoved', id: 'a2' },
  { type: 'project', project: { id: 'p2', name: 'api', path: '/Users/mini/api' } },
  { type: 'projectRemoved', id: 'p2' },
  { type: 'entry', entry: { id: 'e1', agentId: 'a1', kind: 'text', text: 'done' } },
  { type: 'message', message: { id: 'mm4', conversationId: 'c1', fromAgentId: 'a2', toAgentId: 'a1', text: 'again', status: 'queued' } },
  { type: 'message', message: { id: 'mm1', conversationId: 'c1', fromAgentId: 'a1', toAgentId: 'a2', text: 'hello', status: 'read' } },
  { type: 'message', message: { id: 'mm5', conversationId: 'c2', fromAgentId: 'a1', toAgentId: `remote:${M1.deviceId}:a-local`, text: 'answer two', status: 'queued' } },
  { type: 'message', message: { id: 'mm6', conversationId: 'c2', fromAgentId: `remote:${M1.deviceId}:a-local`, toAgentId: 'a1', text: 'mine', status: 'delivered' } },
  { type: 'conversation', conversation: { id: 'c3', startedBy: `remote:${M1.deviceId}:a-local`, participants: ['a1'], state: 'open' } },
  { type: 'conversation', conversation: { id: 'c4', startedBy: 'a2', participants: ['a2', 'a1'], state: 'open' } },
  { type: 'approval', approval: { id: 'ap2', agentId: 'a3', tool: 'Edit', input: {} } },
  { type: 'approvalResolved', id: 'ap1', agentId: 'a1' },
  { type: 'terminals', terminals: [{ id: 't1', title: 'vim', agentId: 'a1' }, { id: 't2', title: 'zsh', agentId: null }] },
  { type: 'browserTabs', tabs: [{ id: 'tab1', agentId: 'a1', url: 'https://example.com', title: 'Example' }, null, { id: 7 }, { id: 'tab2', agentId: 'a3', url: 'about:blank' }], opened: 'tab2' },
  { type: 'browserTabs', tabs: [{ id: 'tab1', agentId: 'a1', url: 'https://example.com', title: 'Example' }], opened: 'tab9' },
  { type: 'models', models: { claude: { models: ['opus', 'sonnet'], default: 'sonnet' } } },
  { type: 'memory', agentId: 'a1', entries: [{ id: 'mem1', text: 'Remember' }] },
  { type: 'dream', agentId: 'a1', dream: { id: 'd1', agentId: 'a1', projectId: 'p1', summary: 'dreamt' } },
  { type: 'soulProposal', agentId: 'a1', proposal: { text: 'Be kind.' } },
  { type: 'channel', channel: { id: 'ch1' } },
  { type: 'notes', notes: [] },
];

export const SCENARIOS = [
  {
    name: 'connects, merges its objects and passes its events on',
    stored: [stored(M1, T1)],
    steps: [
      { op: 'start', answers: { [A1]: [hello()] } },
      { op: 'open', id: M1.id },
      { op: 'event', id: M1.id, event: { type: 'snapshot', data: remoteSnapshot } },
      { op: 'snapshot' }, { op: 'terminals' }, { op: 'list' }, { op: 'paired' }, { op: 'usageMachines' },
      { op: 'canMessage', id: M1.id }, { op: 'canMessage', id: 'mach_ffffffff' },
      ...events.map(event => ({ op: 'event', id: M1.id, event })),
      { op: 'browserTabEvents' }, { op: 'terminals' }, { op: 'snapshot' }, { op: 'list' },
      { op: 'clock', ms: 20_000 },
      // Up a while: one hello at once tells a revoke from a blip.
      { op: 'lost', id: M1.id, code: null, answers: { [A1]: [hello()] } },
      { op: 'list' },
    ],
  },
  {
    name: 'every hello outcome becomes a state',
    stored: [stored(M1, T1), stored(M2, T2)],
    localNetwork: 'blocked',
    steps: [
      { op: 'retry', id: M1.id, answers: { [A1]: [json(401, { error: 'Unknown device.' })] } },
      { op: 'retry', id: M1.id, answers: { [A1]: [{ status: 500, type: 'text/plain', text: 'oops' }] } },
      { op: 'retry', id: M1.id, answers: { [A1]: [hello({ apiVersion: 2 })] } },
      { op: 'retry', id: M1.id, answers: { [A1]: [{ error: 'connect ECONNREFUSED', code: 'ECONNREFUSED' }] } },
      { op: 'retry', id: M1.id, answers: { [A1]: [{ error: 'No answer in time.', code: 'ETIMEDOUT' }] } },
      { op: 'retry', id: M1.id, answers: { [A1]: [{ error: 'no route', code: 'EHOSTUNREACH' }] } },
      { op: 'retry', id: M2.id, answers: { [A2]: [{ error: 'no route', code: 'EHOSTUNREACH' }] } },
      { op: 'probe', value: 'granted' },
      { op: 'retry', id: M2.id, answers: { [A2]: [{ error: 'no route', code: 'EHOSTUNREACH' }] } },
      { op: 'probe', value: 'throws' },
      { op: 'retry', id: M2.id, answers: { [A2]: [{ error: 'no network', code: 'ENETUNREACH' }] } },
      { op: 'retry', id: M2.id, answers: { [A2]: [{ error: 'odd', code: 'EWHAT' }] } },
      { op: 'retry', id: M2.id, answers: { [A2]: [{ error: 'no code' }] } },
      { op: 'retry', id: M2.id, answers: { [A2]: [json(200, { machine: 'Studio.local' })] } },
      { op: 'retry', id: M2.id, answers: { [A2]: [oldHello] } },
      { op: 'list' },
      { op: 'reconnect', id: M1.id, answers: { [A1]: [hello({ capabilities: undefined, machine: 7, server: undefined })] } },
      { op: 'list' },
    ],
  },
  {
    name: 'a sealed key the desktop app does not open is tried again later',
    stored: [stored(M1, 'c2VhbGVkIGJ5IHNhZmVTdG9yYWdl', 'safeStorage')],
    steps: [{ op: 'start' }, { op: 'list' }],
  },
  {
    name: 'a feed that drops soon after opening backs off',
    stored: [stored(M1, T1)],
    steps: [
      { op: 'retry', id: M1.id, answers: { [A1]: [hello()] } },
      { op: 'event', id: M1.id, event: { type: 'snapshot', data: remoteSnapshot } },
      { op: 'clock', ms: 5000 },
      { op: 'lost', id: M1.id, code: 'ECONNRESET', message: 'read ECONNRESET' },
      { op: 'list' },
      { op: 'lost', id: M1.id, code: null },
      { op: 'list' },
    ],
  },
  {
    name: 'requests for a machine\'s objects are passed on, or refused here',
    stored: [stored(M1, T1), stored(M2, T2)],
    steps: [
      { op: 'retry', id: M1.id, answers: { [A1]: [hello()] } },
      { op: 'event', id: M1.id, event: { type: 'snapshot', data: remoteSnapshot } },
      { op: 'retry', id: M2.id, answers: { [A2]: [oldHello] } },
      { op: 'event', id: M2.id, event: { type: 'snapshot', data: { agents: [{ id: 'a9', name: 'Old' }], projects: [] } } },
      { op: 'request', method: 'GET', url: '/api/state' },
      { op: 'request', method: 'GET', url: '/api/agents/a-local/entries' },
      { op: 'request', method: 'GET', url: `/api/agents/${M1.id}--a1/entries`, answers: { [A1]: [json(200, [{ id: 'e1', agentId: 'a1', text: 'x' }, { id: 'e2', agentId: 'a2', conversationId: 'c1' }])] } },
      { op: 'request', method: 'GET', url: `/api/agents/${M1.id}--a%20b%2Fc%C3%A9/entries`, answers: { [A1]: [json(200, [])] } },
      { op: 'request', method: 'PATCH', url: `/api/agents/${M1.id}--a1`, body: { model: 'opus', projectId: `${M1.id}--p1` }, answers: { [A1]: [json(200, { id: 'a1', name: 'Mini Ada', projectId: 'p1', model: 'opus' })] } },
      { op: 'request', method: 'PATCH', url: `/api/agents/${M2.id}--a9`, body: { name: 'Renamed' } },
      { op: 'request', method: 'PATCH', url: `/api/agents/${M2.id}--a9`, body: { model: 'gpt' }, answers: { [A2]: [json(200, { id: 'a9', name: 'Old', model: 'gpt' })] } },
      { op: 'request', method: 'POST', url: '/api/agents', body: { name: 'New', machineId: M1.id, projectId: `${M1.id}--p1`, engine: 'claude' }, answers: { [A1]: [json(201, { id: 'a4', name: 'New', projectId: 'p1' })] } },
      { op: 'request', method: 'POST', url: '/api/agents', body: { name: 'New', machineId: '' } },
      { op: 'request', method: 'POST', url: '/api/agents', body: { name: 'New', machineId: 7 } },
      { op: 'request', method: 'POST', url: '/api/agents', body: { machineId: M1.id, projectId: `${M2.id}--p` } },
      { op: 'request', method: 'POST', url: '/api/agents', body: { machineId: 'mach_ffffffff' } },
      { op: 'request', method: 'POST', url: '/api/agents', body: { name: 'Local' } },
      { op: 'request', method: 'POST', url: '/api/models/refresh', body: { machineId: M2.id } },
      { op: 'request', method: 'GET', url: `/api/storage?agent=${M1.id}--a1` },
      { op: 'request', method: 'GET', url: `/api/work?agent=${M1.id}--a1&project=${M2.id}--p` },
      { op: 'request', method: 'GET', url: `/api/files/read?agent=${M1.id}--a1&path=/a%20b/c+d.txt&ids=${M1.id}--x,y,${M1.id}--z&q=~!'()*%2F%E2%9C%93`, answers: { [A1]: [json(200, { path: '/a b/c d.txt', text: 'hi' })] } },
      { op: 'request', method: 'GET', url: `/api/work/changes?project=${M1.id}--p1&branch=${M1.id}--feat&project2=${M1.id}--p1`, answers: { [A1]: [json(200, { changes: [{ projectId: 'p1', agentId: 'a1' }] })] } },
      { op: 'request', method: 'GET', url: `/api/git/diff?agent=${M1.id}--a1&path=a/../b`, answers: { [A1]: [json(200, { diff: '' })] } },
      { op: 'request', method: 'GET', url: `/api/terminals/busy?ids=t-local,${M1.id}--t1,${M1.id}--t2,${M2.id}--t3,,mach_ffffffff--t4`, answers: { [A1]: [json(200, { t1: 'vim', t2: 5, t9: 'top' })], [A2]: [{ error: 'gone', code: 'ECONNRESET' }] } },
      { op: 'request', method: 'GET', url: '/api/terminals/busy?ids=t-local' },
      { op: 'request', method: 'GET', url: `/api/agents/${M1.id}--a1/attachments/f.png`, answers: { [A1]: [{ status: 200, type: 'image/png', text: 'PNGDATA', headers: { 'cache-control': 'private, max-age=60', 'x-content-type-options': 'nosniff', 'x-other': 'dropped' } }] } },
      { op: 'request', method: 'POST', url: `/api/agents/${M1.id}--a1/attachments`, raw: { type: 'image/png', fileName: 'shot.png', text: 'RAWBYTES' }, answers: { [A1]: [json(201, { id: 'att1', name: 'shot.png', agentId: 'a1' })] } },
      { op: 'request', method: 'POST', url: `/api/agents/${M1.id}--a1/attachments`, raw: { text: 'NOTYPE' }, answers: { [A1]: [json(201, { id: 'att2' })] } },
      { op: 'request', method: 'POST', url: `/api/agents/${M1.id}--a1/messages`, body: { text: `hi @${M1.id}--a2`, mentions: [{ agentId: `${M1.id}--a2` }], agentIds: [`${M1.id}--a2`, 3] }, answers: { [A1]: [json(200, { ok: true, conversationId: 'c9' })] } },
      { op: 'request', method: 'POST', url: '/api/terminals', body: { agentId: `${M1.id}--a1`, cwd: '/x' }, answers: { [A1]: [json(201, { id: 't5', title: 'zsh', agentId: 'a1' })] } },
      { op: 'request', method: 'POST', url: `/api/conversations/${M1.id}--c1/stop`, answers: { [A1]: [json(200, { id: 'c1', startedBy: 'a1', participants: ['a1', 'a2'], state: 'stopped' })] } },
      { op: 'request', method: 'POST', url: '/api/projects', body: { machineId: M1.id, path: '/Users/mini/x' }, answers: { [A1]: [json(201, { id: 'p3', name: 'x', path: '/Users/mini/x' })] } },
      { op: 'request', method: 'DELETE', url: `/api/agents/${M1.id}--a2`, answers: { [A1]: [{ status: 204, type: '', text: '' }] } },
      { op: 'request', method: 'GET', url: `/api/agents/${M1.id}--a1/memory`, answers: { [A1]: [json(404, { error: 'No agent.' })] } },
      { op: 'request', method: 'GET', url: `/api/agents/${M1.id}--a1/entries`, answers: { [A1]: [{ error: 'connect ECONNREFUSED', code: 'ECONNREFUSED' }] } },
      { op: 'request', method: 'GET', url: `/api/agents/${M1.id}--a1/entries`, answers: { [A1]: [json(200, 'just a string')] } },
      { op: 'request', method: 'GET', url: `/api/agents/${M1.id}--a1/entries`, answers: { [A1]: [{ status: 200, type: 'application/json', text: 'not json' }] } },
      { op: 'request', method: 'GET', url: `/api/agents/${M1.id}--a1/entries`, answers: { [A1]: [json(401, { error: 'Unknown device.' })] } },
      { op: 'request', method: 'GET', url: `/api/agents/${M1.id}--a1/entries` },
      { op: 'list' },
    ],
  },
  {
    name: 'the machine routes',
    stored: [stored(M1, T1), stored(M2, T2)],
    steps: [
      { op: 'retry', id: M1.id, answers: { [A1]: [hello()] } },
      { op: 'event', id: M1.id, event: { type: 'snapshot', data: remoteSnapshot } },
      { op: 'event', id: M1.id, event: events.find(e => e.type === 'browserTabs') },
      { op: 'request', method: 'GET', url: '/api/machines' },
      { op: 'request', method: 'PATCH', url: `/api/machines/${M1.id}`, body: { name: '  ' } },
      { op: 'request', method: 'PATCH', url: `/api/machines/${M1.id}`, body: { name: 'Mini\u0007  two ' } },
      { op: 'request', method: 'PATCH', url: '/api/machines/mach_ffffffff', body: { name: 'x' } },
      { op: 'request', method: 'GET', url: `/api/machines/${M1.id}/archive`, answers: { [A1]: [json(200, [{ id: 'old1', name: 'Gone', agentId: 'old1', projectId: 'p1', removedAt: 5 }])] } },
      { op: 'request', method: 'GET', url: `/api/machines/${M2.id}/archive` },
      { op: 'request', method: 'GET', url: `/api/machines/${M1.id}/prs?refresh=1&other=2`, answers: { [A1]: [json(200, { pullRequests: [{ number: 1, agentId: 'a1', projects: [{ id: 'p1', name: 'site' }] }, { number: 2 }], fetchedAt: 9 })] } },
      { op: 'request', method: 'GET', url: `/api/machines/${M1.id}/prs/detail?repo=o/r&number=7&refresh=true&x=y`, answers: { [A1]: [json(200, { number: 7, agentId: 'a1' })] } },
      { op: 'request', method: 'GET', url: `/api/machines/${M1.id}/usage/claude`, answers: { [A1]: [json(200, { engine: 'claude', windows: [] })] } },
      { op: 'request', method: 'POST', url: `/api/machines/${M1.id}/usage/co%20dex/refresh`, answers: { [A1]: [json(200, { engine: 'codex', windows: [] })] } },
      { op: 'request', method: 'GET', url: `/api/machines/${M1.id}/folders`, answers: { [A1]: [json(200, { path: '/Users/mini', folders: [] })] } },
      { op: 'request', method: 'GET', url: `/api/machines/${M1.id}/folders?path=/Users/mini/a%20b`, answers: { [A1]: [json(200, { path: '/Users/mini/a b', folders: [] })] } },
      { op: 'request', method: 'GET', url: `/api/machines/${M1.id}/folders?path=a&path=b` },
      { op: 'request', method: 'GET', url: '/api/machines/mach_ffffffff/folders' },
      { op: 'request', method: 'POST', url: `/api/machines/${M1.id}/reconnect`, answers: { [A1]: [hello()] } },
      { op: 'request', method: 'DELETE', url: `/api/machines/${M1.id}` },
      { op: 'request', method: 'DELETE', url: `/api/machines/${M1.id}` },
      { op: 'list' },
    ],
  },
  {
    name: 'pairing',
    stored: [stored(M1, T1), stored(M2, T2)],
    steps: [
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: 'nope' } },
      { op: 'request', method: 'POST', url: '/api/machines', body: {} },
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://8.8.8.8:4330/pair#${CODE}` } },
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://100.64.0.9:4330/pair#${CODE}` }, answers: { '100.64.0.9:4330': [{ error: 'connect ECONNREFUSED', code: 'ECONNREFUSED' }] } },
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://100.64.0.9:4330/pair#${CODE}` }, answers: { '100.64.0.9:4330': [json(403, { error: 'No.' })] } },
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://100.64.0.9:4330/pair#${CODE}` }, answers: { '100.64.0.9:4330': [json(429, { error: `Slow down. ${'x'.repeat(250)}` })] } },
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://100.64.0.9:4330/pair#${CODE}` }, answers: { '100.64.0.9:4330': [json(429, {})] } },
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://100.64.0.9:4330/pair#${CODE}` }, answers: { '100.64.0.9:4330': [json(409, {})] } },
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://100.64.0.9:4330/pair#${CODE}` }, answers: { '100.64.0.9:4330': [json(201, { token: 'bad', device: { id: 'dev_x' } })] } },
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `  podcode://100.64.0.9:4330/pair#${CODE}  ` }, answers: { '100.64.0.9:4330': [json(201, { token: T3, device: { id: 'dev_1111222233334444', name: 'Laptop' }, machine: 'newbox.local', instanceId: 'inst_aaaaaaaaaaaaaaaa', apiVersion: 1, server: { version: '1.0.0', commit: 'f00', build: 'b1' } }), hello({ machine: 'newbox.local', instanceId: 'inst_aaaaaaaaaaaaaaaa' })] } },
      // The same PodCode at the same address: the same machine.
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://${M1.host}:${M1.port}/pair#${CODE}`, name: 'Renamed mini' }, answers: { [A1]: [json(201, { token: T3, device: { id: 'dev_1111222233334444' }, machine: 'mini.local', instanceId: M1.instanceId, apiVersion: 1 }), hello()] } },
      // The same instance at another address, proven: the same machine at its new address.
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://192.168.1.7:4330/pair#${CODE}` }, answers: { '192.168.1.7:4330': [json(201, { token: T1, device: { id: M1.deviceId }, machine: 'mini.local', instanceId: M1.instanceId, apiVersion: 1 }), { prove: T3 }, hello()] } },
      // Claimed but not proven: a new machine, the stored one untouched.
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://192.168.1.8:4330/pair#${CODE}` }, answers: { '192.168.1.8:4330': [json(201, { token: T2, device: { id: 'dev_9999' }, machine: 'mini.local', instanceId: M1.instanceId, apiVersion: 1 }), { prove: T2 }, hello()] } },
      // Paired before instance ids: the same address is the same machine.
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://${M2.host}:${M2.port}/pair#${CODE}` }, answers: { [A2]: [json(201, { token: T2, device: { id: M2.deviceId }, machine: 'Studio.local', instanceId: 'inst_bbbbbbbbbbbbbbbb', apiVersion: 1 }), oldHello] } },
      // A name another machine has: the address is added.
      { op: 'request', method: 'POST', url: '/api/machines', body: { link: `podcode://[fd7a:115c:a1e0::5]:4330/pair#${CODE}` }, answers: { '[fd7a:115c:a1e0::5]:4330': [json(201, { token: T3, device: { id: 'dev_5' }, machine: 'newbox.local', instanceId: 'inst_cccccccccccccccc', apiVersion: 1 }), hello()] } },
      { op: 'list' },
    ],
  },
  {
    name: 'mail with a machine\'s agents',
    stored: [stored(M1, T1), stored(M2, T2)],
    mail: ['delivered', { throw: 'The core is busy.', retryLater: true }, { throw: 'No such agent.' }, 'cancelled', 'delivered', 'delivered'],
    steps: [
      { op: 'retry', id: M1.id, answers: { [A1]: [hello()] } },
      { op: 'event', id: M1.id, event: { type: 'snapshot', data: remoteSnapshot } },
      { op: 'retry', id: M2.id, answers: { [A2]: [oldHello] } },
      { op: 'event', id: M2.id, event: { type: 'snapshot', data: { agents: [], projects: [] } } },
      {
        op: 'setMail',
        answers: {
          [A1]: [
            json(200, [
              { id: 'q1', fromAgentId: 'a1', toAgentId: `remote:${M1.deviceId}:a-local`, text: 'one', status: 'queued' },
              { id: 'q2', fromAgentId: 'a1', toAgentId: `remote:${M1.deviceId}:a-local`, text: 'two', status: 'queued' },
              { id: 'q3', fromAgentId: 'a1', toAgentId: `remote:${M1.deviceId}:a-local`, text: 'three', status: 'queued' },
              { id: 'q4', fromAgentId: 'a1', toAgentId: 'remote:dev_other:x', text: 'not ours', status: 'queued' },
              { fromAgentId: 'a1' },
            ]),
            json(200, { ok: true }), json(200, { ok: true }),
          ],
        },
      },
      { op: 'sendMail', id: M1.id, body: { id: 'out1', fromAgentId: 'a-local', fromName: 'Ada', toAgentId: 'a1', text: 'Hi', expectsReply: true }, answers: { [A1]: [json(201, { id: 'mx1', conversationId: 'cx1', fromAgentId: `remote:${M1.deviceId}:a-local`, toAgentId: 'a1', status: 'queued' })] } },
      { op: 'sendMail', id: M1.id, body: { id: 'out2', fromAgentId: 'a-local', fromName: 'Ada', toAgentId: 'a1', text: 'Again', expectsReply: false }, answers: { [A1]: [{ error: 'No answer in time.', code: 'ETIMEDOUT' }, json(200, { id: 'mx2', conversationId: 'cx1' })] } },
      { op: 'sendMail', id: M1.id, body: { id: 'out3' }, answers: { [A1]: [{ error: 'refused', code: 'ECONNREFUSED' }, { error: 'refused', code: 'ECONNREFUSED' }] } },
      { op: 'sendMail', id: M1.id, body: { id: 'out4' }, answers: { [A1]: [json(400, { error: 'Too long.' })] } },
      { op: 'sendMail', id: M1.id, body: { id: 'out5' }, answers: { [A1]: [{ status: 503, type: 'text/plain', text: 'busy' }] } },
      { op: 'sendMail', id: M1.id, body: { id: 'out6' }, answers: { [A1]: [json(201, { id: 'mx6' })] } },
      { op: 'sendMail', id: M2.id, body: { id: 'out7' } },
      { op: 'sendMail', id: 'mach_ffffffff', body: { id: 'out8' } },
      { op: 'entries', id: M1.id, agentId: 'a 1', answers: { [A1]: [json(200, [{ id: 'e1', text: 'x' }])] } },
      { op: 'entries', id: M1.id, agentId: 'a1', answers: { [A1]: [json(404, { error: 'No such agent.' })] } },
      { op: 'entries', id: M1.id, agentId: 'a1', answers: { [A1]: [json(500, {})] } },
      { op: 'entries', id: M1.id, agentId: 'a1', answers: { [A1]: [{ error: 'gone', code: 'ECONNRESET' }] } },
      { op: 'usage', id: M1.id, engine: 'claude', answers: { [A1]: [json(200, { engine: 'claude', windows: [{ label: '5h', percent: 12 }] })] } },
      { op: 'usage', id: M1.id, engine: 'codex', answers: { [A1]: [json(404, { error: 'No reader.' })] } },
      { op: 'usage', id: M1.id, engine: 'codex', answers: { [A1]: [json(200, { windows: 'no' })] } },
      { op: 'usage', id: M2.id, engine: 'claude' },
      { op: 'event', id: M1.id, event: { type: 'message', message: { id: 'q5', fromAgentId: 'a1', toAgentId: `remote:${M1.deviceId}:a-local`, text: 'five', status: 'queued' } }, answers: { [A1]: [json(200, { ok: true })] } },
      { op: 'event', id: M1.id, event: { type: 'message', message: { id: 'q6', fromAgentId: 'a1', toAgentId: `remote:${M1.deviceId}:a-local`, text: 'six', status: 'delivered' } } },
      { op: 'event', id: M1.id, event: { type: 'message', message: { id: 'mx1', fromAgentId: `remote:${M1.deviceId}:a-local`, toAgentId: 'a1', text: 'Hi', status: 'delivered' } } },
      { op: 'sendMail', id: M1.id, body: { id: 'out9' }, answers: { [A1]: [json(401, {})] } },
      { op: 'sendMail', id: M1.id, body: { id: 'out10' } },
      { op: 'list' },
    ],
  },
];
