// ACH-522/523: retained UI/shell assertions and reference checks in a source tree without server/.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { manifest, ROOT } from './fixtures/r14-reference/check.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

const mixed = ['leadLineSource', 'quietOffSwitch', 'panelList', 'issueBoardFollowup', 'coreOnly', 'pushGuardTemplates', 'projectLeadPicker', 'remoteMemoryUi', 'settingsPage', 'antigravityPicker', 'boardOverview', 'captureKit', 'changesCheckout', 'composer', 'isolateEnv', 'issueClaimMarks', 'issuesFocus', 'mentionIssues', 'mentions', 'openui', 'quickComposer', 'rendererErrors', 'soakHarness', 'staleBuild', 'superTabs', 'whereabouts'];
test('ACH-522: retained references, UI behavior and native shell checks run with server/ absent', { timeout: 120_000 }, () => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'ach522-retained-'));
  try {
    const paths = ['package.json', 'shared', 'web', 'public', 'electron', 'tests/contract', 'tests/helpers.ts', 'tests/isolate.ts', 'tests/rustTestBinaries.ts',
      'tests/fixtures/r14-reference', 'scripts/capture-kit', 'scripts/rust-soak', 'scripts/push-guard-templates.ts', 'docs/demos', 'rust/podcode-core/src',
      ...manifest.entries.flatMap(entry => [entry.test, entry.fixture]), ...mixed.map(name => `tests/${name}.test.ts`)];
    for (const name of paths) {
      fs.mkdirSync(path.dirname(path.join(copy, name)), { recursive: true });
      fs.cpSync(path.join(ROOT, name), path.join(copy, name), { recursive: true });
    }
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'), 'dir');
    fs.mkdirSync(path.join(copy, 'rust/target'), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'rust/target/release'), path.join(copy, 'rust/target/release'), 'dir');
    assert.equal(fs.existsSync(path.join(copy, 'server')), false);
    const tests = [...manifest.entries.map(entry => entry.test), ...mixed.map(name => `tests/${name}.test.ts`)];
    const env: NodeJS.ProcessEnv = { ...process.env, PODCODE_RUST_BIN: path.join(ROOT, 'rust/target/release', process.platform === 'win32' ? 'podcode-core.exe' : 'podcode-core'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    delete env.NODE_TEST_CONTEXT; // This child owns an independent test runner.
    let result: string;
    try { result = execFileSync(process.execPath, ['--import', './tests/isolate.ts', '--test', '--test-reporter=tap', ...tests], {
      cwd: copy, encoding: 'utf8', timeout: 100_000, maxBuffer: 8 * 1024 * 1024,
      env,
    }); } catch (error) {
      const output = String((error as { stdout?: string }).stdout ?? '');
      const failures = output.split('\n').filter(line => /not ok |error:|ENOENT|ERR_MODULE_NOT_FOUND|# (fail|skipped)/.test(line));
      throw new Error(`Retained tests failed in the copied tree:\n${failures.join('\n')}`, { cause: error });
    }
    assert.match(result, /# fail 0/);
    assert.match(result, /# skipped 0/);
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }
});
