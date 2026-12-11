// ACH-448: scripts/release/verify-package.mjs on fake packages. Every bundled binary must be there
// and built for the platform and arch being released; a missing or wrong-arch one fails the check.
// Signatures (codesign, Authenticode) are the CI runners' and are not checked on these fake trees.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
// @ts-expect-error: a plain .mjs script with no type declarations
import { binaryArches, bundledBinaries, findApp, requiredFiles, verify } from '../scripts/release/verify-package.mjs';

type Platform = 'darwin' | 'win32' | 'linux';
type Arch = 'arm64' | 'x64';

/** The first bytes of a binary of each kind, enough for binaryArches. */
function header(platform: Platform, arch: Arch): Buffer {
  if (platform === 'darwin') {
    const b = Buffer.alloc(32);
    b.writeUInt32LE(0xfeedfacf, 0);
    b.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
    return b;
  }
  if (platform === 'win32') {
    const b = Buffer.alloc(0x100);
    b.write('MZ', 0, 'latin1');
    b.writeUInt32LE(0x80, 0x3c);
    b.writeUInt32LE(0x00004550, 0x80);
    b.writeUInt16LE(arch === 'arm64' ? 0xaa64 : 0x8664, 0x84);
    return b;
  }
  const b = Buffer.alloc(64);
  b.writeUInt32BE(0x7f454c46, 0);
  b.writeUInt16LE(arch === 'arm64' ? 0xb7 : 0x3e, 0x12);
  return b;
}

/** A release/ folder holding one unpacked app as electron-builder lays it out, complete. */
function fakeRelease(platform: Platform, arch: Arch): string {
  const release = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-verify-'));
  const root = platform === 'darwin' ? path.join(release, `mac-${arch}`, 'PodCode.app') : path.join(release, platform === 'win32' ? 'win-unpacked' : 'linux-unpacked');
  const resources = platform === 'darwin' ? path.join(root, 'Contents', 'Resources') : path.join(root, 'resources');
  fs.mkdirSync(path.join(resources, 'app'), { recursive: true });
  const app = { root, resources };
  const put = (file: string, body: Buffer | string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };
  for (const [, file] of requiredFiles(app, platform, arch) as [string, string][]) put(file, '{}');
  for (const [, file] of bundledBinaries(app, platform, arch) as [string, string, boolean][]) put(file, header(platform, arch));
  return release;
}

const cases: [Platform, Arch][] = [['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64'], ['linux', 'x64']];

test('binaryArches reads Mach-O, universal Mach-O, PE and ELF headers', () => {
  assert.deepEqual(binaryArches(header('darwin', 'arm64')), { format: 'mach-o', arches: ['arm64'] });
  assert.deepEqual(binaryArches(header('win32', 'x64')), { format: 'pe', arches: ['x64'] });
  assert.deepEqual(binaryArches(header('linux', 'arm64')), { format: 'elf', arches: ['arm64'] });
  const fat = Buffer.alloc(48);
  fat.writeUInt32BE(0xcafebabe, 0);
  fat.writeUInt32BE(2, 4);
  fat.writeUInt32BE(0x01000007, 8);
  fat.writeUInt32BE(0x0100000c, 28);
  assert.deepEqual(binaryArches(fat), { format: 'mach-o universal', arches: ['x64', 'arm64'] });
  assert.equal(binaryArches(Buffer.from('#!/bin/sh\necho hi\n')), null);
});

for (const [platform, arch] of cases) {
  test(`${platform}-${arch}: a complete package passes; a missing or wrong-arch binary fails`, () => {
    const release = fakeRelease(platform, arch);
    try {
      const whole = verify(release, platform, arch, { signatures: false });
      assert.equal(whole.ok, true, whole.lines.join('\n'));
      const app = findApp(release);
      const binaries = bundledBinaries(app, platform, arch) as [string, string, boolean][];
      // ACH-458: the fixture uses bundledBinaries too, so it cannot tell us if the verifier
      // forgot a binary entirely. Pin the required names independently on every platform.
      const expectedNames = [
        ...['podcode-core', 'podcode-engines', 'podcode-mcp'].map(name => platform === 'win32' ? `${name}.exe` : name),
      ];
      assert.deepEqual(binaries.map(([, file]) => path.basename(file)).sort(), expectedNames.sort(), 'every bundled native binary is checked by name');
      for (const [label, file] of binaries) {
        const kept = fs.readFileSync(file);
        fs.rmSync(file);
        const missing = verify(release, platform, arch, { signatures: false });
        assert.equal(missing.ok, false, `${label} missing must fail`);
        assert.ok(missing.lines.some((l: string) => l.startsWith('MISSING') && l.includes(label)), missing.lines.join('\n'));
        fs.writeFileSync(file, header(platform, arch === 'arm64' ? 'x64' : 'arm64'));
        const wrong = verify(release, platform, arch, { signatures: false });
        assert.equal(wrong.ok, false, `${label} for the other arch must fail`);
        assert.ok(wrong.lines.some((l: string) => l.startsWith('FAILED') && l.includes(label) && /not (arm64|x64)/.test(l)), wrong.lines.join('\n'));
        fs.writeFileSync(file, kept);
      }
      // ACH-449: a stale tsc output or a restored server dependency must block the package.
      for (const retired of ['out/server/index.js', 'node_modules/express/package.json', 'node_modules/node-pty/package.json', 'node']) {
        const file = path.join(app.resources, 'app', retired);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'retired');
        assert.equal(verify(release, platform, arch, { signatures: false }).ok, false, retired);
        fs.rmSync(retired.startsWith('out/server/') ? path.dirname(file) : retired.startsWith('node_modules/') ? path.dirname(file) : file, { recursive: true });
      }
      // A binary for another platform is refused too.
      const [, core] = binaries[0];
      const kept = fs.readFileSync(core);
      fs.writeFileSync(core, header(platform === 'linux' ? 'darwin' : 'linux', arch));
      assert.equal(verify(release, platform, arch, { signatures: false }).ok, false, 'another platform\'s binary must fail');
      fs.writeFileSync(core, kept);
      assert.equal(verify(release, platform, arch, { signatures: false }).ok, true);
    } finally {
      fs.rmSync(release, { recursive: true, force: true });
    }
  });
}
