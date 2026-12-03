import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { Agent, EngineInfo, EngineKind, Entry } from '../shared/types.ts';
import { engineTabs, midTurnNote, pickChange, switchNote, type EngineTab, type ModelRow } from '../web/composer/modelMenu.ts';
import { groupTurns, visibleSections } from '../web/turns.ts';

// ACH-154 slice 3 (ACH-157, ACH-D172): the model picker's rail lists every engine; another engine's
// model switches the agent (ACH-155's PATCH engine); what cannot be picked says why; the transcript
// keeps one conversation across a switch, with one quiet line for it.

const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const info = (over: Partial<EngineInfo> = {}): EngineInfo => ({ available: true, path: '/usr/local/bin/x', version: '9.9.9', ...over });
const ALL: Record<EngineKind, EngineInfo> = { claude: info(), codex: info(), orcacode: info({ addDir: true }), antigravity: info() };
const ana = { engine: 'claude' as EngineKind, role: 'dev' as Agent['role'], name: 'Ana', projectIds: ['p1'], status: 'idle' as Agent['status'] };
const row = (value: string): ModelRow => (value ? { kind: 'model', model: { value, label: value, description: '', efforts: [] } } : { kind: 'default', label: 'Default', hint: 'gpt-6' });
const tabOf = (tabs: EngineTab[], engine: EngineKind) => tabs.find(t => t.engine === engine)!;

test('the rail lists every engine in order, the agent\'s own marked current, and says why one cannot be picked', () => {
  const tabs = engineTabs(ana, ALL);
  assert.deepEqual(tabs.map(t => [t.engine, t.label, t.current]), [['claude', 'Claude Code', true], ['codex', 'Codex', false], ['orcacode', 'OrcaCode', false], ['antigravity', 'Antigravity', false]]);
  assert.ok(tabs.every(t => t.refusal === null), 'all usable');
  // Not installed: the demo's line.
  const missing = engineTabs(ana, { ...ALL, antigravity: info({ available: false, path: null, version: null }) });
  assert.equal(tabOf(missing, 'antigravity').refusal, 'Antigravity is not installed, so Ana cannot switch to it. Install it, then its models show here.');
  // Not usable: the server's own reason (engineProblem), then that it cannot switch until then.
  const old = engineTabs(ana, { ...ALL, orcacode: info({ version: '0.0.1' }) });
  assert.match(tabOf(old, 'orcacode').refusal ?? '', /^OrcaCode .* or newer is needed \(found 0\.0\.1\)\..* Until then, Ana cannot switch to it\.$/);
  // An all-projects agent needs OrcaCode's --add-dir, as the server checks.
  const wide = engineTabs({ ...ana, projectIds: null }, { ...ALL, orcacode: info({ addDir: false }) });
  assert.ok(tabOf(wide, 'orcacode').refusal, 'refused without --add-dir');
  // The SuperAgent never runs on Antigravity.
  assert.equal(tabOf(engineTabs({ ...ana, role: 'super' }, ALL), 'antigravity').refusal, 'The SuperAgent cannot run on Antigravity.');
  // A machine that has not reported its engines yet: nothing is called missing; the server checks on pick.
  assert.ok(engineTabs(ana, undefined).every(t => t.refusal === null));
  assert.ok(engineTabs(ana, { claude: info() }).every(t => t.refusal === null));
  // The current engine is never refused, whatever the record says.
  assert.equal(tabOf(engineTabs({ ...ana, engine: 'antigravity' }, { ...ALL, antigravity: info({ available: false }) }), 'antigravity').refusal, null);
});

test('a paired machine\'s SuperAgent: every other engine refused (its machine takes only model, effort and tier from here); its own still changes the model', () => {
  const remote = { ...ana, role: 'super' as Agent['role'], machine: { id: 'mach_1a2b3c4d', name: 'Mac-mini.local' } };
  const tabs = engineTabs(remote, ALL);
  assert.equal(tabOf(tabs, 'claude').refusal, null, 'its own engine');
  for (const engine of ['codex', 'orcacode', 'antigravity'] as const) assert.equal(tabOf(tabs, engine).refusal, 'The SuperAgent\'s engine cannot be changed from another machine.', engine);
  assert.deepEqual(pickChange(remote, tabOf(tabs, 'claude'), row('sonnet')), { model: 'sonnet' });
  assert.equal(pickChange(remote, tabOf(tabs, 'codex'), row('gpt-6')), null, 'no engine change sent (the remote PATCH would be 403 super-not-allowed)');
  // Not for a local SuperAgent, nor for a paired machine's other agents (their engine may change).
  assert.equal(tabOf(engineTabs({ ...ana, role: 'super' }, ALL), 'codex').refusal, null);
  assert.equal(tabOf(engineTabs({ ...ana, machine: remote.machine }, ALL), 'codex').refusal, null);
});

