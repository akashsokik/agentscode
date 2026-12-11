// ACH-473: an engine host older than ACH-434, for claimUpkeep.test.ts. It is the real podcode-engines
// (PODCODE_CONTRACT_REAL_ENGINES) with every `ready` line it writes dropped, so the core never hears
// that an agy turn's process closed and has only its READY_FALLBACK (ACH-459) to go on. podcode-core
// starts it in place of podcode-engines when a contract run names it (PODCODE_CONTRACT_ENGINES).
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const real = process.env.PODCODE_CONTRACT_REAL_ENGINES;
if (!real) {
  process.stderr.write('old-host.mjs: PODCODE_CONTRACT_REAL_ENGINES names no engine host\n');
  process.exit(2);
}
const host = spawn(real, process.argv.slice(2), { stdio: ['pipe', 'pipe', 'inherit'] });
process.stdin.pipe(host.stdin);
host.stdin.on('error', () => {});
readline.createInterface({ input: host.stdout }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { /* not a message: pass it on */ }
  if (message?.t === 'ready') return;
  process.stdout.write(`${line}\n`);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => host.kill(signal));
host.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
