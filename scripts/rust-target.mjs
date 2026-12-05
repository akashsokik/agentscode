#!/usr/bin/env node
// The Rust target for the contract tests (tests/contract/README.md, target=rust; ACH-266): what
// PODCODE_RUST_BIN names until podcode-core runs everything itself. It stands where `node
// server/index.ts` would, with the same settings (PORT, HOME, PODCODE_HOME, PATH and the contract
// gate), and starts the pair Electron starts with rust.json's front door on (electron/main.ts, R1):
// - the TypeScript server on an internal port, told its public port (PODCODE_PUBLIC_PORT);
// - podcode-core on PORT in front of it, with no contract settings in its environment.
// rust.json: every route family this core has, on Rust, unless the run seeded its own.
// It ends with either child, and ends both on TERM.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CORE = process.env.PODCODE_CORE_BIN_FOR_TARGET || path.join(ROOT, 'rust', 'target', 'release', process.platform === 'win32' ? 'podcode-core.exe' : 'podcode-core');
const publicPort = Number(process.env.PORT);
const data = process.env.PODCODE_HOME;
if (!publicPort || !data) {
  console.error('rust-target: PORT and PODCODE_HOME are needed, as tests/contract/target.ts gives them.');
  process.exit(2);
}

const switches = path.join(data, 'rust.json');
if (!fs.existsSync(switches)) {
  const families = execFileSync(CORE, ['--families'], { encoding: 'utf8' }).trim().split(',').filter(Boolean);
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(switches, `${JSON.stringify({ front: 'rust', families: Object.fromEntries(families.map(name => [name, 'rust'])) })}\n`);
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

const internal = await freePort();
const children = [];
const stop = code => {
  for (const child of children) { try { child.kill('SIGTERM'); } catch { /* gone */ } }
  process.exit(code);
};
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));

const ts = spawn(process.execPath, [path.join(ROOT, 'server', 'index.ts')], {
  cwd: ROOT, stdio: 'inherit',
  env: { ...process.env, PORT: String(internal), PODCODE_PUBLIC_PORT: String(publicPort) },
});
children.push(ts);
ts.once('exit', code => stop(code ?? 1));

const coreEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('PODCODE_CONTRACT')));
let said = '';
const core = spawn(CORE, ['--port', String(publicPort), '--upstream', String(internal), '--data-dir', data], { cwd: ROOT, env: coreEnv, stdio: ['pipe', 'inherit', 'pipe'] });
children.push(core);
core.stderr.on('data', chunk => { said += chunk; process.stderr.write(chunk); });
core.once('exit', code => {
  // The harness retries on another port when it reads this.
  if (/Address already in use|os error 48|os error 98/.test(said)) console.log(`rust-target: port ${publicPort} is busy`);
  stop(code ?? 1);
});
