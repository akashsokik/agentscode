// ACH-518: an actual copied source tree without server/, not a grep-only boundary check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureRustTestBinaries } from '../../tests/rustTestBinaries.ts';

await ensureRustTestBinaries();

const ROOT = path.resolve(import.meta.dirname, '../..');
test('capture, soak template and fixture evaluator run without server/', { timeout: 120_000 }, () => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'ach518-no-server-'));
  const bin = process.env.PODCODE_RUST_BIN || path.join(ROOT, 'rust/target/release/podcode-core');
  try {
    for (const name of ['package.json', 'shared', 'tests/contract', 'scripts/capture-kit', 'scripts/rust-soak', 'scripts/dream-eval', 'scripts/entries-bench.mjs']) {
      fs.mkdirSync(path.dirname(path.join(copy, name)), { recursive: true });
      fs.cpSync(path.join(ROOT, name), path.join(copy, name), { recursive: true });
    }
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'), 'dir');
    assert.equal(fs.existsSync(path.join(copy, 'server')), false);
    const child = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startInstance } from './scripts/capture-kit/instance.ts';
import { buildTemplate, seedSoakHome } from './scripts/rust-soak/home.ts';
import { startRustTooling } from './scripts/capture-kit/rust.ts';
const instance = await startInstance({ agents: [{name:'Capture', engine:'codex', state:'working'}], usage:{codex:[{minutes:300,usedPercent:23}],claude:[{minutes:300,usedPercent:42}]} });
try {
  assert.match(fs.readFileSync(path.join(instance.dir,'server.log'),'utf8'), /typescript.?none|no TypeScript|core.?rust/i);
  const login = await fetch(instance.loginUrl(), {redirect:'manual'});
  assert.equal(login.status,200);
  const session = /token: '([a-f0-9]{64})'/.exec(await login.text())[1];
  for (const [engine, used] of [['codex',23],['claude',42]]) {
    const usage = await (await fetch(instance.origin+'/api/usage/'+engine, {headers:{'x-podcode-user':session}})).json();
    assert.equal(usage.windows[0].usedPercent,used);
  }
  const hooks = instance.hooks('Capture');
  hooks.entry({id:'test',kind:'agent',text:'Rust capture event'});
  hooks.turnEnd({ok:true,summary:'Finished fixture'});
  await instance.flush();
  const agent = instance.manager.snapshot().agents.find(a=>a.name==='Capture');
  let entries = [];
  for (let attempt=0;attempt<200;attempt++) {
    entries = await (await fetch(instance.origin+'/api/agents/'+agent.id+'/entries', {headers:{'x-podcode-user':session}})).json();
    if (entries.some(e=>e.kind==='done')) break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.ok(entries.some(e=>e.text==='Rust capture event'));
  assert.ok(entries.some(e=>e.kind==='done'));
  assert.notEqual(new URL(instance.loginUrl()).searchParams.get('code'), new URL(login.url).searchParams.get('code'));
  const log = path.join(instance.dir,'typescript-needed.jsonl');
  assert.ok(!fs.existsSync(log) || !fs.readFileSync(log,'utf8').trim());
} finally { await instance.close(); }
assert.equal(fs.existsSync(instance.dir),false);
const template = path.resolve('template');
const {manifest} = await buildTemplate({scale:0.001,seed:518},template);
assert.equal(manifest.generator,'rust-v1');
const target = await startRustTooling({seed:seedSoakHome(template)});
try {
  const state = await target.api.state();
  assert.equal(state.agents.length,manifest.agents);
  assert.equal(state.messages.length,manifest.messages);
  const log = path.join(target.run,'typescript-needed.jsonl');
  assert.ok(!fs.existsSync(log) || !fs.readFileSync(log,'utf8').trim());
} finally { await target.stop(); }
console.log('Rust capture and soak without server: passed');
`;
    fs.writeFileSync(path.join(copy, 'check.mjs'), child);
    const env = { ...process.env, PODCODE_RUST_BIN: bin, PODCODE_CONTRACT_TARGET: 'ts', PODCODE_CONTRACT_CORE: 'ts', PODCODE_CONTRACT_TS_SERVER: 'behind' };
    const out = execFileSync(process.execPath, ['check.mjs'], { cwd: copy, env, encoding: 'utf8', timeout: 90_000 });
    assert.match(out, /without server: passed/);
    const replay = execFileSync(process.execPath, ['scripts/dream-eval/run.ts', '--dry', '--seed', '518'], { cwd: copy, env, encoding: 'utf8', timeout: 15_000 });
    assert.match(replay, /Fixture scoring check: OK/);
    assert.match(replay, /neutral-fixture replay/);
    assert.throws(() => execFileSync(process.execPath, ['scripts/dream-eval/run.ts'], { cwd: copy, env, stdio: 'pipe' }), /live TS experiment is archival/);
    assert.throws(() => execFileSync(process.execPath, ['scripts/entries-bench.mjs'], { cwd: copy, env, stdio: 'pipe' }), /Archival TS-only tool/);
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }
});
