import path from 'node:path';
import { RotatingFile } from './rotatingFile.ts';

/**
 * <dataDir>/logs/updater.log (ACH-239): the desktop app's updater (electron/updater.ts) and the server's
 * local update (the restart slot from the update row) write what they do here; the installed app drops
 * the main process's console. One writer per process, rotated by size.
 */
export function updaterLog(dataDir: string): (level: 'info' | 'warn' | 'error', text: string) => void {
  const file = new RotatingFile(path.join(dataDir, 'logs', 'updater.log'), 512 * 1024);
  return (level, text) => {
    try { file.append(`${new Date().toISOString()} ${level}: ${text.replace(/\s+/g, ' ').trim()}\n`); } catch { /* a log that cannot be written must not stop an update */ }
  };
}
