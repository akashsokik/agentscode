// ACH-513: Rust templates are authoritative; verify frozen compatibility hashes without the TS server.
// See rust/podcode-core/src/pushguard/README.md for intentional baseline updates.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

export const TEMPLATES_DIR = path.resolve(import.meta.dirname, '..', 'rust', 'podcode-core', 'src', 'pushguard');
const NAMES = ['env.sh', 'git.sh', 'hooks.txt', 'pre-push.sh', 'proxy.sh', 'zsh.sh'];
const reference = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, 'reference.json'), 'utf8')) as {
  templates: Record<string, { bytes: number; sha256: string }>;
};
assert.deepEqual(Object.keys(reference.templates).sort(), NAMES, 'the reference must cover all six templates');

/** Missing or changed templates relative to the reviewed baseline; no live TS oracle. */
export function staleTemplates(dir = TEMPLATES_DIR): string[] {
  return NAMES.filter(name => {
    try {
      const bytes = fs.readFileSync(path.join(dir, name));
      const expected = reference.templates[name];
      return bytes.length !== expected.bytes || createHash('sha256').update(bytes).digest('hex') !== expected.sha256;
    } catch { return true; }
  });
}

if (import.meta.main) {
  if (process.argv.length !== 2) {
    console.error('Templates are maintained in Rust. The frozen reference is never rewritten by this check; see pushguard/README.md.');
    process.exitCode = 1;
  } else {
    const stale = staleTemplates();
    console.log(stale.length ? `Changed or missing: ${stale.join(', ')} (review the compatibility baseline)` : 'Up to date.');
    process.exitCode = stale.length ? 1 : 0;
  }
}
