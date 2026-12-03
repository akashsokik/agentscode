// ACH-185: map a saved CPU profile onto the matching Vite sourcemaps.
// node docs/perf/ACH-185/map-profile.mjs <profile.cpuprofile> <built-dist>
import fs from 'node:fs';
import path from 'node:path';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';

const [file, dist] = process.argv.slice(2);
if (!file || !dist) throw new Error('Pass a CPU profile and the exact matching sourcemapped bundle.');
const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
const nodes = new Map(profile.nodes.map(node => [node.id, node]));
const maps = new Map(), sources = new Map(), functions = new Map();
let totalUs = 0;
for (let i = 0; i < profile.samples.length; i++) {
  const us = profile.timeDeltas[i] ?? 0;
  totalUs += us;
  const frame = nodes.get(profile.samples[i]).callFrame;
  const name = path.basename(frame.url || '');
  let original;
  if (name.endsWith('.js')) {
    const file = path.join(dist, 'assets', name + '.map');
    let map = maps.get(name);
    if (!map && fs.existsSync(file)) { map = new TraceMap(JSON.parse(fs.readFileSync(file, 'utf8'))); maps.set(name, map); }
    if (map) original = originalPositionFor(map, { line: frame.lineNumber + 1, column: frame.columnNumber });
  }
  const source = original?.source || frame.url || frame.functionName;
  const fn = `${original?.name || frame.functionName || '(anonymous)'} @ ${source}:${original?.line || frame.lineNumber + 1}`;
  sources.set(source, (sources.get(source) ?? 0) + us);
  functions.set(fn, (functions.get(fn) ?? 0) + us);
}
const ranked = map => [...map].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([name, us]) => ({ name, pctSamples: Number((100 * us / totalUs).toFixed(2)) }));
console.log(JSON.stringify({ totalUs, sources: ranked(sources), functions: ranked(functions) }, null, 2));
