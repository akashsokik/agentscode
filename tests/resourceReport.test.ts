import assert from 'node:assert/strict';
import test from 'node:test';
// @ts-expect-error: a plain .mjs script with no type declarations
import { agentsFrom, classify, formatReport, isPodcodeRoot, parseArgs, parseCpuTime, parsePs, rowLabel, runReport, summarize, toolKind } from '../scripts/resource-report.mjs';

// ACH-218 (part (c) of ACH-177): the on-demand resource report groups the process table into PodCode's
// UI, its server, each engine CLI by agent, and the tools the engines started. Tested on ps output
// shaped like the real desktop app's (the PodCode Helper processes, the engines under the server's
// NodeService, the comms MCP under each engine).

/** The script's shapes, as the tests read them. */
type Proc = { pid: number; ppid: number; cpu: number; rss: number; command: string };
type Row = { label: string; group: string; cpu: number; rssAvg: number; rssPeak: number; count: number; kinds: Record<string, number> };
type Top = { pid: number; label: string; kind: string; cpu: number; rssAvg: number; command: string };

const LUX = '7f1c2a40-0000-4000-8000-00000000a001';
const PIA = '4d248470-b3e6-4188-9af1-1377964b1a1d';
const AGENTS = agentsFrom({ agents: [
  { id: LUX, name: 'Lux', sessionId: '4c8d2a7b-6726-476a-8fe4-9ed12a1969ed' },
  { id: PIA, name: 'Pia', sessionId: 'aaaa0000-0000-0000-0000-000000000000' },
] });
const APP = '/Applications/PodCode.app/Contents';
const HELPER = `${APP}/Frameworks/PodCode Helper.app/Contents/MacOS/PodCode Helper`;
const RENDERER = `${APP}/Frameworks/PodCode Helper (Renderer).app/Contents/MacOS/PodCode Helper (Renderer)`;

