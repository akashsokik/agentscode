import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { chipLabel, countdown, duration, fullWindow, limitName, limitPlaceholder, modelMatches, resetLabel, tightest, untilLabel, updatedLabel, usageTone, windowLabel, windowsFor } from '../web/usageFormat.ts';

const now = Date.parse('2026-11-07T09:00:00Z');
const min = 60_000;

test('reset countdowns match the footer', () => {
  assert.equal(duration(0), 'now');
  assert.equal(duration(-5), 'now');
  assert.equal(duration(59_999), '0m');
  assert.equal(duration(12 * min), '12m');
  assert.equal(duration(60 * min), '1h');
  assert.equal(duration(185 * min), '3h 5m');
  assert.equal(duration(24 * 60 * min), '1d');
  assert.equal(duration((4 * 24 + 2) * 60 * min + 30 * min), '4d 2h');
});

test('windows are named by their length', () => {
  assert.deepEqual([300, 1_440, 10_080, 43_200, 120, 45].map(windowLabel), ['5h', '1d', 'wk', 'mo', '2h', '45m']);
  assert.deepEqual([300, 10_080, 43_200].map(m => limitName(m)), ['5-hour limit', 'Weekly limit', 'Monthly limit']);
});

test('the chip reads each window and its countdown; the card its reset', () => {
  const windows = [
    { usedPercent: 12.4, minutes: 300, resetsAt: now + 185 * min },
    { usedPercent: 41.6, minutes: 10_080 },
  ];
  assert.equal(chipLabel(windows, now), '12% 3h 5m · 42% wk');
  assert.equal(countdown(windows[1], now), 'wk');
  assert.equal(resetLabel(windows[0], now), 'Resets in 3h 5m');
  assert.equal(resetLabel({ ...windows[0], resetsAt: now - 1 }, now), 'Resets now');
  assert.equal(resetLabel(windows[1], now), 'wk window');
  assert.equal(tightest(windows), windows[1]);
  assert.equal(tightest([]), undefined);
});

test('tones and the updated line', () => {
  assert.deepEqual([10, 80, 89.9, 90, 100].map(usageTone), ['quiet', 'warning', 'warning', 'danger', 'danger']);
  assert.equal(updatedLabel(now - 20_000, now), 'Updated just now');
  assert.equal(updatedLabel(now - 4 * min, now), 'Updated 4m ago');
  assert.equal(updatedLabel(undefined, now), 'Not read yet');
});

test("a model's own limit applies to agents on that model only, one way", () => {
  assert.equal(modelMatches('Fable', ['claude-fable-5-1', 'Fable 5.1']), true);
  assert.equal(modelMatches('Opus', ['Opus 5.5']), true);
  assert.equal(modelMatches('Opus', ['Sonnet 5.5', 'claude-sonnet-5-5']), false);
  assert.equal(modelMatches('GPT-5.3-Codex-Spark', ['gpt-5.3-codex-spark']), true);
  assert.equal(modelMatches('GPT-5.3-Codex-Spark', ['gpt-5.3-codex']), false, 'the plain model does not count against the Spark limit');
  assert.equal(modelMatches('ab', ['ab-model']), false, 'too short a name to trust');
  const windows = [
    { usedPercent: 13, minutes: 10_080 },
    { usedPercent: 40, minutes: 10_080, model: 'Opus' },
    { usedPercent: 2, minutes: 10_080, model: 'Fable' },
  ];
  assert.deepEqual(windowsFor(windows, ['Fable 5.1']).map(w => w.model), [undefined, 'Fable']);
  assert.deepEqual(windowsFor(windows, ['Sonnet 5.5']).map(w => w.model), [undefined]);
  assert.equal(chipLabel(windowsFor(windows, ['Opus 5.5']), now), '13% wk · Opus 40% wk');
  assert.equal(limitName(10_080, 'Fable'), 'Fable weekly limit');
  assert.equal(modelMatches('Gemini', ['gemini-4-hydrogen', 'Gemini 4 Hydrogen']), true);
});

