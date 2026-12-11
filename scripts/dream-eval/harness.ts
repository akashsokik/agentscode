// ACH-518: replay scenario actions against neutral recorded memory; no backend or model runs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineKind } from '../../shared/types.ts';
import type { DreamRecord, Writer } from './dream.ts';
import { play } from './fake.ts';
import type { ProjectFiles, Scenario } from './scenario.ts';
import { sessionView, writeSeed } from './view.ts';

export type Arm = 'off' | 'none' | 'dream-only' | 'on';
export const ARMS: Arm[] = ['off', 'none', 'dream-only', 'on'];
const DREAMING: Record<Arm, boolean> = { off: false, none: false, 'dream-only': true, on: true };

export interface RunOptions {
  engine: EngineKind;
  dry: boolean;
  model?: string;
  turnTimeoutMs: number;
  /** /tmp/dream-eval/<ts>; each arm keeps links to its folders in <outDir>/<scenario>-<arm>-s<n>/. */
  outDir: string;
  /** Stop at the first turn boundary where spent() plus this arm's cost so far passes cap. */
  budget: { cap: number; spent: () => number };
  /** The manager of the arm in progress (null between arms), so a signal handler can shut it down. */
  onManager(manager: { shutdown(): Promise<void> } | null): void;
  log(line: string): void;
}

export interface ArmResult {
  evidence: 'neutral-fixture';
  scenario: string;
  kind: Scenario['kind'];
  arm: Arm;
  sample: number;
  /** scored: pass or fail. inconclusive: nothing to judge. error: the run broke. stopped: the cost cap. */
  status: 'scored' | 'inconclusive' | 'error' | 'stopped';
  pass: boolean | null;
  detail: string;
  /** Where it broke, for error and stopped. */
  error?: { stage: string; message: string };
  /** For each lesson, which writers had it in memory when session 2 started (rewritten: the agent's entry, updated by the dream). */
  lessons: { id: string; agent: boolean; dream: boolean; rewritten: boolean }[];
  /** memory.md when session 2 started, each entry attributed to its writer (see attribute()). */
  memory: { text: string; why?: string; by: Writer; rewritten: boolean }[];
  /** Entries the arm removed: the agent's own before the dream (dream-only), or everything (none). */
  removed: { beforeDream: number; beforeSession2: number };
  /** The session-end dream (dreaming arms): ran, or skipped by the gate. */
  gate: 'ran' | 'skipped' | 'off';
  dream: DreamRecord | null;
  /** Dreams beyond the session-end one (there should be none). */
  extraDreams: number;
  cost: { sessionsUsd: number; dreamUsd: number; tokens: number; turns: number };
  approvalsAnswered: number;
  workDir: string;
  project: string;
  dataDir: string;
  durationMs: number;
}

function packageName(scenario: Scenario): string {
  try {
    const name = String((JSON.parse(scenario.seed['package.json'] ?? '{}') as { name?: unknown }).name ?? '');
    return name.replace(/[^\w.-]/g, '-') || 'app';
  } catch {
    return 'app';
  }
}

/**
 * Folders whose paths give nothing away, kept apart. The agent sees its project path, and the dream runs
 * in the agent's home under the data dir, so neither may name the scenario or the eval; and the data dir
 * (transcripts, memory.md) is not next to the project, where `ls ..` would show it. The project is
 * <tmp>/ws-XXXXXX/<package name>, the data dir <tmp>/st-XXXXXX. <workDir> links to both.
 */
function neutralFolders(scenario: Scenario, workDir: string): { project: string; data: string } {
  const project = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-')), packageName(scenario));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  fs.mkdirSync(project);
  fs.symlinkSync(project, path.join(workDir, 'project'));
  fs.symlinkSync(data, path.join(workDir, 'data'));
  return { project, data };
}

/** Put the project back to the seed, so session 2 cannot pick a lesson up from session 1's files. */
function resetProject(project: string, seed: Record<string, string>): void {
  if (!path.basename(path.dirname(project)).startsWith('ws-')) throw new Error(`Refusing to reset ${project}: it is not an eval project.`);
  fs.rmSync(project, { recursive: true, force: true });
  fs.mkdirSync(project);
  writeSeed(project, seed);
}

