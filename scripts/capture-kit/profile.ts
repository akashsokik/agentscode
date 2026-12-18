import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect, type Browser, type Page } from './cdp.ts';
import { launchChrome, parseCpuTime, type ChromeHandle } from './chrome.ts';
import { startInstance, type Instance, type SeedAgent } from './instance.ts';
import { buildWeb } from './shot.ts';

// ACH-220: the renderer's cost under a busy team, offscreen (ALL-D20). Agents stream as engines do:
// a tool call starts, its result lands, a reply follows, the activity line changes. Chrome's renderer
// CPU is read from ps over the window; a CDP CPU profile and Performance metrics say where it went.
// Everything is closed before it returns (ALL-N33).

export interface ProfileOptions {
  /** Working agents that stream; default 6. Two finished agents sit beside them. */
  working?: number;
  /** How long to measure, in seconds; default 10. */
  seconds?: number;
  /** Each working agent emits an event this often, in ms; default 400. */
  everyMs?: number;
  distDir?: string;
  chromePath?: string;
  /** Write the raw .cpuprofile here (for Chrome DevTools), when given. */
  cpuprofile?: string;
  /** The events the driver cycles through; default all four, in this order. */
  steps?: ('tool' | 'result' | 'reply' | 'activity')[];
  /** Driver events already in each working agent's transcript before the page loads (a long-running team); default 0. */
  history?: number;
  /** The reply text agents send (markdown); default a one-line reply. */
  reply?: string;
  /** A script run in the page before measuring, and an expression whose value is returned after (probes). */
  pageScript?: string;
  collect?: string;
  /** CSS added to the page before measuring: for experiments (what does turning X off save). */
  css?: string;
  /** Record a trace too: the time per trace event name and the painted area, in the result. */
  trace?: boolean;
  /** Top functions by self time to report; default 15. */
  top?: number;
}

export interface ProfileResult {
  /** The renderer processes' CPU over the window: seconds, and the percent of one core. */
  renderer: { seconds: number; percent: number };
  /** The whole Chrome group's CPU over the window. */
  chrome: { seconds: number; percent: number };
  /** Performance metric deltas over the window, in ms. */
  metrics: Record<string, number>;
  /** Functions by self time in the CPU profile, in ms. */
  top: { fn: string; at: string; selfMs: number }[];
  /** Events the driver sent. */
  events: number;
  /** The `collect` expression's value. */
  collected?: unknown;
  /** With `trace`: ms per trace event name (top 20), and Paint events' count and total area in CSS px. */
  trace?: { byName: Record<string, number>; paints: number; paintedArea: number; biggestPaints: string[]; forcedBy: string[] };
}

/** CPU seconds of the renderer processes in a Chrome process group, from ps in the C locale. */
function rendererCpu(pgid: number): number {
  const out = execFileSync('ps', ['-Ao', 'pgid=,time=,command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C' } });
  let total = 0;
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m && Number(m[1]) === pgid && m[3].includes('--type=renderer')) total += parseCpuTime(m[2]);
  }
  return total;
}

type Node = { id: number; callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }; children?: number[] };

/** Self time per function from a CDP profile's samples. */
function selfTimes(profile: { nodes: Node[]; samples?: number[]; timeDeltas?: number[] }, top: number): ProfileResult['top'] {
  const byId = new Map(profile.nodes.map(n => [n.id, n]));
  const self = new Map<string, number>();
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  for (let i = 0; i < samples.length; i++) {
    const node = byId.get(samples[i]);
    if (!node) continue;
    const f = node.callFrame;
    const key = `${f.functionName || '(anonymous)'}\t${f.url ? `${path.basename(f.url)}:${f.lineNumber + 1}:${f.columnNumber + 1}` : ''}`;
    self.set(key, (self.get(key) ?? 0) + (deltas[i + 1] ?? deltas[i] ?? 0) / 1000);
  }
  return [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, ms]) => { const [fn, at] = k.split('\t'); return { fn, at, selfMs: Math.round(ms * 10) / 10 }; });
}

