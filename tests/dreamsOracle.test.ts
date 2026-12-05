// ACH-274: npm test guards the Rust dream/file fixtures against changes to real TS services.
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const oracles = ['secrets-oracle', 'dream-patterns', 'prompt-oracle', 'oracle', 'services-oracle'];

test('Rust dream and file fixtures match the TypeScript services, patterns and common words', { timeout: 90_000 }, async () => {
  for (const name of oracles) {
    await exec(process.execPath, [
      '--import', './tests/isolate.ts',
      `rust/podcode-core/testdata/dreams/${name}.mjs`, '--check',
    ], {
      cwd: root,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
    });
  }
});
