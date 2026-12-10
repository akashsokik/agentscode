#!/usr/bin/env node
// The TypeScript oracle for the storage cleanup's running-app protection under core=rust (ACH-385 M1):
// server/storageAppProtection.ts's storageAppProtection, given each runtime PodCode can run from, and
// asked about each candidate folder. The layouts are a dev checkout, where Electron runs from
// <checkout>/node_modules/electron and podcode-core from <checkout>/rust/target/release, with a .git
// and as a source export without one (the ACH-71 restart layout, with and without a restart build), beside an unrelated project and a
// workspace that holds a packaged app. src/storage/protection.rs's replay builds the same layouts and
// must give the same answers.
//
// Paths are relative to the scenario root ($BASE), which is a fresh scratch folder each run.
//
//   node rust/podcode-core/testdata/storage_protection/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/storage_protection/oracle.mjs --check   fails if it is stale (npm test)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const { storageAppProtection } = await import(`${root}/server/storageAppProtection.ts`);

const ELECTRON = 'C/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
const layout = ({ git, release }) => [
  { file: 'C/package.json' },
  { file: ELECTRON },
  { file: 'C/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper' },
  { file: 'C/node_modules/x/index.js' },
  { file: 'C/rust/target/release/podcode-core' },
  { file: 'C/dist/main.js' },
  ...(release ? [{ file: 'C/release/mac-arm64/PodCode.app/Contents/MacOS/PodCode' }] : []),
  { link: 'bin/electron', to: `../${ELECTRON}` },
  { file: 'S/package.json' }, { file: 'S/dist/out.js' }, { file: 'S/node_modules/x/index.js' },
  { file: 'P/Built.app/Contents/Info.plist' }, { file: 'P/dist/out.js' },
  ...(git ? [{ dir: 'C/.git' }, { dir: 'S/.git' }, { dir: 'P/.git' }] : []),
];

/** Each runtime PodCode may run from: Electron in a dev run (also through a link, and its nested helper), the
 * core's own binary there, a restart build in the checkout, and one that is gone. */
const RUNTIMES = {
  electron: ELECTRON,
  helper: 'C/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper',
  linked: 'bin/electron',
  core: 'C/rust/target/release/podcode-core',
  release: 'C/release/mac-arm64/PodCode.app/Contents/MacOS/PodCode',
  missing: 'gone/Electron',
};

/** [candidate, its root]: the checkout's own folders, the scratch root itself, a sibling project, and a workspace with a packaged app. */
const CANDIDATES = [
  ['C', 'C'], ['C/node_modules', 'C'], ['C/node_modules/electron', 'C'], ['C/dist', 'C'], ['C/rust/target', 'C'], ['C/release', 'C'],
  ['', ''],
  ['S', 'S'], ['S/dist', 'S'], ['S/node_modules', 'S'],
  ['P', 'P'], ['P/dist', 'P'],
];

const scenarios = [
  { name: 'a dev checkout with a .git', layout: layout({ git: true, release: true }) },
  { name: 'a source export without a .git (the ACH-71 restart layout)', layout: layout({ git: false, release: true }) },
  // No restart build in it, so no packaged app for the scan to find: the core's own binary leaves the
  // checkout's folders unprotected (null), Electron's runtime protects them (the M1 probe).
  { name: 'a source export without a .git or a restart build', layout: layout({ git: false, release: false }) },
];

function build(base, entries) {
  for (const entry of entries) {
    if (entry.dir) fs.mkdirSync(path.join(base, entry.dir), { recursive: true });
    if (entry.file) {
      fs.mkdirSync(path.dirname(path.join(base, entry.file)), { recursive: true });
      fs.writeFileSync(path.join(base, entry.file), 'payload');
    }
    if (entry.link) {
      fs.mkdirSync(path.dirname(path.join(base, entry.link)), { recursive: true });
      fs.symlinkSync(entry.to, path.join(base, entry.link));
    }
  }
}

const cases = { candidates: CANDIDATES, runtimes: RUNTIMES, scenarios: [] };
let answers = 0;
for (const scenario of scenarios) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-protection-')));
  try {
    build(base, scenario.layout);
    const at = rel => (rel ? path.join(base, rel) : base);
    const results = {};
    for (const [name, runtime] of Object.entries(RUNTIMES)) {
      const check = storageAppProtection(at(runtime));
      results[name] = [];
      for (const [candidate, candidateRoot] of CANDIDATES) {
        results[name].push((await check(at(candidate), at(candidateRoot))) ?? null);
        answers++;
      }
    }
    cases.scenarios.push({ name: scenario.name, layout: scenario.layout, answers: results });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(cases, null, 2)}\n`;
const summary = `${cases.scenarios.length} scenarios, ${answers} answers`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error(`storage_protection/cases.json is stale: ${summary} differ (node ${path.relative(root, path.join(here, 'oracle.mjs'))})`);
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary} to cases.json`);
}
