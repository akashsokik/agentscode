// ACH-520: cross-platform source launch. The native core owns the server and reads rust.json;
// an explicit source rollback may still request TS until R14-J. This wrapper never chooses it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function coreLaunch(root, env = process.env, platform = process.platform) {
  return {
    command: path.join(root, 'rust', 'target', 'release', platform === 'win32' ? 'podcode-core.exe' : 'podcode-core'),
    args: [],
    options: { cwd: root, env: { ...env, PORT: env.PORT ?? '4320' }, stdio: 'inherit', windowsHide: true },
  };
}

export async function startCore(root = path.resolve(import.meta.dirname, '..'), env = process.env) {
  const { command, args, options } = coreLaunch(root, env);
  if (!fs.existsSync(command)) throw new Error('podcode-core is missing. Run npm run build:core first.');
  const child = spawn(command, args, options);
  const forward = signal => child.kill(signal);
  const interrupt = () => forward('SIGINT');
  const terminate = () => forward('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)));
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try { process.exitCode = await startCore(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
