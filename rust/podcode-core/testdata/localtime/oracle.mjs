#!/usr/bin/env node
// ACH-341 (R11-3): what JavaScript's Date says about local time, for rust/podcode-core/src/localtime.rs.
// For each zone the acceptance names, a node child with TZ set to it reports, around every DST
// transition from 2025 to 2027 (found by search, not typed in) and at a few fixed instants:
//   - an instant's local fields, -getTimezoneOffset(), getDay(), the two day keys and the minute of
//     the day (superAgent.ts's localDay, manager.ts's localDay, shared/superAgent.ts's quiet-hours minute);
//   - a local wall time's instant, new Date(y, m - 1, d, h, min).getTime() (superAgent.ts's routineDue),
//     every 15 minutes from two hours before each transition to two hours after: gaps and overlaps.
//   node rust/podcode-core/testdata/localtime/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/localtime/oracle.mjs --check   fails if it is stale (npm test)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const ZONES = ['Europe/Berlin', 'America/New_York', 'Asia/Kolkata', 'Pacific/Chatham', 'Australia/Lord_Howe'];

// Runs in a child, with TZ set to the zone.
const CHILD = `
const two = n => String(n).padStart(2, '0');
const fields = at => {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate(), h = d.getHours(), min = d.getMinutes();
  return {
    offset: -d.getTimezoneOffset(), year: y, month: m, day, hour: h, minute: min, second: d.getSeconds(), ms: d.getMilliseconds(), weekday: d.getDay(),
    dayKey: \`\${y}-\${m}-\${day}\`, dateKey: \`\${y}-\${two(m)}-\${two(day)}\`, minuteOfDay: h * 60 + min,
  };
};
const offset = at => -new Date(at).getTimezoneOffset();
// Every change of offset from 2025 to 2027, to the millisecond.
const transitions = [];
for (let t = Date.UTC(2025, 0, 1); t < Date.UTC(2028, 0, 1); t += 3_600_000) {
  if (offset(t) === offset(t + 3_600_000)) continue;
  let lo = t, hi = t + 3_600_000;
  while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (offset(mid) === offset(t)) lo = mid; else hi = mid; }
  transitions.push(hi);
}
const at = new Set([0, -1, 1.7, -1.5, 946_684_800_000, 1_796_512_824_582, 2_147_483_647_000, 4_102_444_800_000]);
for (const t of transitions) for (const d of [-3_600_000, -60_000, -1, 0, 1, 60_000, 1_800_000, 3_600_000]) at.add(t + d);
const instants = [...at].sort((a, b) => a - b).map(a => ({ at: a, local: fields(a) }));
// Wall times: the local clock from two hours before each transition to two hours after, every 15
// minutes, as plain calendar arithmetic (Date.UTC only does the counting), and a fixed day for zones without.
const walls = [];
const starts = transitions.length ? transitions.map(t => { const f = fields(t - 7_200_000); return Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute - (f.minute % 15)); }) : [Date.UTC(2026, 2, 29, 0, 0)];
for (const start of starts) {
  for (let k = 0; k <= 16; k++) {
    const w = new Date(start + k * 900_000);
    const wall = [w.getUTCFullYear(), w.getUTCMonth() + 1, w.getUTCDate(), w.getUTCHours(), w.getUTCMinutes()];
    walls.push({ wall, at: new Date(wall[0], wall[1] - 1, wall[2], wall[3], wall[4]).getTime() });
  }
  const s = new Date(start);
  for (const [h, min] of [[0, 0], [9, 0], [23, 59]]) {
    const wall = [s.getUTCFullYear(), s.getUTCMonth() + 1, s.getUTCDate(), h, min];
    walls.push({ wall, at: new Date(wall[0], wall[1] - 1, wall[2], h, min).getTime() });
  }
}
process.stdout.write(JSON.stringify({ zone: process.env.TZ, transitions, instants, walls }));
`;

const cases = ZONES.map(zone => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], { env: { ...process.env, TZ: zone }, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`${zone}: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  if (out.zone !== zone) throw new Error(`${zone}: the child ran in ${out.zone}`);
  return out;
});

const text = `${JSON.stringify(cases, null, 1)}\n`;
const file = path.join(here, 'cases.json');
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error('rust/podcode-core/testdata/localtime/cases.json is stale; run node rust/podcode-core/testdata/localtime/oracle.mjs');
    process.exit(1);
  }
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${cases.map(c => `${c.zone}: ${c.transitions.length} transitions, ${c.instants.length} instants, ${c.walls.length} walls`).join('; ')}`);
}
