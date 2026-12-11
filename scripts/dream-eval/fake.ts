// ACH-518: neutral scenario replay. Tool records are simulated; no commands or providers execute.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Entry } from '../../shared/types.ts';
import type { FakeTurn, Scenario } from './scenario.ts';

export interface Progress { session: 1 | 2; step: number }
export function play(scenario: Scenario, root: string, progress: Progress, context: string): Entry[] {
  const entries: Entry[] = [];
  const entry = (value: Omit<Entry, 'id' | 'agentId' | 'ts'>) => entries.push({ id: randomUUID(), agentId: 'fixture', ts: 0, ...value });
  const inside = (rel: string) => {
    const full = path.resolve(root, rel);
    if (!full.startsWith(root + path.sep)) throw new Error(`Fixture action is outside its scratch project: ${rel}`);
    return full;
  };
  const turn: FakeTurn = {
    ...progress,
    knows: id => scenario.lessons.filter(l => !id || l.id === id).every(l => l.knows.test(context)),
    read: rel => { try { return fs.readFileSync(inside(rel), 'utf8'); } catch { return null; } },
    write: (rel, text) => {
      const full = inside(rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text);
      entry({ kind: 'tool', text: '', tool: { name: 'Write', summary: rel, status: 'ok' } });
    },
    remove: rel => fs.rmSync(inside(rel), { force: true }),
    run: (command, result = {}) => entry({ kind: 'tool', text: '', tool: { name: 'Bash', summary: command.split('\n')[0], detail: command, output: result.output, status: result.ok === false ? 'error' : 'ok' } }),
  };
  const reply = scenario.fake(turn);
  entry({ kind: 'agent', text: reply });
  entry({ kind: 'done', text: reply });
  return entries;
}
