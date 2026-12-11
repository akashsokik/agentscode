// ACH-515: integrity of the recorded reference, independent of the retired TS implementation.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const core = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(new URL('./frozen.json', import.meta.url), 'utf8'));
if (manifest.version !== 1) throw new Error('Unsupported frozen reference version');

/** Verify bytes before parsing them. An intentional change requires a reviewed manifest update. */
export function verifyFrozen(group) {
  const files = group === undefined ? Object.keys(manifest.records) : manifest.groups[group]?.files;
  if (!files?.length) throw new Error(`Unknown or empty frozen reference group: ${group}`);
  for (const file of files) {
    const record = manifest.records[file];
    if (!record || path.isAbsolute(file) || file.split('/').includes('..')) {
      throw new Error(`Invalid frozen reference path: ${file}`);
    }
    const bytes = fs.readFileSync(path.join(core, file));
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== record.sha256) {
      throw new Error(`Frozen reference changed: ${file}. See testdata/README.md; do not regenerate from live TypeScript.`);
    }
  }
  return files.length;
}

/** Read a verified JSON recording for compatibility with existing imported oracle entry points. */
export function readFrozen(group, file) {
  if (!manifest.groups[group]?.files.includes(file)) throw new Error(`Unrecorded fixture: ${file}`);
  verifyFrozen(group);
  return JSON.parse(fs.readFileSync(path.join(core, file), 'utf8'));
}

export function checkFrozen(group) {
  if (process.argv.slice(2).some(arg => arg !== '--check') || process.env.PODCODE_WRITE_GOLDEN === '1') {
    throw new Error('Frozen reference checks are read-only. See testdata/README.md for the review procedure.');
  }
  const count = verifyFrozen(group);
  console.log(`Frozen reference verified: ${group ?? 'all'} (${count} files).`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) checkFrozen();
