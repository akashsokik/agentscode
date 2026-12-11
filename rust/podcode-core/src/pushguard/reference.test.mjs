import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
test('template check runs without server, detects drift, and never rewrites the reference', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pushguard-server-free-'));
  const templateDir = path.join(root, 'rust/podcode-core/src/pushguard');
  try {
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.cpSync(new URL('.', import.meta.url), templateDir, { recursive: true });
    const script = path.join(root, 'scripts/push-guard-templates.ts');
    fs.copyFileSync(path.join(ROOT, 'scripts/push-guard-templates.ts'), script);
    assert.equal(fs.existsSync(path.join(root, 'server')), false);
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    assert.match(execFileSync(process.execPath, [script], { cwd: root, encoding: 'utf8' }), /Up to date/);
    const reference = fs.readFileSync(path.join(templateDir, 'reference.json'));
    fs.appendFileSync(path.join(templateDir, 'pre-push.sh'), '# changed\n');
    let result = run();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /pre-push.sh/);
    fs.unlinkSync(path.join(templateDir, 'env.sh'));
    result = run();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /env.sh/);
    assert.equal(run('--write').status, 1, 'a check cannot silently bless changed security templates');
    assert.deepEqual(fs.readFileSync(path.join(templateDir, 'reference.json')), reference);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
