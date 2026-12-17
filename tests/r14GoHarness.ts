// ACH-554: shared adapter for the g-o native claim scenarios. All operations go through
// contract/target.ts's existing startRust; cached views only make the original assertions readable.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Agent, AgentTask, SuperIssue } from '../shared/types.ts';
import { startRust, ContractHttpError, type Target } from './contract/target.ts';
import { waitFor } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
export const status = (error: unknown) => error instanceof ContractHttpError ? error.status : -1;
export async function claimTeam(ctx: TestContext, prompts = false) {
  await ensureRustTestBinaries();
  const h = await startRust(); ctx.after(() => h.stop());
  await h.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00', superPaused: true });
  const web = await h.api.addProject({ path: h.dir('web') });
  const api = await h.api.addProject({ path: h.dir('api') });
  const ada: Agent = await h.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id });
  const bo: Agent = await h.api.createAgent({ name: 'Bo', engine: 'claude', projectId: web.id });
  const cy: Agent = await h.api.createAgent({ name: 'Cy', engine: 'claude', projectId: api.id });
  const al: Agent = await h.api.createAgent({ name: 'Al', engine: 'claude', projectIds: null });
  const lea: Agent = await h.api.createAgent({ name: 'Lea', engine: 'claude', projectId: web.id, role: 'lead' });
  const rhea: Agent = await h.api.createAgent({ name: 'Rhea', engine: 'claude', projectId: web.id, role: 'reviewer' });
  const tess: Agent = await h.api.createAgent({ name: 'Tess', engine: 'claude', projectId: web.id, role: 'tester' });
  const tokens = new Map<string, string>();
  const histories = new Map<string, Set<string>>();
  const tasks = new Map<string, AgentTask | null | undefined>();
  const store = { agents: new Map<string, Agent>(), dataDir: h.home, messages: [] as any[] };
  let issues: SuperIssue[] = []; let view: any; let pending: any[] = [];
  const turns = (id: string) => h.engines.turns.filter(turn => turn.token && histories.get(id)?.has(turn.token));
  const refresh = async () => {
    const state = await h.api.state(); view = await h.api.superView(); issues = view.issues;
    store.agents = new Map(state.agents.map((a: Agent) => [a.id, a])); store.messages = state.messages;
    for (const agent of store.agents.values()) {
      const history = histories.get(agent.id) ?? new Set<string>();
      if (tokens.has(agent.id)) history.add(tokens.get(agent.id)!);
      for (const turn of h.engines.turns) if (agent.sessionId && turn.sessionId === agent.sessionId && turn.token) {
        history.add(turn.token); tokens.set(agent.id, turn.token);
      }
      histories.set(agent.id, history);
      const active = turns(agent.id).at(-1);
      if (active && !active.ended && agent.status === 'working') tasks.set(active.id, agent.currentTask);
    }
    pending = JSON.parse(fs.readFileSync(path.join(h.home, 'state.json'), 'utf8')).superPending ?? [];
  };
  const settle = async () => {
    await h.idle(); await refresh();
    // /idle drains core jobs; provider I/O arrives separately. Wait for each already-started
    // native turn before reading its prompt, instead of turning a timing race into an assertion.
    for (const agent of store.agents.values()) if (agent.status === 'working' && (!turns(agent.id).length || turns(agent.id).at(-1)?.ended)) {
      await waitFor(async () => { await refresh(); const current = store.agents.get(agent.id); return current?.status !== 'working' || h.engines.turns.some(t => t.sessionId === current?.sessionId && !t.ended); }, `engine turn for ${agent.name}`);
    }
    await refresh();
  };
  const callToken = async (token: string, tool: string, args: Record<string, unknown> = {}) => {
    const r = await h.api.comms(token, tool, args);
    await settle();
    if (r.status !== 200) {
      const e = new ContractHttpError('POST', '/api/comms', r);
      // The old in-process exception's message was the native refusal itself.
      if (typeof r.json?.error === 'string') e.message = r.json.error;
      throw e;
    }
    return r.json?.podcodeMidTurnMail ? r.json.result : r.json;
  };
  const work = async (agent: Agent, text = `Keep going. ${agent.id}`) => {
    if (store.agents.get(agent.id)?.status === 'working') return tokens.get(agent.id)!;
    await h.api.send(agent.id, text);
    const turn = await h.engines.nextTurn({ text }); tokens.set(agent.id, turn.token!); await settle(); return turn.token!;
  };
  const idle = async (agent: Agent) => {
    const turn = turns(agent.id).at(-1)!; await turn.complete();
    await waitFor(async () => { await settle(); return store.agents.get(agent.id)?.status !== 'working' || turns(agent.id).some(t => t.id !== turn.id && !t.ended); }, `completion or next native turn for ${agent.name}`);
  };
  const issue = (id: string) => issues.find(i => i.id === id || i.key === id)!;
  const add = async (text: string, projectId: string | null = web.id, labels: string[] = []) => {
    await h.api.addIssue({ text, projectId }); await settle();
    let issue = issues.find(i => i.text === text)!;
    if (labels.length) { await h.api.updateIssue(issue.id, { labels }); await settle(); issue = issues.find(i => i.id === issue.id)!; }
    return issue;
  };
  const mutate = async (operation: Promise<unknown>) => { const result = await operation; await settle(); return result; };
  const manager = {
    addProject: h.api.addProject.bind(h.api),
    addIssue: (input: Record<string, unknown>) => mutate(h.api.addIssue(input)),
    updateIssue: (id: string, patch: Record<string, unknown>) => mutate(h.api.updateIssue(id, patch)),
    updateSettings: (patch: Record<string, unknown>) => mutate(h.api.settings(patch)),
    update: (id: string, patch: Record<string, unknown>) => mutate(h.api.updateAgent(id, patch)),
    create: (input: Record<string, unknown>) => h.api.createAgent(input),
    createSuper: () => h.api.createSuper(),
    send: (id: string, text: string) => mutate(h.api.send(id, text)),
    stop: (id: string) => mutate(h.api.stop(id)), remove: (id: string) => mutate(h.api.removeAgent(id)),
    issueAction: (id: string, action: string) => mutate(h.api.call('POST', `/api/super/issues/${id}/${action}`, {})),
    superView: () => view, commsTool: callToken,
  };
  const runner = (id: string) => ({
    get sent() { return turns(id).map(t => ({ text: t.prompt, task: tasks.get(t.id) })); },
    get busy() { return store.agents.get(id)?.status === 'working'; },
    complete: () => idle(store.agents.get(id)!),
    get ctx() { return { commsToken: tokens.get(id) }; },
  });
  const tick = async () => { await h.http('POST', '/__contract/tick'); await settle(); };
  const mcpFor = async (token: string, executive = false) => {
    const transport = new StdioClientTransport({ command: path.resolve(import.meta.dirname, '../rust/target/release', process.platform === 'win32' ? 'podcode-mcp.exe' : 'podcode-mcp'), env: { PODCODE_TOKEN: token, PODCODE_TOOLS_URL: `${h.base}/api/comms`, PODCODE_EXECUTIVE: executive ? '1' : '', PATH: process.env.PATH ?? '' }, stderr: 'pipe' });
    const client = new Client({ name: 'test', version: '1.0.0' }); ctx.after(async () => { try { await client.close(); } finally { await transport.close(); } }); await client.connect(transport);
    return { client, call: async (name: string, args: Record<string, unknown>) => { const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] }; await settle(); return { ok: !result.isError, text: result.content.map(c => c.text).join('') }; } };
  };
  await settle();
  for (const agent of [ada, bo, cy, al, lea, rhea, tess]) await work(agent);
  if (prompts) await manager.updateSettings({ superPaused: false });
  return { ...h, dir: h.run, web, api, ada, bo, cy, al, lea, rhea, tess, tokens, store, manager, runner, settle, tick, add, issue, idle, work, mcpFor,
    call: (agent: Agent, tool: string, args: Record<string, unknown> = {}) => callToken(tokens.get(agent.id)!, tool, args),
    ready: async (agent: Agent) => ((await callToken(tokens.get(agent.id)!, 'list_ready_issues')).issues as SuperIssue[]).map(i => i.key),
    get issues() { return issues; }, get pendingNotes() { return pending; },
  };
}

