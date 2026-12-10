// Checks a packaged PodCode app before it ships: the pieces that are platform specific, and so
// easy to get wrong in a CI matrix, are there for the platform and architecture being built, and
// every bundled binary is built for that platform and architecture and signed as the build says
// (ACH-448).
//
//   node scripts/release/verify-package.mjs <platform> <arch> [--signed]
//     platform  darwin | win32 | linux
//     arch      arm64 | x64
//     --signed  the build had a signing certificate: every binary carries a real signature (macOS:
//               the app's Developer ID team; Windows: a valid Authenticode signature). Without it,
//               macOS binaries still need a valid ad-hoc signature (arm64 kills unsigned code) and
//               Windows ones are not checked.
//
// It finds the unpacked app under release/ (asar is off, so the app's files are plain files).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, openSync, readSync, closeSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PLATFORMS = ['darwin', 'win32', 'linux'];
export const ARCHES = ['arm64', 'x64'];

/** The unpacked app electron-builder left in `release`: its root and its Resources directory. */
export function findApp(release) {
  for (const dir of readdirSync(release)) {
    const full = path.join(release, dir);
    if (!statSync(full).isDirectory()) continue;
    const bundle = path.join(full, 'PodCode.app');
    const mac = path.join(bundle, 'Contents', 'Resources');
    if (existsSync(mac)) return { root: bundle, resources: mac };
    const other = path.join(full, 'resources');
    if (existsSync(path.join(other, 'app'))) return { root: full, resources: other };
  }
  throw new Error(`no unpacked app in ${release}`);
}

const exe = (platform, name) => (platform === 'win32' ? `${name}.exe` : name);

/** The app's own executable: what the user starts, and what the smoke test runs as Node. */
export function appExecutable(app, platform) {
  if (platform === 'darwin') return path.join(app.root, 'Contents', 'MacOS', 'PodCode');
  if (platform === 'win32') return path.join(app.root, 'PodCode.exe');
  // Linux: electron-builder names it after package.json's name (ALL-D7 keeps the old one); else the
  // one executable in the folder that is not Chromium's own.
  try {
    const named = JSON.parse(readFileSync(path.join(app.resources, 'app', 'package.json'), 'utf8')).name;
    if (typeof named === 'string' && existsSync(path.join(app.root, named))) return path.join(app.root, named);
  } catch { /* no package.json: look for it */ }
  const found = readdirSync(app.root).find(name => {
    const file = path.join(app.root, name);
    return statSync(file).isFile() && !name.includes('.') && !name.startsWith('chrome') && (statSync(file).mode & 0o111) !== 0;
  });
  if (!found) throw new Error(`no executable in ${app.root}`);
  return path.join(app.root, found);
}

/** Files the package must hold: [label, path]. */
export function requiredFiles(app, platform, arch) {
  const { resources } = app;
  const root = path.join(resources, 'app');
  const modules = path.join(root, 'node_modules');
  return [
    ['app-update.yml (updater feed)', path.join(resources, 'app-update.yml')],
    ['electron main', path.join(root, 'out', 'electron', 'main.js')],
    ['electron updater module', path.join(root, 'out', 'electron', 'updater.js')],
    ['server', path.join(root, 'out', 'server', 'index.js')],
    ['web app', path.join(root, 'out', 'dist', 'index.html')],
    // The merge-lock git hook (ACH-318): out/server/pushGuard.js reads it from ../scripts/hooks, and
    // installs it as bin/podcode-merge-lock. Without it releases silently have no merge lock.
    ['podcode-merge-lock hook', path.join(root, 'out', 'scripts', 'hooks', 'podcode-merge-lock')],
    ['electron-updater', path.join(modules, 'electron-updater', 'package.json')],
    [`claude-agent-sdk ${platform}-${arch}`, path.join(modules, '@anthropic-ai', `claude-agent-sdk-${platform}-${arch}`, 'package.json')],
    // Third-party notices (ACH-327, ACH-338): NOTICE and the Rust crates' license texts, which
    // build:desktop writes into out/ for the Cargo.lock it builds.
    ['NOTICE', path.join(root, 'out', 'NOTICE')],
    ['Rust crates\' license texts', path.join(root, 'out', 'RUST-LICENSES.txt')],
  ];
}

/**
 * Every native binary the package carries, each to be built for this platform and arch and signed
 * as the build says: [label, path, required]. node-pty's module is found where it was installed
 * (built here, or one of its prebuilds); spawn-helper is macOS's only.
 */
