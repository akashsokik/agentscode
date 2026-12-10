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
import { handProcessToRust, MergeOutcomeUnknown, mergeIssueInRust, processInRust, reviewSandboxInRust, runCheckInRust } from '../server/processCore.ts';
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

// ---- merge_issue (ACH-406) ---------------------------------------------------------------------------------

/** A stand-in core for merges: each request recorded, each answered by `answer`; `lost` drops a reply. */
async function mergeCore(answer: (path: string, body: Record<string, unknown>, n: number) => { status: number; json: unknown } | 'lost') {
  const seen: { path: string; body: Record<string, unknown> }[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      const body = JSON.parse(text || '{}');
      seen.push({ path: req.url ?? '', body });
      const out = answer(req.url ?? '', body, seen.length);
      if (out === 'lost') { res.socket?.destroy(); return; }
      res.writeHead(out.status, { 'content-type': 'application/json' }).end(JSON.stringify(out.json));
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

const RESULT = { mergeSha: 'd'.repeat(40), treeSha: 'e'.repeat(40), checks: [{ name: 'typecheck', exitCode: 0, log: '/tmp/a.log' }], logs: ['/tmp/a.log'] };
const OPTIONS = { repo: '/repo', branch: 'feat/ACH-406-x', sha: 'a'.repeat(40), issueKey: 'ACH-406' };
const FAST = { pollMs: 5, lostMs: 300 };

test('merges in the core: started once, then asked about until merged; never merged here', async () => {
  let asked = 0;
  const core = await mergeCore(path => path.endsWith('/start') ? { status: 200, json: { id: 'j1', state: 'running' } }
    : { status: 200, json: ++asked < 3 ? { id: 'j1', state: 'running' } : { id: 'j1', state: 'merged', result: RESULT } });
  handProcessToRust({ url: core.url, key: 'the-key' });
  try {
    assert.deepEqual(await mergeIssueInRust(OPTIONS, FAST), RESULT);
    assert.deepEqual(core.seen[0], { path: '/__core/process/merge/start', body: { repo: '/repo', sha: 'a'.repeat(40), issueKey: 'ACH-406', branch: 'feat/ACH-406-x' } });
    assert.deepEqual(core.seen.slice(1).map(s => s.path), Array(3).fill('/__core/process/merge/status'));
    assert.deepEqual(core.seen[1].body, { repo: '/repo', sha: 'a'.repeat(40), issueKey: 'ACH-406' });
  } finally {
    handProcessToRust(null);
    await core.close();
  }
});

test('an answer lost on the way is followed by a status query, never a second start; unknown there starts it again', async () => {
  const lost = await mergeCore((path, _body, n) => n === 1 ? 'lost' : path.endsWith('/status') ? { status: 200, json: { id: 'j1', state: 'merged', result: RESULT } } : assert.fail('no second start'));
  handProcessToRust({ url: lost.url, key: 'k' });
  try {
    assert.deepEqual(await mergeIssueInRust(OPTIONS, FAST), RESULT);
    assert.deepEqual(lost.seen.map(s => s.path), ['/__core/process/merge/start', '/__core/process/merge/status']);
  } finally {
    await lost.close();
  }
  // The core never heard of it (the start never arrived, or it started afresh): start again; it is idempotent there.
  let starts = 0;
  const unknown = await mergeCore(path => path.endsWith('/start') ? { status: 200, json: ++starts === 1 ? { state: 'unknown' } : { id: 'j2', state: 'merged', result: RESULT } } : assert.fail('asked again instead'));
  handProcessToRust({ url: unknown.url, key: 'k' });
  try {
    assert.deepEqual(await mergeIssueInRust(OPTIONS, FAST), RESULT);
    assert.equal(starts, 2);
  } finally {
    handProcessToRust(null);
    await unknown.close();
  }
});

test('a refusal comes back word for word; a core that stops answering leaves the outcome unknown, not "unchanged"', async () => {
  const refused = await mergeCore(() => ({ status: 200, json: { id: 'j', state: 'failed', error: 'The shared checkout must be clean.' } }));
  handProcessToRust({ url: refused.url, key: 'k' });
  try {
    await assert.rejects(mergeIssueInRust(OPTIONS, FAST), (e: unknown) => e instanceof Error && !(e instanceof MergeOutcomeUnknown) && e.message === 'The shared checkout must be clean.');
  } finally {
    await refused.close();
  }
  const keyless = await mergeCore(() => ({ status: 403, json: { error: 'This needs PodCode\'s user key.' } }));
  handProcessToRust({ url: keyless.url, key: 'wrong' });
  try {
    await assert.rejects(mergeIssueInRust(OPTIONS, FAST), /user key/);
  } finally {
    await keyless.close();
  }
  const gone = await mergeCore(() => ({ status: 200, json: { id: 'j', state: 'running' } }));
  handProcessToRust({ url: gone.url, key: 'k' });
  await gone.close();
  try {
    await assert.rejects(mergeIssueInRust(OPTIONS, FAST), (e: unknown) => e instanceof MergeOutcomeUnknown && /whether feat\/ACH-406-x merged is unknown/.test(e.message));
  } finally {
    handProcessToRust(null);
  }
});

// ACH-407: review_sandbox by the core: started under a run id made here, asked about by that id until done.
const SANDBOX = { sha: 'b'.repeat(40), base: 'main', baseSha: 'c'.repeat(40), merged: true, conflicts: [], tree: 'd'.repeat(40), checks: [], mutations: [], ok: true, logs: '/tmp/review-sandbox-x/logs' };

test('review sandboxes in the core: started once under a run id, asked about by it until done; only the defaults are sent', async () => {
  let asked = 0;
  const core = await mergeCore(path => path.endsWith('/start') ? { status: 200, json: { id: 'j1', state: 'running' } }
    : { status: 200, json: ++asked < 2 ? { id: 'j1', state: 'running' } : { id: 'j1', state: 'done', result: SANDBOX } });
  handProcessToRust({ url: core.url, key: 'the-key' });
  try {
    assert.deepEqual(await reviewSandboxInRust({ repo: '/repo', sha: 'b'.repeat(40) }, FAST), SANDBOX);
    const runId = core.seen[0].body.runId;
    assert.match(String(runId), /^[0-9a-f-]{36}$/);
    assert.deepEqual(core.seen.map(s => [s.path, s.body]), [
      ['/__core/process/sandbox/start', { runId, repo: '/repo', sha: 'b'.repeat(40) }],
      ['/__core/process/sandbox/status', { runId }],
      ['/__core/process/sandbox/status', { runId }],
    ]);
    // Anything but the defaults is not the core's to run.
    for (const extra of [{ base: 'dev' }, { checks: [] }, { mutations: [] }, { nodeModules: null }, { tmpRoot: '/t' }, { env: {} }]) {
      await assert.rejects(reviewSandboxInRust({ repo: '/repo', sha: 'b'.repeat(40), ...extra }, FAST), /default checks onto main only/);
    }
    assert.equal(core.seen.length, 3, 'nothing sent for them');
  } finally {
    handProcessToRust(null);
    await core.close();
  }
});

test('a review sandbox whose answer was lost is asked about, a refusal comes back word for word, and a silent core is an error', async () => {
  const lost = await mergeCore((path, _body, n) => n === 1 ? 'lost' : path.endsWith('/status') ? { status: 200, json: { id: 'j1', state: 'done', result: SANDBOX } } : assert.fail('no second start'));
  handProcessToRust({ url: lost.url, key: 'k' });
  try {
    assert.deepEqual(await reviewSandboxInRust({ repo: '/repo', sha: 'b'.repeat(40) }, FAST), SANDBOX);
    assert.deepEqual(lost.seen.map(s => s.path), ['/__core/process/sandbox/start', '/__core/process/sandbox/status']);
  } finally {
    await lost.close();
  }
  let starts = 0;
  const unknown = await mergeCore((path, body) => path.endsWith('/start') ? { status: 200, json: ++starts === 1 ? { state: 'unknown' } : { id: String(body.runId), state: 'done', result: SANDBOX } } : assert.fail('asked again instead'));
  handProcessToRust({ url: unknown.url, key: 'k' });
  try {
    assert.deepEqual(await reviewSandboxInRust({ repo: '/repo', sha: 'b'.repeat(40) }, FAST), SANDBOX);
    assert.equal(starts, 2);
    assert.equal(unknown.seen[0].body.runId, unknown.seen[1].body.runId, 'started again under the same id');
  } finally {
    await unknown.close();
  }
  const refused = await mergeCore(() => ({ status: 200, json: { id: 'j', state: 'failed', error: 'The submitted SHA must be 7 to 40 hex characters.' } }));
  handProcessToRust({ url: refused.url, key: 'k' });
  try {
    await assert.rejects(reviewSandboxInRust({ repo: '/repo', sha: 'zz' }, FAST), (e: unknown) => (e as Error).message === 'The submitted SHA must be 7 to 40 hex characters.');
  } finally {
    await refused.close();
  }
  const gone = await mergeCore(() => ({ status: 200, json: { id: 'j', state: 'running' } }));
  handProcessToRust({ url: gone.url, key: 'k' });
  await gone.close();
  try {
    await assert.rejects(reviewSandboxInRust({ repo: '/repo', sha: 'b'.repeat(40) }, FAST), /result is unknown\. Run review_sandbox again\./);
  } finally {
    handProcessToRust(null);
  }
});
