import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tempDir } from './helpers.ts';
// @ts-expect-error: release script has no TypeScript declarations
import { smoke } from '../scripts/release/smoke.mjs';

test('release smoke needs only the packaged core, checks its marker and web app, and stops it (ACH-449)', { skip: process.platform === 'win32' }, async () => {
  const release = tempDir('core-only-smoke');
  const resources = path.join(release, 'linux-unpacked/resources');
  fs.mkdirSync(path.join(resources, 'app'), { recursive: true });
  const binary = path.join(resources, 'podcode-core');
  const script = `#!${process.execPath}
const http = require('node:http');
const fs = require('node:fs');
const port = process.argv[process.argv.indexOf('--port') + 1];
const home = process.argv[process.argv.indexOf('--data-dir') + 1];
if (process.env.HOME !== home || process.env.PODCODE_HOME !== home) process.exit(5);
console.log('stub-core-pid=' + process.pid);
const s = http.createServer((req,res) => {
  res.setHeader('x-podcode-core', 'rust');
  res.end(req.url === '/__core/health' ? '{"upstream":0}' : req.url === '/' ? '<html>app</html>' : '{"ok":true}');
}).listen(port, '127.0.0.1');
process.on('SIGTERM', () => s.close(() => process.exit(0)));
`;
  fs.writeFileSync(binary, script, { mode: 0o755 });
  const result = await smoke(release, 'linux', 30000);
  assert.equal(result.ok, true, JSON.stringify(result));
  const pid = Number(result.output.find((s: string) => s.includes('stub-core-pid='))?.split('stub-core-pid=')[1]);
  assert.ok(pid > 0);
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
  fs.writeFileSync(binary, script.replace("res.setHeader('x-podcode-core', 'rust');", ""), { mode: 0o755 });
  assert.equal((await smoke(release, 'linux', 1000)).ok, false, 'a TS response must not pass');
  fs.writeFileSync(binary, script.replace("'<html>app</html>'", "'missing web app'"), { mode: 0o755 });
  assert.equal((await smoke(release, 'linux', 30000)).ok, false, 'health alone does not prove the web app shipped');
  fs.unlinkSync(binary);
  const missing = await smoke(release, 'linux', 30000);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /ENOENT/);
});