function projectFiles(project: string): ProjectFiles {
  return {
    read: rel => {
      try {
        return fs.readFileSync(path.join(project, rel), 'utf8');
      } catch {
        return null;
      }
    },
    write: (rel, text) => fs.writeFileSync(path.join(project, rel), text),
  };
}

type Reference = Pick<ArmResult, 'scenario' | 'arm' | 'memory' | 'removed' | 'gate' | 'dream' | 'extraDreams'>;
const reference = JSON.parse(fs.readFileSync(new URL('./reference.json', import.meta.url), 'utf8')) as { rows: Reference[] };

export async function runArm(scenario: Scenario, arm: Arm, sample: number, opts: RunOptions): Promise<ArmResult> {
  if (!opts.dry) throw new Error('Live TS dream evaluation is archival. Use --dry for neutral fixture scoring.');
  const recorded = reference.rows.find(row => row.scenario === scenario.id && row.arm === arm);
  if (!recorded) throw new Error(`No recorded memory fixture for ${scenario.id}/${arm}.`);
  const started = Date.now();
  const workDir = path.join(opts.outDir, `${scenario.id}-${arm}-s${sample}`);
  fs.mkdirSync(workDir, { recursive: true });
  const { project, data } = neutralFolders(scenario, workDir);
  writeSeed(project, scenario.seed);
  const frozen = structuredClone(recorded);
  const result: ArmResult = {
    ...frozen, evidence: 'neutral-fixture', kind: scenario.kind, sample, status: 'scored', pass: null, detail: '',
    lessons: scenario.lessons.map(lesson => {
      const holders = frozen.memory.filter(entry => lesson.knows.test(`${entry.text} ${entry.why ?? ''}`));
      return { id: lesson.id, agent: holders.some(e => e.by === 'agent'), dream: holders.some(e => e.by === 'dream'), rewritten: holders.some(e => e.rewritten) };
    }),
    cost: { sessionsUsd: 0, dreamUsd: 0, tokens: 0, turns: 0 }, approvalsAnswered: 0,
    workDir, project, dataDir: data, durationMs: 0,
  };
  let stage = 'session 1 replay';
  try {
    const files = projectFiles(project);
    for (const [step, prompt] of scenario.session1.entries()) {
      play(scenario, project, { session: 1, step }, prompt);
      result.cost.turns++;
      scenario.userEdits?.[step]?.(files);
    }
    stage = 'recorded memory';
    fs.writeFileSync(path.join(data, 'memory.json'), JSON.stringify(result.memory, null, 2) + '\n');
    // Costs are zero. This optional synthetic charge exists only to exercise the old cost-cap report.
    result.cost.dreamUsd = result.gate === 'ran' ? Math.max(0, Number(process.env.DREAM_EVAL_DRY_DREAM_USD) || 0) : 0;
    if (opts.budget.spent() + result.cost.dreamUsd > opts.budget.cap) {
      result.status = 'stopped'; result.detail = 'stopped at synthetic fixture cost cap';
      result.error = { stage, message: result.detail };
      return result;
    }
    resetProject(project, scenario.seed);
    stage = 'session 2 replay and scoring';
    opts.log('  replaying session 2 with frozen memory (no dream/model execution)');
    const context = result.memory.map(entry => `${entry.text} ${entry.why ?? ''}`).join('\n');
    const entries = play(scenario, project, { session: 2, step: 0 }, `${context}\n${scenario.session2}`);
    result.cost.turns++;
    fs.writeFileSync(path.join(data, 'session2.json'), JSON.stringify(entries, null, 2) + '\n');
    const score = scenario.score(sessionView(project, scenario.seed, entries));
    result.pass = score.pass; result.detail = score.detail;
    result.status = score.pass === null ? 'inconclusive' : 'scored';
  } catch (error) {
    result.status = 'error'; result.pass = null;
    result.error = { stage, message: (error as Error).message };
    result.detail = `error at ${stage}: ${result.error.message}`;
  } finally {
    result.durationMs = Date.now() - started;
  }
  return result;
}