export function bundledBinaries(app, platform, arch) {
  const { resources } = app;
  const modules = path.join(resources, 'app', 'node_modules');
  const pty = path.join(modules, 'node-pty');
  const ptyDirs = [path.join(pty, 'build', 'Release'), path.join(pty, 'prebuilds', `${platform}-${arch}`)];
  const ptyDir = ptyDirs.find(dir => existsSync(path.join(dir, 'pty.node'))) ?? ptyDirs[0];
  return [
    // The Rust binaries (ACH-253, ACH-284, ACH-338), extra resources beside the app folder.
    ['podcode-core (Rust front door)', path.join(resources, exe(platform, 'podcode-core')), true],
    ['podcode-engines (Rust engine host)', path.join(resources, exe(platform, 'podcode-engines')), true],
    ['podcode-mcp (Rust comms MCP)', path.join(resources, exe(platform, 'podcode-mcp')), true],
    [`Claude Code (claude-agent-sdk ${platform}-${arch})`, path.join(modules, '@anthropic-ai', `claude-agent-sdk-${platform}-${arch}`, exe(platform, 'claude')), true],
    [`node-pty ${platform}-${arch}`, path.join(ptyDir, 'pty.node'), true],
    ...(platform === 'darwin' ? [['node-pty spawn-helper', path.join(ptyDir, 'spawn-helper'), true]] : []),
  ];
}

const MACHO_CPU = { 0x01000007: 'x64', 0x0100000c: 'arm64' };
const PE_MACHINE = { 0x8664: 'x64', 0xaa64: 'arm64' };
const ELF_MACHINE = { 0x3e: 'x64', 0xb7: 'arm64' };

/**
 * The executable format and the architectures a binary's header names, from its first bytes:
 * Mach-O (64-bit, or universal), PE (MZ, then the PE header's machine) or ELF (64-bit, little
 * endian). Null when it is none of them.
 */
export function binaryArches(head) {
  if (head.length < 8) return null;
  const u32le = at => head.readUInt32LE(at);
  const u32be = at => head.readUInt32BE(at);
  // Mach-O 64, little endian (both arm64 and x86_64 Macs).
  if (u32le(0) === 0xfeedfacf) return { format: 'mach-o', arches: [MACHO_CPU[u32le(4)] ?? `cpu ${u32le(4).toString(16)}`] };
  // Universal (fat) Mach-O: big endian header, then one entry of 20 bytes per arch.
  if (u32be(0) === 0xcafebabe) {
    const count = u32be(4);
    if (count < 1 || count > 8 || head.length < 8 + count * 20) return null;
    const arches = [];
    for (let i = 0; i < count; i++) arches.push(MACHO_CPU[u32be(8 + i * 20)] ?? `cpu ${u32be(8 + i * 20).toString(16)}`);
    return { format: 'mach-o universal', arches };
  }
  if (head[0] === 0x4d && head[1] === 0x5a && head.length >= 0x40) {
    const pe = u32le(0x3c);
    if (pe + 6 > head.length || head.readUInt32LE(pe) !== 0x00004550) return null;
    const machine = head.readUInt16LE(pe + 4);
    return { format: 'pe', arches: [PE_MACHINE[machine] ?? `machine ${machine.toString(16)}`] };
  }
  if (u32be(0) === 0x7f454c46 && head.length >= 0x14) {
    const machine = head.readUInt16LE(0x12);
    return { format: 'elf', arches: [ELF_MACHINE[machine] ?? `machine ${machine.toString(16)}`] };
  }
  return null;
}

const FORMAT = { darwin: 'mach-o', win32: 'pe', linux: 'elf' };

/** Why `file` is not a binary for `platform` and `arch`, or null when it is. */
export function wrongBinary(file, platform, arch) {
  const fd = openSync(file, 'r');
  const head = Buffer.alloc(4096);
  const read = readSync(fd, head, 0, head.length, 0);
  closeSync(fd);
  const found = binaryArches(head.subarray(0, read));
  if (!found) return 'not an executable';
  if (!found.format.startsWith(FORMAT[platform])) return `a ${found.format} binary, not ${FORMAT[platform]}`;
  if (!found.arches.includes(arch)) return `built for ${found.arches.join(', ')}, not ${arch}`;
  return null;
}

