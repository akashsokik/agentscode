import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { CORE_BINARY } from '../electron/coreSidecar.ts';
import { withoutScriptOverrides } from '../server/envHygiene.ts';
import type { CheckExec } from '../server/checks.ts';
import { HttpError } from '../server/errors.ts';
import { handProcessToRust, processInRust, runCheckInRust } from '../server/processCore.ts';
import { harness, projectDir, settle } from './helpers.ts';

// ACH-310 (R9b-1): with the "process" family on Rust, podcode-core runs run_check's commands. This
// server keeps the tool's entry point (input, scope, one check per folder, who may run npm scripts)
// and asks the core over its keyed /__core/process/run-check; it never runs a check itself then.

/** A stand-in core: records each request and answers as `answer` says. */
async function fakeCore(answer: (body: Record<string, unknown>) => { status: number; json: unknown }) {
  const seen: { path: string; key: string | undefined; body: Record<string, unknown> }[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      const body = JSON.parse(text || '{}');
      seen.push({ path: req.url ?? '', key: req.headers['x-podcode-user'] as string | undefined, body });
      const { status, json } = answer(body);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

async function team() {
  const h = harness();
  const local: string[][] = [];
  (h.manager as unknown as { checkExec: CheckExec }).checkExec = async (_bin, args) => { local.push(args); return { code: 0, stdout: 'ran here', stderr: '' }; };
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const tess = await h.manager.create({ name: 'Tess', engine: 'claude', projectId: null, role: 'tester' });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  h.manager.send(tess.id, 'Test.');
  h.manager.send(ada.id, 'Code.');
  await settle();
  const call = (id: string, args: Record<string, unknown>) => h.manager.commsTool(h.runner(id).ctx.commsToken!, 'run_check', args);
  return { h, web, tess, ada, local, call };
}

test('off by default: run_check runs here, as before', async () => {
  assert.equal(processInRust(), false);
  const t = await team();
  const result = await t.call(t.tess.id, { project: 'web', command: 'git status' }) as { untrusted: { output: string } };
  assert.equal(result.untrusted.output, 'ran here');
  assert.ok(t.local.length > 0);
});

test('with the process family on Rust, the core runs the check: with the folder and options the manager settled, never here', async () => {
  const core = await fakeCore(body => body.command === 'npm test' && body.scripts !== true
    ? { status: 403, json: { error: 'Refused: npm test runs the project\'s own code, which needs Full access.' } }
    : { status: 200, json: { command: body.command, exitCode: 0, output: 'ran in the core' } });
  handProcessToRust({ url: core.url, key: 'the-key' });
  try {
    const t = await team();
    const result = await t.call(t.tess.id, { project: 'web', command: 'git log', count: 3, ref: 'main' }) as { project: string; exitCode: number; untrusted: { output: string } };
    assert.deepEqual([result.project, result.exitCode, result.untrusted.output], ['web', 0, 'ran in the core']);
    assert.deepEqual(core.seen[0], { path: '/__core/process/run-check', key: 'the-key', body: { cwd: t.web.path, command: 'git log', count: 3, ref: 'main', scripts: false } });
    assert.equal(t.local.length, 0, 'nothing ran here');
    // The manager's own refusals come first, as before: input, then the caller's scope and role.
    await assert.rejects(t.call(t.tess.id, { project: 'web', command: 'git push' }), (e: unknown) => e instanceof HttpError && e.status === 400);
    await assert.rejects(t.call(t.ada.id, { project: 'web', command: 'git status' }), (e: unknown) => e instanceof HttpError && e.status === 403);
    assert.equal(core.seen.length, 1, 'refused before the core was asked');
    // The core's refusal is a 403, as runCheck's CheckError is; Full access goes to it as scripts.
    await assert.rejects(t.call(t.tess.id, { project: 'web', command: 'npm test' }), (e: unknown) => e instanceof HttpError && e.status === 403 && /Full access/.test(e.message));
    await t.h.manager.update(t.tess.id, { autonomy: 'full' });
    assert.equal((await t.call(t.tess.id, { project: 'web', command: 'npm test' }) as { exitCode: number }).exitCode, 0);
    assert.equal(core.seen.at(-1)!.body.scripts, true);
    assert.equal(t.local.length, 0);
  } finally {
    handProcessToRust(null);
    await core.close();
  }
});

test('a core that does not answer is an error, never a check run here instead', async () => {
  const core = await fakeCore(() => ({ status: 200, json: {} }));
  const url = core.url;
  await core.close();
  handProcessToRust({ url, key: 'k' });
  try {
    const t = await team();
    await assert.rejects(t.call(t.tess.id, { project: 'web', command: 'git status' }), (e: unknown) => e instanceof HttpError && e.status === 500 && /did not run the check/.test(e.message));
    assert.equal(t.local.length, 0);
    // An answer that is not a result is an error too.
    const odd = await fakeCore(() => ({ status: 200, json: { not: 'a result' } }));
    handProcessToRust({ url: odd.url, key: 'k' });
    await assert.rejects(runCheckInRust('/tmp', 'git status', { scripts: false }), /answered 200/);
    await odd.close();
  } finally {
    handProcessToRust(null);
  }
});

const BINARY = path.join(import.meta.dirname, '..', 'rust', 'target', 'release', CORE_BINARY);

test('podcode-core drops the scripts\' path overrides before it starts anything, as boot.ts does (ACH-N8)', { skip: fs.existsSync(BINARY) ? false : 'No Rust build (npm run build:core).' }, () => {
  // Electron hands the core its own environment (coreSidecar.ts coreEnv): a restart run's overrides would
  // reach every check the core runs. It drops them first thing, and says which.
  const run = spawnSync(BINARY, ['--version'], { env: { ...withoutScriptOverrides(process.env), PODCODE_PREV: '/the/real/previous.app', AGENTSCODE_NEW_BUILD: '/the/real/build' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /^\[env\] not passing PODCODE_PREV, AGENTSCODE_NEW_BUILD on to agents and terminals\.$/m);
});
