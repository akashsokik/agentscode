#!/usr/bin/env node
// The TypeScript oracle for the Rust usage parsers (ACH-304): server/usage.ts's own parsers run on
// each input below, and their answers (the windows, or the error's message and `unavailable`) go to
// cases.json for src/usage_tests.rs to replay. Inputs are the shapes each engine sends and the edges
// the parsers handle; nothing here is a real account's data.
//
//   node rust/podcode-core/testdata/usage/oracle.mjs     rewrites cases.json beside this file
import fs from 'node:fs';
import path from 'node:path';
import { parseAntigravityQuotaText, parseAntigravityUsage, parseClaudeUsage, parseCodexLimits, timestampMs, UsageError } from '../../../../server/usage.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const NOW = 1796400000000;

const run = fn => {
  try {
    return { windows: fn() };
  } catch (err) {
    if (err instanceof UsageError) return { error: { message: err.message, unavailable: err.unavailable } };
    return { thrown: String(err) };
  }
};

const codex = [
  { rateLimits: { primary: { usedPercent: 7, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 33, windowDurationMins: 10080 } } },
  { rateLimits: { primary: { used_percent: 12.5, window_duration_mins: 301, resets_at: '1800000000' }, secondary: { used_percentage: 101, window_duration_mins: 10079, resets_at: 1800000000123 } } },
  { primary: { usedPercent: 4 }, secondary: { usedPercent: 9 } },
  { rateLimits: { primary: { usedPercent: 4, windowDurationMins: 10080 }, secondary: { usedPercent: 9 } } },
  { rateLimits: { primary: { usedPercent: 4, windowDurationMins: 43200 }, secondary: { usedPercent: -3, windowDurationMins: 43199 } } },
  { rateLimits: { limitId: 'codex', primary: { usedPercent: 1, windowDurationMins: 300 } }, rateLimitsByLimitId: { codex: { primary: { usedPercent: 99 } }, 'gpt-x': { limitName: ' GPT X ', primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: '2026-12-05T19:00:00Z' } }, other: { secondary: { usedPercent: 60, windowDurationMins: 10080 } }, bad: 5 } },
  { rateLimits: { primary: { usedPercent: 'x' } } },
  null,
  [1, 2],
  { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 60, resetsAt: '2026-12-05T19:00:00.250+02:00' } } },
];

const claude = [
  { five_hour: { utilization: 42, resets_at: '2026-12-05T20:00:00.000Z' }, seven_day: { utilization: 13.37, resets_at: '2026-12-09T00:00:00+00:00' } },
  { five_hour: { utilization: 1 }, seven_day: { used_percentage: 2 }, seven_day_opus: { utilization: 3 }, seven_day_sonnet: { usedPercent: 120 } },
  { five_hour: { utilization: 1 }, limits: [{ percent: 30, group: 'weekly_scoped', scope: { model: { display_name: ' Opus 5 ', id: 'opus-5' } }, resets_at: 1800000000 }, { percent: 20, group: 'session', scope: { model: { id: 'haiku' } } }, { percent: 10, scope: { surface: 'web' } }, { percent: 'x' }, { percent: 15, group: 'five_hour' }, { percent: 16 }] },
  { five_hour: { utilization: 1 }, seven_day_opus: { utilization: 5 }, limits: [{ percent: 99, group: 'weekly', scope: { model: { display_name: 'opus' } } }] },
  { seven_day_opus: { utilization: 3 } },
  {},
  'nope',
  { five_hour: { utilization: 1, resetsAt: 1800000000 }, seven_day: null },
];

const agy = [
  { status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini models', buckets: [{ window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-09T00:00:00Z' }] }] } } },
  { data: { groups: [{ name: 'Gemini models', buckets: [{ window: 'weekly', remaining_fraction: 0.1 }, { window: 'WEEKLY', used_fraction: 0.5 }] }, { name: ' Claude Model ', buckets: [{ window: 'daily', remaining_percent: 30, resetTime: 1800000000 }, { window: 120, usedPercent: 5 }, { window_minutes: 59.6, utilization: 7 }] }] } },
  { groups: [{ name: 'Only', buckets: [{ id: 'weekly-limit', usedFraction: 0.333 }, { name: 'Five-hour cap', remainingFraction: 0.2 }, { name: 'monthly', used_percentage: 10 }, { name: 'mystery', usedPercent: 1 }, { window: '1d' }, 'x'] }] },
  { status: 'ERROR', error: 'Not signed in' },
  { status: 'ERROR', message: 'something else' },
  { status: 'SUCCESS', groups: [] },
  5,
  { groups: [{ buckets: [{ window: 'hour', remaining_fraction: 1.2 }, { window: 'thirty_day', remaining_fraction: -0.1, resets_at: '1800000000.5' }] }] },
];

const quota = [
  '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 121h28m15s.',
  'Quota reached. resets in 2d 3h',
  'QUOTA REACHED, Reset in 45 s',
  'quota reached',
  'quota exceeded. Resets in 1h',
  '',
];

const stamps = [1800000000, 1800000000123, '1800000000', ' 1800000000.4 ', '2026-12-05T19:00:00Z', '2026-12-05T19:00:00.123Z', '2026-12-05T21:00:00+02:00', '2026-12-05', 0, -5, 'nope', null, 1e10, 10000000001, Number.NaN, '12abc'];

const cases = {
  codex: codex.map(input => ({ input, ...run(() => parseCodexLimits(input)) })),
  claude: claude.map(input => ({ input, ...run(() => parseClaudeUsage(input)) })),
  agy: agy.map(input => ({ input, ...run(() => parseAntigravityUsage(input)) })),
  quota: quota.map(input => ({ input, now: NOW, window: parseAntigravityQuotaText(input, NOW) })),
  timestamps: stamps.map(input => ({ input: Number.isNaN(input) ? 'NaN' : input, ms: timestampMs(input) ?? null })),
};
fs.writeFileSync(path.join(here, 'cases.json'), `${JSON.stringify(cases, null, 1)}\n`);
const total = Object.values(cases).reduce((n, list) => n + list.length, 0);
console.log(`${total} cases -> cases.json`);
