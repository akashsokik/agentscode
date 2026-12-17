import { nativeCases } from './fixtures/r14-reference/native560.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_SWITCHES, readRustSwitches, RUST_SWITCHES_FILE } from '../electron/coreSettings.ts';
import { tempDir } from './helpers.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('rust.json: missing means everything on TypeScript; the plan\'s example parses; a bad file warns and falls back', () => {
  const dir = tempDir('switches');
  assert.deepEqual(readRustSwitches(dir), DEFAULT_SWITCHES);
  assert.equal(DEFAULT_SWITCHES.front, 'ts', 'the front door ships off');
  fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), JSON.stringify({ front: 'rust', families: { files: 'rust', refs: 'ts' }, engines: { claude: 'node-worker' }, core: 'ts', later: 1 }));
  const s = readRustSwitches(dir);
  assert.equal(s.front, 'rust');
  assert.equal((s.families.files ?? 'ts'), 'rust');
  assert.equal((s.families.refs ?? 'ts'), 'ts');
  assert.equal((s.families.transcripts ?? 'ts'), 'ts', 'not listed: TypeScript');
  assert.equal(s.engines.claude, 'node-worker');
  assert.equal(s.warning, undefined);
  fs.writeFileSync(path.join(dir, RUST_SWITCHES_FILE), '{ front: rust');
  const bad = readRustSwitches(dir);
  assert.equal(bad.front, 'ts');
  assert.match(bad.warning ?? '', /is not valid/);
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

nativeCases('frontDoor');
