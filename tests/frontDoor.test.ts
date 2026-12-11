import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { DEFAULT_SWITCHES, readRustSwitches, RUST_SWITCHES_FILE } from '../electron/coreSettings.ts';
// Legacy bridge ownership checks remain until R14-J removes the TS rollback path.
import { familyInRust, familyOwner } from '../server/rustSwitches.ts';
import { CORE_BINARY, freePort, startFrontDoor, type CoreSidecar } from '../electron/coreSidecar.ts';
import { tempDir } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-258 (R1 of the Rust plan, docs/rust-migration/PLAN.md sections 4.1, 4.5, 4.6): podcode-core as
// the front door on the public port, the TypeScript server behind it on its own, and every URL a
// client is handed built from PODCODE_PUBLIC_PORT. The proxy's own behaviour is tested in Rust
// (rust/podcode-core/src/proxy_tests.rs); here it runs in front of the real TypeScript server.

const ROOT = path.resolve(import.meta.dirname, '..');
const BINARY = path.join(ROOT, 'rust', 'target', 'release', CORE_BINARY);
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('rust.json: missing means everything on TypeScript; the plan\'s example parses; a bad file warns and falls back', () => {
  const dir = tempDir('switches');
  assert.deepEqual(readRustSwitches(dir), DEFAULT_SWITCHES);
  assert.equal(DEFAULT_SWITCHES.front, 'ts', 'the front door ships off');
  fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), JSON.stringify({ front: 'rust', families: { files: 'rust', refs: 'ts' }, engines: { claude: 'node-worker' }, core: 'ts', later: 1 }));
  const s = readRustSwitches(dir);
  assert.equal(s.front, 'rust');
  assert.equal(familyOwner(s, 'files'), 'rust');
  assert.equal(familyOwner(s, 'refs'), 'ts');
  assert.equal(familyOwner(s, 'transcripts'), 'ts', 'not listed: TypeScript');
  assert.equal(s.engines.claude, 'node-worker');
  assert.equal(s.warning, undefined);
  fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), '{ front: rust');
  const bad = readRustSwitches(dir);
  assert.equal(bad.front, 'ts');
  assert.match(bad.warning ?? '', /is not valid/);
});

test('a family is podcode-core\'s as family.rs enabled() says: its front door, and core=rust or the family switched on (ACH-381)', () => {
  const switches = (front: 'ts' | 'rust', core: 'ts' | 'rust', families: Record<string, 'ts' | 'rust'> = {}) => ({ front, core, families, engines: {} });
  assert.equal(familyInRust(switches('rust', 'ts', { process: 'rust' }), 'process', true), true);
  assert.equal(familyInRust(switches('rust', 'rust'), 'process', true), true, 'core=rust: every family is the core\'s, listed or not');
  assert.equal(familyInRust(switches('rust', 'rust', { process: 'ts' }), 'process', true), true, 'even one listed as TypeScript\'s');
  assert.equal(familyInRust(switches('rust', 'ts'), 'process', true), false, 'off by default');
  assert.equal(familyInRust(switches('rust', 'ts', { process: 'ts' }), 'process', true), false);
  assert.equal(familyInRust(switches('ts', 'rust'), 'process', true), true, 'core=rust: the core is the front door whatever "front" says, as switches.rs never reads it (ACH-350)');
  assert.equal(familyInRust(switches('ts', 'ts', { process: 'rust' }), 'process', true), false, 'core=ts: a family needs the front door on Rust');
  assert.equal(familyInRust(switches('rust', 'rust', { process: 'rust' }), 'process', false), false, 'not behind it: nothing in Rust serves it');
});