/**
 * The signature check for one binary, or null when it passes. macOS: `codesign --verify --strict`
 * must pass (ad-hoc is a valid signature), and with `signed` the team must be the app's. Windows,
 * with `signed`: Authenticode must be Valid.
 */
export function signatureProblem(file, platform, options) {
  if (platform === 'darwin') {
    const team = macTeam(file);
    if (team === undefined) return 'no valid code signature (codesign --verify --strict failed)';
    if (options.signed && (team === null || team !== options.team)) return `signed by team ${team ?? 'none (ad-hoc)'}, not the app's ${options.team}`;
    return null;
  }
  if (platform === 'win32' && options.signed) {
    const status = authenticode(file);
    return status === 'Valid' ? null : `Authenticode status ${status}`;
  }
  return null;
}

/** The Developer ID team a Mach-O file or bundle is signed by: null for ad-hoc, undefined when unsigned or invalid. */
export function macTeam(file) {
  if (spawnSync('codesign', ['--verify', '--strict', file], { stdio: 'ignore' }).status !== 0) return undefined;
  // codesign -dv prints its details to stderr.
  const details = spawnSync('codesign', ['-dv', '--verbose=2', file], { encoding: 'utf8' }).stderr ?? '';
  const team = /^TeamIdentifier=(.+)$/m.exec(details)?.[1]?.trim();
  return !team || team === 'not set' ? null : team;
}

/** Get-AuthenticodeSignature's status for a Windows file (Valid, NotSigned, HashMismatch, ...). */
function authenticode(file) {
  const script = `(Get-AuthenticodeSignature -LiteralPath $env:VERIFY_FILE).Status`;
  try {
    return execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: { ...process.env, VERIFY_FILE: file } }).trim();
  } catch (err) {
    return `unknown (${String(err.message).split('\n')[0]})`;
  }
}

/**
 * Every check, as lines and a verdict. `signatures: false` skips the signature checks (unit tests
 * on a fake tree; codesign and pwsh are the CI runners').
 */
export function verify(release, platform, arch, options = {}) {
  const { signed = false, signatures = true } = options;
  const app = findApp(release);
  const lines = [];
  let failed = false;
  const report = (ok, label, file, why) => {
    failed ||= !ok;
    lines.push(`${ok ? 'ok     ' : !why || why === 'missing' ? 'MISSING' : 'FAILED '} ${label}  ${path.relative(release, file)}${why ? `: ${why}` : ''}`);
  };
  for (const [label, file] of requiredFiles(app, platform, arch)) report(existsSync(file), label, file);
  let team;
  if (signatures && platform === 'darwin') {
    team = macTeam(app.root);
    const ok = team !== undefined && (!signed || team !== null);
    report(ok, 'the app\'s signature', app.root, team === undefined ? 'no valid code signature' : signed && team === null ? 'ad-hoc, but this build had a certificate' : `team ${team ?? 'ad-hoc'}`);
  }
  for (const [label, file, required] of bundledBinaries(app, platform, arch)) {
    if (!existsSync(file)) {
      if (required) report(false, label, file, 'missing');
      continue;
    }
    const wrong = wrongBinary(file, platform, arch);
    if (wrong) { report(false, label, file, wrong); continue; }
    const unsigned = signatures ? signatureProblem(file, platform, { signed, team }) : null;
    report(!unsigned, label, file, unsigned ?? undefined);
  }
  if (signatures && platform === 'win32' && signed) {
    const main = appExecutable(app, platform);
    const unsigned = signatureProblem(main, platform, { signed });
    report(!unsigned, 'PodCode.exe signature', main, unsigned ?? undefined);
  }
  return { ok: !failed, lines };
}

function main(argv) {
  const signed = argv.includes('--signed');
  const [platform, arch] = argv.filter(a => !a.startsWith('--'));
  if (!PLATFORMS.includes(platform) || !ARCHES.includes(arch)) {
    console.error('usage: verify-package.mjs <darwin|win32|linux> <arm64|x64> [--signed]');
    process.exit(1);
  }
  const release = path.join(import.meta.dirname, '..', '..', 'release');
  const { ok, lines } = verify(release, platform, arch, { signed });
  for (const line of lines) console.log(line);
  if (!ok) {
    console.error('the packaged app is missing files, or holds a binary for the wrong platform or an unsigned one; see above');
    process.exit(1);
  }
  console.log(`verified ${platform}-${arch}${signed ? ', signed' : ''}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2));