/** Two native cores for the remaining machine contracts; only provider CLIs and LAN addresses are stand-ins. */
export async function pairedMachines(ctx: TestContext, beforePair?: (laptop: Target) => Promise<void>, seedMini?: (home: string, run: string) => void) {
  await ensureRustTestBinaries();
  const { freePort } = await import('./contract/target.ts');
  const mini = await startRust({ seed: seedMini, env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: '100.64.0.7' } });
  ctx.after(() => mini.stop());
  await mini.api.settings({ superPaused: true });
  const userHome = path.join(mini.run, 'home');
  const repo = path.join(userHome, 'app'); fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), stdio: 'pipe' });
  git('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n'); git('add', '.'); git('commit', '-q', '-m', 'first'); fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  const project = await mini.api.addProject({ path: repo });
  const agent: Agent = await mini.api.createAgent({ name: 'Mo', engine: 'claude', projectId: project.id });
  const remotePort = await freePort();
  const enabled = await mini.http('PATCH', '/api/remote', { enabled: true, port: remotePort });
  if (enabled.status !== 200) throw new Error(enabled.text);
  const link = async () => (await mini.http('POST', '/api/remote/pairing')).json.link as string;
  // Observe the real peer boundary, including upgrades. The proxy preserves the wire Host
  // and headers and lets tests distinguish "no request" from merely "no engine turn".
  const seen: http.IncomingHttpHeaders[] = [];
  const requests: { method: string; path: string }[] = [];
  let capabilities: string[] | null = null;
  const sockets = new Set<net.Socket>();
  const proxy = http.createServer((req, res) => {
    seen.push({ ...req.headers }); requests.push({ method: req.method ?? 'GET', path: req.url ?? '/' });
    const upstream = http.request({ host: '127.0.0.1', port: remotePort, method: req.method, path: req.url, headers: req.headers }, answer => {
      if (req.url === '/api/remote/hello' && capabilities !== null) {
        let text = ''; answer.on('data', data => { text += data; }); answer.on('end', () => {
          const body = JSON.stringify({ ...JSON.parse(text), capabilities });
          const headers = { ...answer.headers, 'content-length': String(Buffer.byteLength(body)) }; delete headers['transfer-encoding'];
          res.writeHead(answer.statusCode ?? 502, headers); res.end(body);
        });
      } else { res.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(res); }
    });
    upstream.on('error', () => res.destroy()); req.on('error', () => upstream.destroy()); req.pipe(upstream);
  });
  proxy.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  proxy.on('upgrade', (req, socket, head) => {
    seen.push({ ...req.headers }); requests.push({ method: req.method ?? 'GET', path: req.url ?? '/' });
    const upstream = net.connect({ host: '127.0.0.1', port: remotePort }, () => {
      upstream.write(req.method + ' ' + req.url + ' HTTP/' + req.httpVersion + '\r\n' + req.rawHeaders.reduce((out, value, i) => out + value + (i % 2 ? '\r\n' : ': '), '') + '\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy()); upstream.on('close', () => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); });
  ctx.after(() => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const dialPort = (proxy.address() as net.AddressInfo).port;
  const laptop = await startRust({ env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: '100.64.0.9', PODCODE_CONTRACT_MACHINES_DIAL: `100.64.0.7=${dialPort}` } });
  ctx.after(() => laptop.stop());
  await laptop.api.settings({ superPaused: true });
  await beforePair?.(laptop);
  const usedLink = await link();
  const added = await laptop.http('POST', '/api/machines', { link: usedLink });
  if (added.status !== 201) throw new Error(added.text);
  const view = added.json;
  const machine = async () => (await laptop.http('GET', '/api/machines')).json.find((m: any) => m.id === view.id);
  await waitFor(async () => (await machine())?.state === 'connected', 'native paired machine connected');
  Object.assign(view, await machine());
  const setCapabilities = async (value: string[]) => {
    capabilities = value;
    const reconnected = await laptop.http('POST', `/api/machines/${view.id}/reconnect`);
    if (reconnected.status !== 200) throw new Error(reconnected.text);
    await waitFor(async () => { const m = await machine(); return m.state === 'connected' && JSON.stringify(m.capabilities) === JSON.stringify(value); }, 'peer capability change');
  };
  return { mini, laptop, project, agent, repo, userHome, setCapabilities, remotePort, dialPort, view, machine, link, usedLink, added, seen, requests, agentId: `${view.id}--${agent.id}`, projectId: `${view.id}--${project.id}` };
}

/** Real main-process LAN relays joined to a native core by the shipped desktop channel. */
export async function desktopLaptop(ctx: TestContext, peerPort: number) {
  const { makeRun, removeRun, seedRustCore, childEnv, freePort, ContractApi } = await import('./contract/target.ts');
  const { CoreChannel } = await import('../electron/core-protocol.ts');
  const { LanRelays } = await import('../electron/lanRelay.ts');
  const { CORE_BINARY } = await import('../electron/coreSidecar.ts');
  const run = await makeRun(); seedRustCore(run.data);
  const port = await freePort(); let key = ''; let stderr = '';
  const routeEvents: Record<string, any>[] = [];
  const lan = new LanRelays({ connect: host => net.connect({ host: '127.0.0.1', port: host === '100.64.0.7' ? peerPort : 9 }) });
  const env = childEnv(run, port, ''); delete env.PODCODE_CONTRACT_KEY;
  const child = spawn(path.resolve(import.meta.dirname, '../rust/target/release', CORE_BINARY), ['--port', String(port), '--upstream', '0', '--data-dir', run.data, '--core-only', '--desktop-channel'], { env, detached: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  child.stderr.on('data', data => { stderr += data; });
  const channel = new CoreChannel(child.stdout, child.stdin, {
    request(payload, reply) {
      if (payload.type === 'podcode:user-token') { key = String(payload.token); reply({ type: payload.type, ok: true }); }
      else if (payload.type === 'podcode:secret') {
        // Test stand-in for main's OS keychain; exercise the real request/reply channel.
        reply({ type: payload.type, ok: true, data: payload.op === 'seal' ? Buffer.from(String(payload.data)).toString('base64') : Buffer.from(String(payload.data), 'base64').toString() });
      } else if (payload.type === 'podcode:lan') { routeEvents.push(payload); void lan.handle(payload, value => reply(value as any)); }
    },
    event(payload) { if (payload.type === 'podcode:lan') { routeEvents.push(payload); void lan.handle(payload, () => {}); } },
  });
  const kill = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* exited */ } };
  process.once('exit', kill);
  ctx.after(async () => {
    lan.closeAll(); child.stdin.end();
    const timer = setTimeout(kill, 2000);
    await exited; clearTimeout(timer); kill(); process.off('exit', kill);
    await channel.closed(); await removeRun(run);
  });
  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => { try { return !!key && (await fetch(base + '/api/health')).ok; } catch { return false; } }, 'desktop native core').catch(error => { throw new Error(`${error}: ${stderr}`); });
  const request: Target['http'] = async (method, route, body, headers = {}) => {
    const response = await fetch(base + route, { method, headers: { 'x-podcode-user': key, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text(); let json: any; try { json = JSON.parse(text); } catch { /* bytes */ }
    return { status: response.status, text, json, headers: response.headers };
  };
  const api = new ContractApi(request); await api.settings({ superPaused: true });
  return { base, key, http: request, api, lan, routeEvents };
}