/** One ps line: pid, ppid, cumulative CPU time, RSS (KB), command. */
const row = (pid: number, ppid: number, time: string, rssKb: number, command: string) => `${String(pid).padStart(5)} ${String(ppid).padStart(5)} ${time.padStart(9)} ${String(rssKb).padStart(7)} ${command}`;
const before = [
  row(1, 0, '9:00.00', 10_000, '/sbin/launchd'),
  row(26242, 1, '0:16.12', 229_280, `${APP}/MacOS/PodCode`),
  row(26263, 26242, '4:44.20', 112_080, `${HELPER} --type=gpu-process --gpu-recent-crash-count=0`),
  row(26264, 26242, '0:01.57', 60_912, `${HELPER} --type=utility --utility-sub-type=network.mojom.NetworkService --lang=en-GB`),
  row(26725, 26242, '5:24.16', 273_088, `${HELPER} --type=utility --utility-sub-type=node.mojom.NodeService --lang=en-GB`),
  row(26758, 26242, '6:46.42', 686_864, `${RENDERER} --type=renderer --user-data-dir=/Users/demo/Library/Application Support/PodCode`),
  row(41223, 26725, '0:04.44', 442_064, '/Users/demo/.local/bin/claude --output-format stream-json --verbose --resume=4c8d2a7b-6726-476a-8fe4-9ed12a1969ed --allowedTools=mcp__podcode'),
  row(41239, 41223, '0:00.20', 98_368, `${APP}/MacOS/PodCode ${APP}/Resources/app/out/server/comms/mcp.js`),
  row(41300, 41223, '0:00.10', 4_096, '/bin/zsh -c cd /tmp/ach218 && npm test'),
  row(41301, 41300, '0:30.00', 300_000, 'node --import ./tests/isolate.ts --test tests/*.test.ts'),
  row(41299, 26725, '0:00.05', 2_048, 'git status --porcelain'),
  row(21347, 26725, '0:01.34', 32_640, `/Users/demo/.local/bin/orcacode --json --max-steps 400 --yolo --add-dir /Users/demo/.podcode/agents/${PIA}/workspace`),
  row(23793, 21347, '0:00.19', 90_032, `${APP}/MacOS/PodCode ${APP}/Resources/app/out/server/comms/mcp.js`),
  row(50000, 1, '1:00.00', 400_000, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --user-data-dir=/tmp/x'),
].join('\n');
const after = [
  row(1, 0, '9:00.30', 10_000, '/sbin/launchd'),
  row(26242, 1, '0:16.42', 229_280, `${APP}/MacOS/PodCode`),
  row(26263, 26242, '4:47.20', 112_080, `${HELPER} --type=gpu-process --gpu-recent-crash-count=0`),
  row(26264, 26242, '0:01.57', 60_912, `${HELPER} --type=utility --utility-sub-type=network.mojom.NetworkService --lang=en-GB`),
  row(26725, 26242, '5:30.16', 300_000, `${HELPER} --type=utility --utility-sub-type=node.mojom.NodeService --lang=en-GB`),
  row(26758, 26242, '6:55.42', 700_000, `${RENDERER} --type=renderer --user-data-dir=/Users/demo/Library/Application Support/PodCode`),
  row(41223, 26725, '0:05.94', 442_064, '/Users/demo/.local/bin/claude --output-format stream-json --verbose --resume=4c8d2a7b-6726-476a-8fe4-9ed12a1969ed --allowedTools=mcp__podcode'),
  row(41239, 41223, '0:00.20', 98_368, `${APP}/MacOS/PodCode ${APP}/Resources/app/out/server/comms/mcp.js`),
  row(41300, 41223, '0:00.10', 4_096, '/bin/zsh -c cd /tmp/ach218 && npm test'),
  row(41301, 41300, '0:42.00', 500_000, 'node --import ./tests/isolate.ts --test tests/*.test.ts'),
  // Started during the window: counts from its first sample.
  row(41302, 41300, '0:00.50', 80_000, 'node /tmp/ach218/node_modules/.bin/vite build --outDir out/dist'),
  row(21347, 26725, '0:01.94', 32_640, `/Users/demo/.local/bin/orcacode --json --max-steps 400 --yolo --add-dir /Users/demo/.podcode/agents/${PIA}/workspace`),
  row(23793, 21347, '0:00.19', 90_032, `${APP}/MacOS/PodCode ${APP}/Resources/app/out/server/comms/mcp.js`),
  row(50000, 1, '1:15.00', 400_000, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --user-data-dir=/tmp/x'),
].join('\n');
const T0 = Date.UTC(2026, 11, 4, 13, 0);
const SAMPLES = [{ at: T0, procs: parsePs(before) }, { at: T0 + 30_000, procs: parsePs(after) }];

test('ps lines and CPU times parse, with spaces in .app paths kept in the command', () => {
  assert.equal(parseCpuTime('0:05.86'), 5.86);
  assert.equal(parseCpuTime('4:44.20'), 284.2);
  assert.equal(parseCpuTime('01:02:03'), 3723);
  assert.equal(parseCpuTime('1-02:03:04'), 93_784);
  assert.equal(parseCpuTime('junk'), 0);
  const procs = parsePs(before);
  assert.equal(procs.length, 14);
  assert.deepEqual(procs.find((p: Proc) => p.pid === 26758), { pid: 26758, ppid: 26242, cpu: 406.42, rss: 686_864, command: `${RENDERER} --type=renderer --user-data-dir=/Users/demo/Library/Application Support/PodCode` });
});

test('grouping: the UI, the server, each engine by its agent, and the tools under each engine', () => {
  const places = classify(SAMPLES[1].procs, AGENTS);
  const at = (pid: number) => places.get(pid)!;
  assert.deepEqual([26242, 26263, 26264, 26758].map(pid => [at(pid).group, at(pid).kind]), [['ui', 'main'], ['ui', 'gpu'], ['ui', 'helper'], ['ui', 'renderer']]);
  assert.deepEqual([at(26725).group, at(26725).kind], ['server', 'server']);
  // Claude by its resumed session, OrcaCode by its agent's home in --add-dir.
  assert.deepEqual([at(41223).group, at(41223).engine, at(41223).agentName], ['engine', 'claude', 'Lux']);
  assert.deepEqual([at(21347).group, at(21347).engine, at(21347).agentName], ['engine', 'orcacode', 'Pia']);
  // What an engine started is its agent's tools, by kind, however deep.
  assert.deepEqual([41239, 41300, 41301, 41302].map(pid => [at(pid).group, at(pid).kind, at(pid).agentName]), [['tools', 'mcp', 'Lux'], ['tools', 'shell', 'Lux'], ['tools', 'tests', 'Lux'], ['tools', 'build', 'Lux']]);
  assert.deepEqual([at(23793).group, at(23793).kind, at(23793).agentName], ['tools', 'mcp', 'Pia']);
  // The comms MCP runs as the PodCode binary too: it is no second root.
  assert.equal(isPodcodeRoot(`${APP}/MacOS/PodCode ${APP}/Resources/app/out/server/comms/mcp.js`), false);
  // Outside PodCode: launchd, a browser started detached.
  assert.deepEqual([at(1).group, at(50000).group], ['outside', 'outside']);
  assert.equal(rowLabel(at(41223)), 'Claude Code · Lux');
  assert.equal(rowLabel(at(41301)), 'Tools · Lux');
});

test('a dev server is the root and the server; an engine with no known agent is named by engine; --pid picks the root', () => {
  const dev = parsePs([
    row(700, 1, '0:10.00', 100_000, 'node --watch --experimental-strip-types server/index.ts'),
    row(701, 700, '0:01.00', 50_000, '/opt/homebrew/bin/codex exec --json'),
    row(702, 701, '0:00.10', 4_000, 'bash -lc npx tsc --noEmit'),
    row(704, 702, '0:03.00', 90_000, 'node /repo/node_modules/.bin/tsc --noEmit'),
    row(703, 700, '0:00.10', 4_000, '/bin/zsh -l'),
  ].join('\n'));
  const places = classify(dev);
  // The shell that wraps tsc is a shell; tsc itself is the build.
  assert.deepEqual([places.get(700)!.group, places.get(701)!.engine, places.get(702)!.kind, places.get(704)!.kind, places.get(703)!.kind], ['server', 'codex', 'shell', 'build', 'terminal']);
  assert.equal(rowLabel(places.get(701)!), 'Codex');
  assert.equal(rowLabel(places.get(702)!), 'Tools · Codex');
  // An explicit root: only its tree is PodCode's.
  const forced = classify(SAMPLES[0].procs, AGENTS, 21347);
  assert.equal(forced.get(21347)!.group, 'engine');
  assert.equal(forced.get(26725)!.group, 'outside');
  assert.equal(toolKind('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless'), 'browser');
  // The per-file processes node's test runner starts are the test run too.
  assert.equal(toolKind('/opt/homebrew/bin/node --test-concurrency=0 --heap-prof-interval=524288 --test-isolation=process --test-timeout=0'), 'tests');
  assert.equal(toolKind('node --max-old-space-size=4096 server.js'), 'other');
});

test('the report: CPU from the window\'s CPU time, memory average and peak, rows in order, and the top offenders', () => {
  const report = summarize(SAMPLES, { agents: AGENTS, top: 3 });
  assert.equal(report.seconds, 30);
  const byLabel: Record<string, Row> = Object.fromEntries(report.rows.map((r: Row) => [r.label, r]));
  // UI: main 0.3 s + GPU 3 s + network 0 + renderer 9 s over 30 s.
  assert.equal(byLabel.UI.cpu.toFixed(1), '41.0');
  assert.deepEqual(byLabel.UI.kinds, { main: 1, gpu: 1, helper: 1, renderer: 1 });
  // Server: 6 s, and git, which ended during the window, counts from what it was seen using.
  assert.equal(byLabel.Server.cpu.toFixed(1), '20.0');
  assert.deepEqual(byLabel.Server.kinds, { server: 1, child: 1 });
  assert.equal(byLabel['Claude Code · Lux'].cpu.toFixed(1), '5.0');
  assert.equal(byLabel['OrcaCode · Pia'].cpu.toFixed(1), '2.0');
  // Lux's tools: the test run's 12 s; vite started late, so 0 from its one sample.
  assert.equal(byLabel['Tools · Lux'].cpu.toFixed(1), '40.0');
  assert.deepEqual(byLabel['Tools · Lux'].kinds, { mcp: 1, shell: 1, tests: 1, build: 1 });
  // Memory: the renderer averages its two samples and peaks at the higher one.
  assert.equal(Math.round(byLabel.UI.rssPeak), Math.round((229_280 + 112_080 + 60_912 + 700_000) / 1024));
  assert.equal(byLabel['Outside PodCode'].count, 2);
  assert.deepEqual(report.rows.map((r: Row) => r.group), ['ui', 'server', 'engine', 'engine', 'tools', 'tools', 'outside']);
  assert.equal(report.total.cpu.toFixed(1), '108.0', 'everything but the outside rows');
  assert.deepEqual(report.top.map((p: Top) => [p.pid, p.kind, Math.round(p.cpu)]), [[41301, 'tests', 40], [26758, 'renderer', 30], [26725, 'server', 20]]);
  const text = formatReport(report);
  assert.match(text, /^PodCode resource report: 30 s, 2 samples, from 2026-12-04T13:00:00\.000Z\n/);
  assert.match(text, /\nEngines\n {2}Claude Code · Lux +5\.0%/);
  assert.match(text, /\nTools the engines started\n {2}Tools · Lux +40\.0% .* 4 processes \(mcp 1, shell 1, tests 1, build 1\)/);
  assert.match(text, /\nOutside PodCode +\d+\.\d%.*\(2 processes, not broken down\)/);
  assert.match(text, /\nTop 3 by CPU:\n +41301 +40\.0% .*Tools · Lux \(tests\).*node --import/);
  assert.throws(() => summarize(SAMPLES.slice(0, 1)), /Two samples/);
});

test('sampling: every interval until the time is up, with ps, sleep and the clock stood in; options checked', async () => {
  let clock = T0;
  const reads: number[] = [];
  const report = await runReport({ seconds: 30, interval: 10, top: 5 }, {
    ps: async () => { reads.push(clock); return reads.length === 1 ? before : after; },
    sleep: async (ms: number) => { clock += ms; },
    now: () => clock,
    agents: AGENTS,
  });
  assert.deepEqual(reads.map(t => (t - T0) / 1000), [0, 10, 20, 30]);
  assert.equal(report.samples, 4);
  assert.equal(report.seconds, 30);
  assert.deepEqual(parseArgs([]), { seconds: 30, interval: 5, top: 10, json: false, rootPid: undefined });
  assert.deepEqual(parseArgs(['--seconds', '10', '--interval', '20', '--top', '3', '--json', '--pid', '42']), { seconds: 10, interval: 10, top: 3, json: true, rootPid: 42 });
  assert.throws(() => parseArgs(['--seconds', '0']), /positive number/);
  assert.throws(() => parseArgs(['--watch']), /Unknown option/);
});