/** Where a trace's time went: total ms per complete event name, and the area Paint events covered. */
type TraceFrame = { functionName?: string; url?: string; lineNumber?: number; columnNumber?: number };
function summarizeTrace(events: { name: string; ph: string; dur?: number; args?: { data?: { clip?: number[]; nodeName?: string }; beginData?: { stackTrace?: TraceFrame[] } } }[]): NonNullable<ProfileResult['trace']> {
  const byName = new Map<string, number>();
  // Style and layout a script forced: who asked (the top JS frames of the stack), by time.
  const forced = new Map<string, number>();
  for (const e of events) {
    const stack = e.args?.beginData?.stackTrace ?? (e.args?.data as { stackTrace?: TraceFrame[] } | undefined)?.stackTrace;
    if ((e.name === 'Layout' || e.name === 'UpdateLayoutTree') && stack?.length) {
      const key = stack.slice(0, 3).map(f => `${f.functionName || '(anon)'}@${path.basename(f.url ?? '')}:${(f.lineNumber ?? 0) + 1}`).join(' < ');
      forced.set(key, (forced.get(key) ?? 0) + (e.dur ?? 0) / 1000);
    }
  }
  let paints = 0, paintedArea = 0;
  const big: { area: number; what: string }[] = [];
  for (const e of events) {
    if (e.ph === 'X' && e.dur) byName.set(e.name, (byName.get(e.name) ?? 0) + e.dur / 1000);
    if (e.name === 'Paint') {
      paints++;
      const c = e.args?.data?.clip;
      if (c && c.length >= 8) {
        const xs = [c[0], c[2], c[4], c[6]], ys = [c[1], c[3], c[5], c[7]];
        const area = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
        paintedArea += area;
        big.push({ area, what: `${e.args?.data?.nodeName ?? '?'} ${Math.round(Math.max(...xs) - Math.min(...xs))}x${Math.round(Math.max(...ys) - Math.min(...ys))}` });
      }
    }
  }
  const counts = new Map<string, number>();
  for (const b of big) counts.set(b.what, (counts.get(b.what) ?? 0) + 1);
  return {
    byName: Object.fromEntries([...byName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, v]) => [k, Math.round(v)])),
    paints, paintedArea: Math.round(paintedArea),
    biggestPaints: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${v}x ${k}`),
    forcedBy: [...forced.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => `${Math.round(v)}ms ${k}`),
  };
}

export async function profile(options: ProfileOptions = {}): Promise<ProfileResult> {
  const working = options.working ?? 6;
  const seconds = options.seconds ?? 10;
  const everyMs = options.everyMs ?? 400;
  const names = Array.from({ length: working }, (_, i) => `Dev${i + 1}`);
  // Finished ones first, working ones last: the last created is the one open in the transcript.
  const agents: SeedAgent[] = [
    { name: 'Rhea', role: 'reviewer', state: 'done', prompt: 'Review the branch.', reply: 'Passed.' },
    { name: 'Bo', engine: 'codex', state: 'done', prompt: 'Look into the flaky check.', reply: 'Fixed it.' },
    ...names.map((name, i) => ({ name, engine: i % 2 ? 'codex' as const : 'claude' as const, state: 'working' as const, prompt: `Work on issue ${i + 1}.`, activity: 'Thinking' })),
  ];
  let built: string | null = null;
  let instance: Instance | null = null;
  let chrome: ChromeHandle | null = null;
  let browser: Browser | null = null;
  let page: Page | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  try {
    const distDir = options.distDir ?? (built = buildWeb());
    instance = await startInstance({ agents }, { distDir });
    // The driver: each working agent cycles a tool call, its result, a reply and a new activity line.
    const steps = options.steps?.length ? options.steps : ['tool', 'result', 'reply', 'activity'] as const;
    const files = ['rust/podcode-core/src/core/turns.rs', 'web/App.tsx', 'shared/types.ts', 'web/panes/Transcript.tsx'];
    let n = 0;
    const live = instance;
    const tick = () => {
      for (const [i, name] of names.entries()) {
        const hooks = live.hooks(name);
        if (!hooks) continue;
        const k = n + i;
        const step = steps[k % steps.length];
        const id = `${name}-call-${Math.floor(k / steps.length)}`;
        const file = files[k % files.length];
        if (step === 'tool') {
          hooks.entry({ id, kind: 'tool', text: '', tool: { name: 'Read', summary: file, status: 'running' } });
          hooks.activity(`Reading ${file}`);
        } else if (step === 'result') {
          hooks.entry({ id: `${name}-call-${Math.floor(k / steps.length)}`, kind: 'tool', text: '', tool: { name: 'Read', summary: `${file} (120 lines)`, status: 'ok', output: 'x\n'.repeat(120) } });
        } else if (step === 'reply') {
          hooks.entry({ id: `${name}-reply-${k}`, kind: 'agent', text: options.reply ?? `Step ${k}: the change in \`${file}\` keeps the order, so the next read can reuse it.` });
        } else {
          hooks.activity(k % 8 < 4 ? 'Thinking' : `Editing ${file}`);
        }
      }
      n++;
    };
    for (let h = 0; h < (options.history ?? 0); h++) tick();
    await live.flush(); // Native provider events are asynchronous (ACH-518).
    chrome = await launchChrome({ chromePath: options.chromePath });
    browser = await connect(chrome.wsUrl);
    page = await browser.newPage();
    await page.viewport(1440, 900, 2);
    await page.goto(instance.loginUrl('/'));
    for (let i = 0; i < 100; i++) {
      if (await page.eval<boolean>(`location.pathname === '/' && Boolean(document.querySelector('#root')?.childElementCount)`).catch(() => false)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
    if (options.css) await page.eval(`(() => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(options.css)}; document.head.append(s); })()`);
    if (options.pageScript) await page.eval(options.pageScript);
    await page.send('Performance.enable');
    await page.send('Profiler.enable');
    await page.send('Profiler.setSamplingInterval', { interval: 500 });
    const metric = async () => Object.fromEntries((await page!.send<{ metrics: { name: string; value: number }[] }>('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
    const before = await metric();
    const rendererStart = rendererCpu(chrome.pid);
    const chromeStart = chrome.cpuSeconds();
    const wallStart = Date.now();
    await page.send('Profiler.start');
    const traceEvents: { name: string; ph: string; dur?: number; args?: { data?: { clip?: number[]; nodeName?: string; layerId?: number } } }[] = [];
    let traced: Promise<void> | null = null;
    if (options.trace) {
      traced = new Promise<void>(resolve => {
        page!.on('Tracing.dataCollected', params => { traceEvents.push(...(params.value as typeof traceEvents)); });
        page!.on('Tracing.tracingComplete', () => resolve());
      });
      await page.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.stack,blink,cc,viz', transferMode: 'ReportEvents' });
    }
    timer = setInterval(tick, everyMs);
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
    clearInterval(timer);
    timer = null;
    if (traced) { await page.send('Tracing.end'); await traced; }
    const { profile: cpu } = await page.send<{ profile: { nodes: Node[]; samples?: number[]; timeDeltas?: number[] } }>('Profiler.stop');
    const wall = (Date.now() - wallStart) / 1000;
    const rendererSeconds = rendererCpu(chrome.pid) - rendererStart;
    const chromeSeconds = chrome.cpuSeconds() - chromeStart;
    const after = await metric();
    const collected = options.collect ? await page.eval(options.collect) : undefined;
    if (options.cpuprofile) fs.writeFileSync(options.cpuprofile, JSON.stringify(cpu));
    const metrics: Record<string, number> = {};
    for (const key of ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'LayoutCount', 'RecalcStyleCount']) {
      const d = (after[key] ?? 0) - (before[key] ?? 0);
      metrics[key] = key.endsWith('Count') ? d : Math.round(d * 1000);
    }
    const pct = (s: number) => Math.round((s / wall) * 1000) / 10;
    return {
      renderer: { seconds: Math.round(rendererSeconds * 100) / 100, percent: pct(rendererSeconds) },
      chrome: { seconds: Math.round(chromeSeconds * 100) / 100, percent: pct(chromeSeconds) },
      metrics, top: selfTimes(cpu, options.top ?? 15), events: n * working,
      ...(collected !== undefined ? { collected } : {}),
      ...(options.trace ? { trace: summarizeTrace(traceEvents) } : {}),
    };
  } finally {
    if (timer) clearInterval(timer);
    await page?.close().catch(() => {});
    browser?.close();
    await chrome?.close();
    await instance?.close().catch(err => console.error('[capture-kit] could not close the instance:', (err as Error).message));
    if (built) fs.rmSync(built, { recursive: true, force: true });
  }
}

// As a script: node scripts/capture-kit/profile.ts [options.json]; prints the result as JSON.
if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] ?? '.')).href) {
  try {
    const file = process.argv[2];
    const result = await profile(file ? JSON.parse(fs.readFileSync(file, 'utf8')) as ProfileOptions : {});
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  } catch (err) {
    console.error(`[capture-kit] ${(err as Error).message}`);
    process.exit(1);
  }
}
