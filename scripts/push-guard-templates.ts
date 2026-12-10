// podcode-core's copy of the push guard's file templates (ACH-268): rust/podcode-core/src/pushguard/,
// rendered from server/pushGuard.ts with @@NAMES@@ where values go. Run with --write after changing
// the guard's files; tests/pushGuardTemplates.test.ts fails while the copy is stale.
//   node scripts/push-guard-templates.ts [--write]
import fs from 'node:fs';
import path from 'node:path';
import { pushGuardTemplates } from '../server/pushGuard.ts';

export const TEMPLATES_DIR = path.resolve(import.meta.dirname, '..', 'rust', 'podcode-core', 'src', 'pushguard');

/** The files whose copy differs from what server/pushGuard.ts renders, or is missing. */
export function staleTemplates(dir = TEMPLATES_DIR): string[] {
  return Object.entries(pushGuardTemplates()).filter(([name, text]) => {
    try { return fs.readFileSync(path.join(dir, name), 'utf8') !== text; } catch { return true; }
  }).map(([name]) => name);
}

if (import.meta.main) {
  if (process.argv.includes('--write')) {
    fs.mkdirSync(TEMPLATES_DIR, { recursive: true });
    for (const [name, text] of Object.entries(pushGuardTemplates())) fs.writeFileSync(path.join(TEMPLATES_DIR, name), text);
    console.log(`Wrote ${TEMPLATES_DIR}`);
  } else {
    const stale = staleTemplates();
    console.log(stale.length ? `Stale: ${stale.join(', ')} (run with --write)` : 'Up to date.');
    process.exitCode = stale.length ? 1 : 0;
  }
}