test('the usage reads are Rust\'s by familyInRust: core=rust with the usage switch off counts (ACH-387)', () => {
  const switches = (core: 'ts' | 'rust', families: Record<string, 'ts' | 'rust'> = {}) => ({ front: 'rust' as const, core, families, engines: {} });
  assert.equal(familyInRust(switches('rust'), 'usage', true), true, 'core=rust, usage not listed');
  assert.equal(familyInRust(switches('rust', { usage: 'ts' }), 'usage', true), true, 'core=rust, usage switched off');
  assert.equal(familyInRust(switches('ts', { usage: 'rust' }), 'usage', true), true, 'core=ts: the switch decides, as before');
  assert.equal(familyInRust(switches('ts'), 'usage', true), false, 'core=ts, usage not switched');
  assert.match(read('server/index.ts'), /const behindFrontDoor = PUBLIC_PORT !== PORT;/);
  assert.match(read('server/index.ts'), /const rustReads = familyInRust\(switches, 'usage', behindFrontDoor\) \?/);
  // Every TypeScript read of a family switch goes through familyInRust; podcode-mcp's own switch
  // (comms/tools.ts rustMcpEnabled) picks an agent's tool binary, not a family behind the front door.
  for (const file of ['server/index.ts', 'server/app.ts', 'server/manager.ts', 'server/usage.ts']) assert.doesNotMatch(read(file), /switches\.families\b|familyOwner\(/, file);
});

test('every URL a client is handed uses PUBLIC_PORT, and the allowed origins include it', () => {
  assert.match(read('server/config.ts'), /export const PUBLIC_PORT = Number\(frontDoorPort \|\| PORT\);/);
  assert.match(read('server/comms/tools.ts'), /PODCODE_TOOLS_URL: `http:\/\/127\.0\.0\.1:\$\{PUBLIC_PORT\}\/api\/comms`/);
  const manager = read('server/manager.ts');
  assert.match(manager, /installPushGuard\(path\.join\(store\.dataDir, 'git-hooks'\), \{ url: `http:\/\/127\.0\.0\.1:\$\{PUBLIC_PORT\}` \}\)/);
  assert.match(manager, /origin: `http:\/\/127\.0\.0\.1:\$\{PUBLIC_PORT\}` \};/, 'the restart slot');
  assert.match(read('server/index.ts'), /\? PUBLIC_PORT : DEV_WEB_PORT;/, 'the printed login link');
  assert.match(read('server/app.ts'), /const APP_PORTS: readonly number\[\] = \[\.\.\.new Set\(\[PUBLIC_PORT, PORT,/);
  // Nothing else builds a client URL from the listen port.
  for (const file of ['server/manager.ts', 'server/comms/tools.ts', 'server/restartSlot.ts']) assert.doesNotMatch(read(file), /127\.0\.0\.1:\$\{PORT\}/, file);
});

test('behind the front door, PORT and PODCODE_PUBLIC_PORT leave the server\'s environment, so agents never inherit them', () => {
  const probe = (env: Record<string, string>) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { PORT, PUBLIC_PORT } = await import(${JSON.stringify(path.join(ROOT, 'server', 'config.ts'))});
    console.log(JSON.stringify({ PORT, PUBLIC_PORT, env: { PORT: process.env.PORT ?? null, PUBLIC: process.env.PODCODE_PUBLIC_PORT ?? null } }));
  `], { env: { ...process.env, PODCODE_PUBLIC_PORT: '', PORT: '', ...env }, encoding: 'utf8' }).trim().split('\n').at(-1)!);
  assert.deepEqual(probe({ PORT: '5555', PODCODE_PUBLIC_PORT: '4321' }), { PORT: 5555, PUBLIC_PORT: 4321, env: { PORT: null, PUBLIC: null } });
  // Not behind the front door: a PORT the user set stays, as before.
  assert.deepEqual(probe({ PORT: '5556' }), { PORT: 5556, PUBLIC_PORT: 5556, env: { PORT: '5556', PUBLIC: '' } });
});

test('Electron: the front door always, over the desktop channel, before the server; without it the app does not start (ACH-397)', () => {
  const main = read('electron/main.ts');
  assert.doesNotMatch(main, /switches\.front !== 'rust'/, 'not only when rust.json says so');
  assert.match(main, /if \(!binary\) throw new Error\('podcode-core is not built here/);
  assert.match(main, /binary, publicPort: PORT, upstreamPort: upstream, dataDir, coreOnly, desktopRuntime: process\.execPath,/);
  assert.match(main, /channel: \(from, to\) => attachChannel\(new CoreChannel\(from, to, coreHandlers\)\)/);
  // Its own executable, as the server's PODCODE_NODE: the core's storage cleanup protects the running app from it (ACH-385).
  assert.match(main, /PODCODE_NODE: process\.execPath,/);
  assert.match(main, /\.\.\.\(upstreamPort \? \{ PORT: String\(upstreamPort\), PODCODE_PUBLIC_PORT: String\(PORT\) \} : \{\}\),/);
  assert.match(main, /await startCore\(\);/);
  assert.match(main, /fatal\('PodCode could not start', `podcode-core, the front door, did not start/);
  // The core makes the key and publishes it over the channel; main installs it, and gives it to the server over its stdin, again after a restart.
  // Its acknowledgement carries the browser bridge token (ACH-476, tests/coreOnly.test.ts).
  assert.match(main, /relayKey = payload\.relayKey;\n      useUserKey\(payload\.token\);\n(?:      \/\/ [^\n]*\n)*      reply\(\{ type: USER_TOKEN_MESSAGE, ok: true, bridgeToken \}\);/);
  assert.match(main, /function useUserKey\(token: string\): void \{\n  userKey = token;\n  \/\/ [^\n]*\n  tellServer\(\);/);
  assert.match(main, /server\.stdin\?\.write\(`\$\{JSON\.stringify\(\{ userKey, bridgeToken, relayKey \}\)\}\\n`\)/);
  // The relay key (ACH-421) goes to the server alone: never into a window's request headers.
  assert.doesNotMatch(main.slice(main.indexOf('function useUserKey')), /relayKey\]|\[RELAY|x-podcode-relay/);
  assert.match(main, /watchFrontDoor\(core, \{\n    start, publicPort: PORT, upstreamPort: upstream,/);
  assert.doesNotMatch(main, /utilityProcess|\.postMessage\(|process\.parentPort/, 'no parentPort left');
  assert.doesNotMatch(read('electron/coreSidecar.ts'), /userKey.*args|PODCODE_USER_KEY/, 'never argv or env');
});

/** The TypeScript server in a child process, on `upstream`, told its public port is `publicPort`. */
async function typescriptServer(upstream: number, publicPort: number, home: string) {
  const script = `
    const { harness } = await import(${JSON.stringify(path.join(ROOT, 'tests', 'helpers.ts'))});
    const { createServer } = await import(${JSON.stringify(path.join(ROOT, 'server', 'app.ts'))});
    const { Hub } = await import(${JSON.stringify(path.join(ROOT, 'server', 'hub.ts'))});
    const { UserKey } = await import(${JSON.stringify(path.join(ROOT, 'server', 'userAuth.ts'))});
    const { commsMcpConfig } = await import(${JSON.stringify(path.join(ROOT, 'server', 'comms', 'tools.ts'))});
    const { PORT, PUBLIC_PORT } = await import(${JSON.stringify(path.join(ROOT, 'server', 'config.ts'))});
    const fs = await import('node:fs'); const path = await import('node:path');
    const h = harness();
    const key = new UserKey();
    const server = createServer(h.manager, new Hub(), { auth: key });
    server.listen(PORT, '127.0.0.1', () => {
      const hooks = path.join(h.store.dataDir, 'git-hooks');
      const guardUrls = fs.existsSync(hooks) ? [...new Set(fs.readdirSync(hooks).flatMap(f => { try { return fs.readFileSync(path.join(hooks, f), 'utf8').match(/http:\\/\\/127\\.0\\.0\\.1:\\d+/g) ?? []; } catch { return []; } }))] : [];
      console.log(JSON.stringify({ token: key.token, port: PORT, publicPort: PUBLIC_PORT, toolsUrl: commsMcpConfig('t').env.PODCODE_TOOLS_URL, guardUrls }));
    });
    process.stdin.on('end', () => process.exit(0)); process.stdin.resume();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, PORT: String(upstream), PODCODE_PUBLIC_PORT: String(publicPort), PODCODE_HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
  const info = await new Promise<{ token: string; port: number; publicPort: number; toolsUrl: string; guardUrls: string[] }>((resolve, reject) => {
    let out = '';
    child.stdout.on('data', d => { out += String(d); const line = out.split('\n').find(l => l.startsWith('{"token"')); if (line) resolve(JSON.parse(line)); });
    child.once('exit', code => reject(new Error(`the server exited (${code})`)));
  });
  return { info, stop: () => new Promise<void>(resolve => { child.once('exit', () => resolve()); child.stdin.end(); }) };
}

test('the real TypeScript server behind podcode-core: guards, tickets, /ws and handed-out URLs all go by the public port', { skip: fs.existsSync(BINARY) ? false : `No Rust build at ${path.relative(ROOT, BINARY)} (npm run build:core).`, timeout: 60_000 }, async () => {
  const home = tempDir('front-home');
  fs.writeFileSync(path.join(home, RUST_SWITCHES_FILE), JSON.stringify({ server: 'behind' })); // ACH-506: this case tests the TS rollback.
  const [upstream, pub] = [await freePort(), await freePort()];
  const ts = await typescriptServer(upstream, pub, home);
  let front: CoreSidecar | null = null;
  try {
    assert.equal(ts.info.port, upstream);
    assert.equal(ts.info.publicPort, pub);
    assert.equal(ts.info.toolsUrl, `http://127.0.0.1:${pub}/api/comms`, 'agents\' MCP tool calls pass the front door');
    if (ts.info.guardUrls.length) assert.deepEqual(ts.info.guardUrls, [`http://127.0.0.1:${pub}`], 'push-guard hooks too');
    // As Electron starts it, naming its runtime (ACH-385): the real binary takes the argument.
    front = await startFrontDoor({ binary: BINARY, publicPort: pub, upstreamPort: upstream, dataDir: home, desktopRuntime: process.execPath });
    assert.ok(fs.existsSync(path.join(home, 'rust-core.lock')), 'it holds the data dir\'s lock');
    const base = `http://127.0.0.1:${pub}`;
    const health = await (await fetch(`${base}/api/health`)).json() as { ok: boolean };
    assert.equal(health.ok, true, 'the TypeScript server answers through it');
    const coreHealth = async () => await (await fetch(`${base}/__core/health`)).json() as { front: boolean; upstream: number; keyed: boolean };
    assert.equal((await coreHealth()).upstream, upstream);
    // The user key reaches it over stdin (ACH-N198); until then its families serve nothing.
    assert.equal((await coreHealth()).keyed, false);
    front.sendUserKey('not a key');
    front.sendUserKey(ts.info.token);
    for (let i = 0; i < 50 && !(await coreHealth()).keyed; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal((await coreHealth()).keyed, true, 'keyed once Electron sends the key');
    // The user-key guard works unchanged behind it.
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/api/state`, { headers: { 'x-podcode-user': ts.info.token } })).status, 200);
    // A socket ticket for the page's origin, the public port: accepted; another port's page: refused.
    const ticket = async (origin: string) => fetch(`${base}/api/auth/socket-ticket`, { method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-podcode-user': ts.info.token }, body: JSON.stringify({ path: '/ws' }) });
    assert.equal((await ticket(`http://127.0.0.1:${(await freePort())}`)).status, 403, 'a foreign page');
    const ok = await ticket(`http://127.0.0.1:${pub}`);
    assert.equal(ok.status, 200);
    const { ticket: token } = await ok.json() as { ticket: string };
    // The event socket through the front door, with that ticket: the snapshot arrives.
    // As the page opens it: its origin, and the ticket as the subprotocol.
    const ws = new WebSocket(`ws://127.0.0.1:${pub}/ws`, [`podcode-ticket.${token}`], { headers: { origin: `http://127.0.0.1:${pub}` } });
    const first = await new Promise<string>((resolve, reject) => {
      ws.once('message', data => resolve(String(data)));
      ws.once('error', reject);
      ws.once('unexpected-response', (_req, res) => reject(new Error(`refused: ${res.statusCode}`)));
    });
    ws.close();
    assert.equal((JSON.parse(first) as { type: string }).type, 'snapshot');
  } finally {
    await front?.stop();
    await ts.stop();
  }
  assert.ok(!fs.existsSync(path.join(home, 'rust-core.lock')), 'the lock goes with it');
});

// ACH-350 (R11-11): behind podcode-core the core is Rust's by default, as switches.rs reads rust.json
// (a missing file, or one without "core"); "core": "ts" rolls back. A server with no core in front
// keeps the TypeScript core: nothing else would own the core files.
test('behind the front door the core is Rust\'s by default; on its own, TypeScript\'s; "core": "ts" rolls back (ACH-350)', () => {
  const dir = tempDir('ach350-default');
  try {
    assert.equal(readRustSwitches(dir, { frontDoor: true }).core, 'rust', 'no rust.json, behind the core');
    assert.equal(readRustSwitches(dir).core, 'ts', 'no rust.json, on its own');
    fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), JSON.stringify({ families: { files: 'rust' } }));
    assert.equal(readRustSwitches(dir, { frontDoor: true }).core, 'rust', 'a rust.json without "core"');
    fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), '{ not json');
    assert.equal(readRustSwitches(dir, { frontDoor: true }).core, 'rust', 'an unreadable rust.json: the defaults, as switches.rs takes them');
    fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), JSON.stringify({ core: 'ts' }));
    assert.equal(readRustSwitches(dir, { frontDoor: true }).core, 'ts', 'the rollback');
    assert.equal(readRustSwitches(dir, { frontDoor: true }).server, 'ts');
    // The server decides with the front door it runs behind, and Electron main (which always starts the core) with it on.
    assert.match(read('server/index.ts'), /coreOwnership\(DATA_DIR, undefined, behindFrontDoor\)/);
    assert.match(read('server/index.ts'), /readRustSwitches\(DATA_DIR, \{ frontDoor: behindFrontDoor \}\)/);
    assert.match(read('electron/main.ts'), /readRustSwitches\(dataDir, \{ frontDoor: true \}\)/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ACH-350 (Rhea's note): the same table switches.rs's test reads. Behind the front door this server
// reads every rust.json as the core does, so a field of the wrong type never undoes a rollback in one
// of them only.
test('rust.json reads here as podcode-core reads it: the shared table (ACH-350)', () => {
  const table = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'testdata', 'switches', 'cases.json'), 'utf8')) as { cases: { text: string | null; want: Record<string, unknown> }[] };
  const dir = tempDir('ach350-table');
  for (const { text, want } of table.cases) {
    fs.rmSync(path.join(dir, RUST_SWITCHES_FILE), { force: true });
    if (text !== null) fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), text);
    const s = readRustSwitches(dir, { frontDoor: true });
    assert.deepEqual({ front: s.front, core: s.core, server: s.server, families: s.families, engines: s.engines }, want, `rust.json ${text}`);
  }
});