test('picking: the own engine\'s model changes the model; another engine\'s switches to it; nothing when it cannot be picked', () => {
  const tabs = engineTabs(ana, { ...ALL, antigravity: info({ available: false }) });
  assert.deepEqual(pickChange(ana, tabOf(tabs, 'claude'), row('opus')), { model: 'opus' }, 'as before');
  assert.deepEqual(pickChange(ana, tabOf(tabs, 'codex'), row('gpt-6')), { engine: 'codex', model: 'gpt-6' }, 'the switch (PATCH engine, ACH-155)');
  assert.deepEqual(pickChange(ana, tabOf(tabs, 'codex'), row('')), { engine: 'codex', model: '' }, 'its Default');
  assert.equal(pickChange(ana, tabOf(tabs, 'antigravity'), row('gemini')), null, 'not installed');
  // Mid-turn, the server refuses a switch (409), so the picker sends none; its own models still change.
  for (const status of ['working', 'waiting'] as const) {
    assert.equal(pickChange({ ...ana, status }, tabOf(tabs, 'codex'), row('gpt-6')), null, status);
    assert.deepEqual(pickChange({ ...ana, status }, tabOf(tabs, 'claude'), row('sonnet')), { model: 'sonnet' });
  }
});

test('the refusal and switch lines, as plain text', () => {
  assert.equal(switchNote('Ana', 'codex'), 'Picking one switches Ana to Codex from the next turn, in a new session that starts from a summary of this one. Its name, memory, issues and channels stay.');
  assert.equal(midTurnNote('Ana'), 'Ana is working. Another engine\'s model can be picked once this turn ends.');
});

test('the flyout\'s rail is the engines (EngineIcon), the list is labelled with its engine, and a pick goes through pickChange', () => {
  const picker = read('../web/composer/ModelPicker.tsx');
  assert.match(picker, /role="tablist" aria-label="Engines"/);
  assert.match(picker, /tabs\.map\(t => \{/);
  assert.match(picker, /<EngineIcon engine=\{t\.engine\} className="size-4" \/>/);
  assert.match(picker, /\{browsed\.current \? `\$\{browsed\.label\} · current` : browsed\.label\}/);
  assert.match(picker, /const change = row && current \? pickChange\(agent, current, row\) : null;/);
  assert.match(picker, /blocked \? midTurnNote\(agent\.name\) : switchNote\(agent\.name, browsed\.engine\)/);
  assert.doesNotMatch(picker, /ProviderIcon|initialGroup/, 'the provider rail is gone');
  const composer = read('../web/panes/Composer.tsx');
  assert.match(composer, /<ModelPicker agent=\{agent\} models=\{models\} allModels=\{allModels\} engines=\{engines\} /);
});

const entry = (over: Partial<Entry>): Entry => ({ id: over.id ?? 'e', agentId: 'ana', kind: 'system', text: '', ts: 1, ...over } as Entry);
const turn = (id: string, prompt: string): Entry[] => [
  entry({ id: `${id}-u`, kind: 'user', text: prompt }),
  entry({ id: `${id}-t`, kind: 'turn', text: '', turn: { source: 'user', entryId: `${id}-u` } } as Partial<Entry>),
  entry({ id: `${id}-a`, kind: 'agent', text: 'Done.' }),
];

test('the transcript: a switch is a note between the turns, and the conversation before it stays in view', () => {
  const switched = entry({ id: 'sw', text: 'Switched to Codex, new session.', sessionStart: true, engineSwitch: { from: 'claude', to: 'codex' } });
  const { sections } = groupTurns([...turn('one', 'First'), switched, ...turn('two', 'Second')], 'ana');
  assert.deepEqual(sections.map(s => (s.type === 'note' ? `note:${s.entry.id}` : `turn:${s.turn.id}`)), ['turn:one-t', 'note:sw', 'turn:two-t']);
  const { visible, hidden } = visibleSections(sections, false);
  assert.equal(hidden, 0, 'one continuous conversation across a switch (ACH-D172)');
  assert.equal(visible.length, 3);
  // A new session the user started still opens the view from there, as before.
  const fresh = entry({ id: 'new', text: 'New session.', sessionStart: true });
  const reset = groupTurns([...turn('one', 'First'), fresh, ...turn('two', 'Second')], 'ana').sections;
  assert.deepEqual(visibleSections(reset, false), { visible: reset.slice(1), hidden: 1 });
  assert.equal(visibleSections(reset, true).hidden, 0, 'Show earlier still shows all');
});

test('the switch line: the note row with the engine\'s mark and name, "Switched to …, new session", flat and one line', () => {
  const transcript = read('../web/panes/Transcript.tsx');
  const start = transcript.indexOf("if (section.type === 'note' && section.entry.engineSwitch) {");
  assert.ok(start > 0, 'its own note branch');
  const branch = transcript.slice(start, transcript.indexOf('continue;', start));
  assert.match(branch, /<div key=\{section\.entry\.id\} data-engine-switch className=\{`\$\{EDGE\} py-2`\}>/);
  assert.match(branch, /className="min-w-0 truncate font-sans text-sm text-content\/50">/, 'one quiet line');
  assert.match(branch, /Switched to <span className="inline-flex items-center gap-1 align-\[-2px\] text-content\/70"><EngineIcon engine=\{to\} className="size-3\.5" \/>\{ENGINE_LABELS\[to\]\}<\/span>, new session/);
  assert.doesNotMatch(branch, /border|shadow|rounded|bg-/, 'no card, divider, shadow or stripe');
  assert.match(transcript, /useMemo\(\(\) => visibleSections\(sections, showAll\), \[sections, showAll\]\)/);
});
