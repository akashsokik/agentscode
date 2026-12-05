/**
 * The recorded homes (ACH-260; tests.md c.2): one data folder per schema era, written by
 * generate.ts, all synthetic. A home is seeded into a run's data folder before its server starts.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Oldest first. Each is named by the last day its build wrote that shape (generate.ts says what changed). */
export const ERAS = ['2026-11-09', '2026-11-12', '2026-12-01', '2026-12-05'] as const;
export type Era = (typeof ERAS)[number];

export const HOMES_DIR = import.meta.dirname;

/**
 * A `seed` for start(): copies the era's home into the data folder with this run's paths for $DATA
 * and $FILES, and makes the project folders it names, so each project is there as it was.
 */
export function seedHome(era: Era): (data: string, run: string) => void {
  return (data, run) => {
    const files = path.join(run, 'files');
    const copy = (src: string, dst: string) => {
      fs.mkdirSync(dst, { recursive: true });
      for (const name of fs.readdirSync(src)) {
        const s = path.join(src, name);
        const d = path.join(dst, name);
        if (fs.statSync(s).isDirectory()) copy(s, d);
        else fs.writeFileSync(d, fs.readFileSync(s, 'utf8').split('$FILES').join(files).split('$DATA').join(data));
      }
    };
    copy(path.join(HOMES_DIR, era), data);
    const state = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8')) as { projects: { path: string }[] };
    for (const project of state.projects) fs.mkdirSync(project.path, { recursive: true });
  };
}