// ACH-183 (look approved in ACH-D184, wording 3): the composer's placeholder while the agent's engine
// is at a usage limit. Times are local, built with local dates so the tests hold in any timezone.
const local = (d: number, h: number, m: number) => new Date(2026, 11, d, h, m).getTime();
const NOW = local(4, 9, 30); // Fri 4 Dec 2026, 09:30
const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('the placeholder at a limit reads as the approved shot, and names the window and its reset', () => {
  const weekly = { usedPercent: 100, minutes: 10_080, resetsAt: local(8, 21, 28) };
  assert.equal(limitPlaceholder('antigravity', [weekly], NOW, 'Vic'), "Antigravity's weekly limit is used up until Tue 8 Dec 21:28, so a message to Vic would fail. Switch engine from the model picker.");
  // A reset later today shows only the time; a five-hour window by its name.
  assert.equal(limitPlaceholder('claude', [{ usedPercent: 100, minutes: 300, resetsAt: local(4, 14, 5) }], NOW, 'Ada'), "Claude Code's 5-hour limit is used up until 14:05, so a message to Ada would fail. Switch engine from the model picker.");
  // A model's own limit keeps the model's name.
  assert.equal(limitPlaceholder('claude', [{ usedPercent: 100, minutes: 10_080, resetsAt: local(7, 8, 0), model: 'Fable' }], NOW, 'Ada'), "Claude Code's Fable weekly limit is used up until Mon 7 Dec 08:00, so a message to Ada would fail. Switch engine from the model picker.");
  // No reset time known: no date.
  assert.equal(limitPlaceholder('codex', [{ usedPercent: 100, minutes: 10_080 }], NOW, 'Bo'), "Codex's weekly limit is used up, so a message to Bo would fail. Switch engine from the model picker.");
});

test('the placeholder goes back once no window is at 100%, or the full one has reset', () => {
  assert.equal(limitPlaceholder('antigravity', [], NOW, 'Vic'), null);
  assert.equal(limitPlaceholder('antigravity', [{ usedPercent: 99.6, minutes: 10_080, resetsAt: local(8, 21, 28) }], NOW, 'Vic'), null, 'under 100%, even if the chip rounds it to 100%');
  assert.equal(limitPlaceholder('antigravity', [{ usedPercent: 100, minutes: 300, resetsAt: local(4, 9, 0) }], NOW, 'Vic'), null, 'its reset has passed: the reading is old');
});

test('with several windows full, the one that holds the agent longest is named', () => {
  const fiveHour = { usedPercent: 100, minutes: 300, resetsAt: local(4, 11, 0) };
  const weekly = { usedPercent: 100, minutes: 10_080, resetsAt: local(8, 21, 28) };
  const open = { usedPercent: 100, minutes: 43_200 };
  assert.equal(fullWindow([fiveHour, weekly], NOW), weekly);
  assert.equal(fullWindow([weekly, fiveHour, { usedPercent: 40, minutes: 1_440, resetsAt: local(9, 0, 0) }], NOW), weekly);
  assert.equal(fullWindow([fiveHour, open, weekly], NOW), open, 'one with no reset time holds it indefinitely');
  assert.equal(untilLabel(local(5, 0, 5), NOW), 'Sat 5 Dec 00:05');
  assert.equal(untilLabel(local(4, 23, 59), NOW), '23:59');
});

test('the composer shows it as its placeholder, from the reading the footer keeps in the store; sending stays as it was', () => {
  const composer = read('../web/panes/Composer.tsx');
  assert.match(composer, /const usage = useApp\(s => s\.usage\[usageKey\(machine\?\.id, agent\.engine\)\]\?\.usage\);/);
  assert.match(composer, /const atLimit = usage \? limitPlaceholder\(agent\.engine, windowsFor\(usage\.windows, \[agent\.model, label === 'Default' \? '' : label\]\.filter\(Boolean\)\), Date\.now\(\), agent\.name\) : null;/);
  assert.match(composer, /placeholder=\{atLimit \?\? \(busy \? `Queue a message for \$\{agent\.name\}…` : `Ask \$\{agent\.name\}… @ for files, \/ for commands`\)\}/);
  assert.doesNotMatch(composer, /atLimit[^\n]*disabled|disabled=\{[^}]*atLimit/, 'sending is not blocked');
  const footer = read('../web/ui/UsageFooter.tsx');
  assert.match(footer, /const readings = useApp\(s => s\.usage\);/);
  assert.match(footer, /setUsageReading\(key, \(\) => \(\{ usage, fetching: false \}\)\)/);
  assert.doesNotMatch(footer, /useState<Partial<Record<string, Reading>>>/, 'no second copy in local state');
  assert.match(footer, /const POLL_MS = 60_000;/, 'its own poll is as it was');
  const store = read('../web/store.ts');
  assert.match(store, /usage: Record<string, UsageReading>;/);
  assert.match(store, /toasts: \[\], usage: \{\} \};/);
});
