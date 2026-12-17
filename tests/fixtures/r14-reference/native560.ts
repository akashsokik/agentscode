// ACH-560. Run exact Rust fixtures. Cargo exits successfully for an empty
// filter, so also require a passing libtest record for every requested case.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '../../..');
const ledger = JSON.parse(fs.readFileSync(new URL('./ACH-553.json', import.meta.url), 'utf8')) as {
  files: Record<string, { nativeCases: Record<string, string[]> }>;
};

export function nativeCases(stem: string): void {
  const groups = ledger.files[`tests/${stem}.test.ts`].nativeCases;
  assert.ok(Object.keys(groups).length, stem);
  for (const [target, cases] of Object.entries(groups)) {
    test(`${stem} — ${target}`, () => {
      assert.ok(cases.length, target);
      const targetFlag = target === 'lib-podcode_core' ? ['--lib']
        : target === 'bin-podcode-core' || target === 'bin-podcode-engines' ? ['--bin', target.slice('bin-'.length)]
        : ['--test', target.slice('test-'.length)];
      assert.match(target, /^(?:lib-podcode_core|bin-podcode-(?:core|engines)|test-[a-z0-9_]+)$/);
      const crate = ['test-codex_turns', 'test-claude_turns', 'test-ach560_agy', 'test-ach560_claude', 'test-ach560_claude_records', 'test-ach560_engines', 'bin-podcode-engines'].includes(target) ? 'engine-host' : 'podcode-core';
      const result = spawnSync('cargo', ['test', '--locked', '-p', crate, ...targetFlag, '--',
        '--exact', '--test-threads=1', '--color=never', ...cases], {
        cwd: path.join(root, 'rust'), encoding: 'utf8', timeout: 600_000,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const ran = [...result.stdout.matchAll(/^test (\S+) \.\.\. ok\r?$/gm)].map(match => match[1]);
      assert.deepEqual(ran.sort(), [...cases].sort(), result.stdout);
    });
  }
}
