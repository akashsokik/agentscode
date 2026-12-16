// Run just the restart script's health readers. Stub curl so no server or app is involved.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const script = readFileSync(new URL('../../scripts/restart-desktop.sh', import.meta.url), 'utf8');
export function readHealth(name: 'asking_user' | 'queued_messages' | 'held_messages', response: string) {
  const start = script.indexOf('\n' + name + '() {\n');
  const end = script.indexOf('\n}\n', start);
  if (start < 0 || end < 0) throw new Error('Missing restart health reader ' + name);
  const body = script.slice(start, end + 2);
  return Number(execFileSync('bash', ['-c', 'curl() { printf "%s" "$HEALTH"; }\n' + body + '\n' + name], {
    encoding: 'utf8', env: { ...process.env, HEALTH: response },
  }).trim());
}
