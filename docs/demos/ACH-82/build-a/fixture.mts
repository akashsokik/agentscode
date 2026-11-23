/**
 * ACH-82 build: the built composer on a throwaway data dir (OSI-N5, ACH-N68, ACH-N71). Temp HOME and
 * PODCODE_HOME, FakeRunner (no provider calls), loopback only, real user-key login.
 *
 * Run from the repo root: node docs/demos/ACH-82/build-a/fixture.mts <distDir>
 * A second loopback port (PORT + 1) switches every agent's state: GET /state/idle or /state/running.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const distDir = path.resolve(process.argv[2] ?? 'dist');
const port = Number(process.env.PORT ?? 4801);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-ach82-ui-'));
process.env.HOME = home;
process.env.PODCODE_HOME = path.join(home, '.podcode');
// The server only accepts sockets from its own port (isLocalOrigin), read from PORT at import.
process.env.PORT = String(port);

const { Store } = await import('../../../../server/store.ts');
const { AgentManager } = await import('../../../../server/manager.ts');
const { Hub } = await import('../../../../server/hub.ts');
const { UserKey } = await import('../../../../server/userAuth.ts');
const { createServer } = await import('../../../../server/app.ts');
const { FakeRunner } = await import('../../../../tests/helpers.ts');
const { UsageTracker } = await import('../../../../server/usage.ts');
const { gitEnv } = await import('../../../../server/envHygiene.ts');

const store = new Store(process.env.PODCODE_HOME);
store.load();
store.settings.superWake = false;
store.settings.superPaused = true;
const hub = new Hub();
const engines = Object.fromEntries(['claude', 'codex', 'orcacode'].map(k => [k, { available: true, path: '/usr/bin/false', version: '0.0.0' }])) as ConstructorParameters<typeof AgentManager>[2];
const manager = new AgentManager(store, hub, engines, {
  createRunner: ctx => new FakeRunner(ctx),
  dreamEngine: async () => ({ text: '{}', tokens: 0, costUsd: 0 }),
  worktreesRoot: path.join(home, 'worktrees'),
});
manager.init();
UsageTracker.prototype.usage = async engine => ({ engine, windows: [], fetchedAt: Date.now() });
// What the model picker names, as each CLI would report it. It is the one place a model is named (ACH-D70).
const named = (label: string, effort: string) => ({ defaultLabel: label, defaultEffort: effort, models: [], efforts: ['low', 'medium', 'high'], discovered: true });
(manager as unknown as { models: Record<string, unknown> }).models = { claude: named('Opus 5.5', 'medium'), codex: named('GPT-5.3 Codex', 'high'), orcacode: named('Default', 'medium') };

const now = Date.now();
const MIN = 60_000;
const repo = path.join(home, 'agent-comms-harness');
const git = (args: string[], cwd = repo) => execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' }).trim();
fs.mkdirSync(repo, { recursive: true });
git(['init', '-b', 'main']);
git(['config', 'user.name', 'Demo']);
git(['config', 'user.email', 'demo@example.invalid']);
fs.writeFileSync(path.join(repo, 'README.md'), '# agent-comms-harness\n');
git(['add', '.']);
git(['commit', '-m', 'Initial commit']);
const project = manager.addProject({ path: repo, name: 'agent-comms-harness' });

/** Jun: a project agent on its own branch. Solo: one project, no branch of its own. Cody: another engine, which reports no context. */
const ids: Record<string, string> = {};
const jun = await manager.create({ name: 'Jun', engine: 'claude', projectIds: [project.id], role: 'dev', worktree: true, branch: 'feat/ACH-82-composer-footer-demo' });
const solo = await manager.create({ name: 'Solo', engine: 'claude', projectIds: [project.id], role: 'dev' });
const cody = await manager.create({ name: 'Cody', engine: 'codex', projectIds: [project.id], role: 'dev', worktree: true, branch: 'feat/cody-work' });
const lead = await manager.create({ name: 'SuperAgent', engine: 'claude', projectIds: null }, { super: true });
for (const a of [jun, solo, cody, lead]) { ids[a.name] = a.id; a.dreaming = false; a.turns = 3; a.sessionId = `session-${a.name}`; }
jun.autonomy = 'ask'; solo.autonomy = 'full'; cody.autonomy = 'edits';
jun.context = { used: 62_000, window: 200_000 };
solo.context = { used: 24_000, window: 200_000 };
lead.context = { used: 60_000, window: 200_000 };

const announce = () => hub.broadcast({ type: 'snapshot', data: manager.snapshot() });
function apply(state: string) {
  const running = state === 'running';
  for (const a of [jun, solo, cody, lead]) {
    a.status = running ? 'working' : 'done';
    a.activity = running ? 'Running the checks' : '';
    a.turnStartedAt = running ? now - 3 * MIN : null;
    a.currentTask = running ? { summary: 'Build the one-row composer footer', source: 'user' } : null;
    a.lastActiveAt = now - MIN;
    a.queued = 0;
  }
  if (running) { jun.queued = 1; cody.queued = 2; }
  announce();
}
apply('idle');

store.settings.superPaused = false;
store.flush();
const auth = new UserKey();
const server = createServer(manager, hub, { distDir, auth });
const control = http.createServer((req, res) => {
  const state = /^\/state\/(idle|running)$/.exec(req.url ?? '')?.[1];
  if (!state) { res.writeHead(404).end('Unknown state'); return; }
  try { apply(state); res.writeHead(200).end(state); } catch (err) { res.writeHead(500).end(String(err)); }
});
control.listen(port + 1, '127.0.0.1');
server.listen(port, '127.0.0.1', () => {
  const info = { home, ids, project: project.id, origin: `http://127.0.0.1:${port}`, control: `http://127.0.0.1:${port + 1}`, login: `http://127.0.0.1:${port}/login?code=${auth.newLoginCode()}` };
  fs.writeFileSync(process.env.ACH82_INFO ?? path.join(home, 'fixture.json'), JSON.stringify(info));
  console.log(JSON.stringify({ ...info, login: '(in the info file)' }));
});
async function stop() { control.close(); server.close(); await manager.shutdown(); process.exit(0); }
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
