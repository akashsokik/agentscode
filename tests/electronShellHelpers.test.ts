import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveDataDir } from '../electron/dataDir.ts';
import { readRustSwitches, typescriptServer } from '../electron/coreSettings.ts';
import { RotatingFile } from '../electron/rotatingFile.ts';
import { updaterLog } from '../electron/updaterLog.ts';
import { DESKTOP_STDIN_ENV, LAN_MESSAGE, SECRET_MESSAGE, USER_HEADER, USER_TOKEN_MESSAGE, type LanRequest, type SecretRequest } from '../shared/desktopMessages.ts';

function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-shell-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('desktop wire names and payloads stay compatible with the Rust channel (ACH-511)', () => {
  assert.deepEqual([USER_HEADER, USER_TOKEN_MESSAGE, DESKTOP_STDIN_ENV, SECRET_MESSAGE, LAN_MESSAGE],
    ['x-podcode-user', 'podcode:user-token', 'PODCODE_DESKTOP_STDIN', 'podcode:secret', 'podcode:lan']);
  const secret: SecretRequest = { type: SECRET_MESSAGE, id: 'seal-1', op: 'seal', data: 'token' };
  const lan: LanRequest = { type: LAN_MESSAGE, op: 'relay', id: 'relay-1', machineId: null, host: '192.168.1.2', port: 4330 };
  assert.equal(JSON.stringify(secret), '{"type":"podcode:secret","id":"seal-1","op":"seal","data":"token"}');
  assert.equal(JSON.stringify(lan), '{"type":"podcode:lan","op":"relay","id":"relay-1","machineId":null,"host":"192.168.1.2","port":4330}');
});

test('desktop data resolution: PODCODE_HOME, else ~/.podcode; nothing created, the old AgentsCode names ignored (ACH-511, ACH-579)', t => {
  const home = scratch(t);
  const fresh = path.join(home, '.podcode');
  assert.equal(resolveDataDir(home, {}), fresh);
  assert.deepEqual(fs.readdirSync(home), [], 'resolution creates nothing');
  // The ~/.agentscode migration retired with the TypeScript server (R14): a folder or setting of the
  // old name is no longer read.
  fs.mkdirSync(path.join(home, '.agentscode'));
  assert.equal(resolveDataDir(home, {}), fresh);
  assert.equal(resolveDataDir(home, { AGENTSCODE_HOME: '/legacy-override' }), fresh);
  assert.equal(resolveDataDir(home, { PODCODE_HOME: '/override', AGENTSCODE_HOME: '/legacy-override' }), '/override');
  assert.equal(resolveDataDir(home, { PODCODE_HOME: '' }), fresh, 'an empty setting is unset');
  // A link at ~/.podcode is used as it is, even dangling, and left alone.
  fs.symlinkSync(path.join(home, 'missing-new'), fresh, 'dir');
  assert.equal(resolveDataDir(home, {}), fresh);
  assert.equal(fs.readlinkSync(fresh), path.join(home, 'missing-new'));
});

test('desktop settings keep Rust-only defaults and explicit source checkout rollback (ACH-511)', t => {
  const dir = scratch(t);
  const read = () => readRustSwitches(dir, { frontDoor: true });
  assert.equal(read().core, 'rust');
  assert.equal(typescriptServer(read()), false);
  const cases: [unknown, string, boolean][] = [
    [{}, 'rust', false],
    [{ core: 'rust' }, 'rust', false],
    [{ core: 'rust', server: 'none' }, 'rust', false],
    [{ core: 'rust', server: 'behind' }, 'rust', true],
    [{ core: 'rust', server: 'ts' }, 'rust', true],
    [{ core: 'ts' }, 'ts', true],
    [{ core: 'ts', server: 'none' }, 'ts', true],
    [{ core: 'invalid' }, 'ts', true],
  ];
  for (const [settings, core, withServer] of cases) {
    fs.writeFileSync(path.join(dir, 'rust.json'), JSON.stringify(settings));
    assert.equal(read().core, core);
    assert.equal(typescriptServer(read()), withServer, JSON.stringify(settings));
  }
  fs.writeFileSync(path.join(dir, 'rust.json'), '{"core":"ts","server":"none"}');
  assert.match(read().warning!, /counts only with "core": "rust"/);
  for (const text of ['{broken', '[]', 'null']) {
    fs.writeFileSync(path.join(dir, 'rust.json'), text);
    assert.equal(read().core, 'rust');
    assert.equal(typescriptServer(read()), false);
    assert.match(read().warning!, /using the defaults/);
  }
});

test('desktop rotating logs count UTF-8 bytes, retain the previous file and resume its size (ACH-511)', t => {
  const dir = scratch(t);
  const file = path.join(dir, 'logs', 'updater.log');
  new RotatingFile(file, 8).append('éé');
  const next = new RotatingFile(file, 8);
  next.append('éé');
  assert.equal(fs.readFileSync(file, 'utf8'), 'éééé');
  next.append('x');
  assert.equal(fs.readFileSync(path.join(dir, 'logs', 'updater.1.log'), 'utf8'), 'éééé');
  assert.equal(fs.readFileSync(file, 'utf8'), 'x');
});

test('desktop updater logging normalizes lines, rotates at 512 KiB and cannot stop an update (ACH-511)', t => {
  const dir = scratch(t);
  const write = updaterLog(dir);
  write('warn', ' first\n second\tthird ');
  const file = path.join(dir, 'logs', 'updater.log');
  assert.match(fs.readFileSync(file, 'utf8'), /^\d{4}-\d\d-\d\dT[^\n]+Z warn: first second third\n$/);
  write('info', 'x'.repeat(512 * 1024));
  assert.match(fs.readFileSync(path.join(dir, 'logs', 'updater.1.log'), 'utf8'), /warn: first second third\n$/);
  const blocked = path.join(dir, 'not-a-directory');
  fs.writeFileSync(blocked, 'file');
  assert.doesNotThrow(() => updaterLog(blocked)('error', 'cannot write this'));
});
