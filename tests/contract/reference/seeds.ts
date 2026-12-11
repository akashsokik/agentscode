import fs from 'node:fs';
import path from 'node:path';
export const seeds = JSON.parse(fs.readFileSync(new URL('./seeds.json', import.meta.url), 'utf8'));
/** Frozen TS-produced bytes; only this disposable agent home is written. */
export function seedAgent(home: string, agent: string, prefix: string) {
  for (const [name, data] of Object.entries(seeds.files) as [string,string][]) {
    if (!name.startsWith(prefix)) continue;
    const file = path.join(home, 'agents', agent, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  }
}
