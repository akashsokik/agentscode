import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import type { Express } from 'express';
import { HttpError } from './errors.ts';
import { StorageUsage, type StorageSource } from './storage.ts';
import { UserKey, USER_HEADER, type UserAuth } from './userAuth.ts';

/** This registrar belongs behind app.ts's userOnly/localOnly middleware. */
export function registerStorageRoutes(app: Express, source: () => StorageSource, reveal = openFolder, auth?: UserAuth): StorageUsage {
  const usage = new StorageUsage(source);
  // Internal core bridge: the desktop run key only, never an agent, cookie or browser-session key.
  // app.ts's localOnly and userOnly guards still run first (ACH-305; same bridge key as ACH-265).
  app.get('/api/internal/storage/source', (req, res) => {
    const given = req.headers[USER_HEADER];
    const expected = auth instanceof UserKey ? auth.token : '';
    const a = Buffer.from(expected), b = typeof given === 'string' ? Buffer.from(given) : Buffer.alloc(0);
    if (!expected || a.length !== b.length || !timingSafeEqual(a, b)) {
      res.status(401).json({ error: 'The storage bridge needs the core key.' });
      return;
    }
    res.json(usage.bridgeSource());
  });
  app.get('/api/storage', async (req, res) => { res.json(await usage.get(req.query.refresh === 'true')); });
  app.post('/api/storage/refresh', async (_req, res) => { res.json(await usage.get(true)); });
  app.post('/api/storage/reveal', async (req, res) => {
    const input = source();
    const agent = typeof req.body?.agentId === 'string' ? input.agents.find(a => a.id === req.body.agentId) : undefined;
    let target: string;
    if (req.body?.agentId != null) {
      if (!agent) throw new HttpError(404, 'Agent not found.');
      target = path.join(input.dataDir, 'agents', agent.id);
    } else if (req.body?.target === 'data') target = input.dataDir;
    else if (req.body?.target === 'backups') target = path.join(input.dataDir, 'backups');
    else throw new HttpError(400, 'Choose a PodCode folder.');
    const root = await fs.realpath(input.dataDir);
    const resolved = await fs.realpath(target).catch(error => {
      if (error.code === 'ENOENT') throw new HttpError(404, 'The requested folder does not exist.');
      throw error;
    });
    const rel = path.relative(root, resolved);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || !(await fs.stat(resolved)).isDirectory()) throw new HttpError(403, 'Only folders inside PodCode data can be opened.');
    await reveal(resolved);
    res.json({ opened: true });
  });
  return usage;
}
async function openFolder(folder: string): Promise<void> {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [folder], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('Could not open the folder.')));
  });
}
