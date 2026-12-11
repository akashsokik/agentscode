import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ENGINE_LABELS, ENGINES } from '../shared/types.ts';
import { modelCount } from '../web/composer/modelMenu.ts';
import { SETTINGS_INDEX } from '../web/settingsIndex.ts';
import { replaceStandIn, startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-152 (ACH-D171): Antigravity's picker entry and mark, as approved in walkthrough 20261201-642d98d1.

const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('the mark: Antigravity\'s own one-colour logo, drawn in the text colour like OrcaCode\'s', () => {
  const svg = read('../web/assets/antigravity.svg');
  assert.match(svg, /^<svg [^>]*viewBox="0 0 113 113"/);
  assert.equal((svg.match(/<path /g) ?? []).length, 1, 'one shape');
  assert.doesNotMatch(svg, /gradient|<image|filter/i, 'flat, one colour');
  const icon = read('../web/ui/EngineIcon.tsx');
  assert.match(icon, /import antigravityLogo from '\.\.\/assets\/antigravity\.svg';/);
  assert.match(icon, /antigravity: antigravityLogo/);
  assert.match(icon, /const MONOCHROME = new Set<EngineKind>\(\['orcacode', 'antigravity'\]\);/, 'masked and painted with currentColor, so it follows the theme');
});

test('the New agent picker, the quick composer and Settings > Engines all list Antigravity, after the others', () => {
  assert.deepEqual(ENGINES, ['claude', 'codex', 'orcacode', 'antigravity']);
  assert.equal(ENGINE_LABELS.antigravity, 'Antigravity');
  // Settings > Engines has its row from the shared list.
  const row = SETTINGS_INDEX.find(r => r.id === 'engine-antigravity');
  assert.equal(row?.title, 'Antigravity');
  assert.equal(row?.section, 'engines');
  // Each picker reads the shared list, with no list of its own, and the existing rows and EngineIcon.
  assert.match(read('../web/dialogs/NewAgentDialog.tsx'), /options=\{ENGINES\.map\(kind => \(\{ value: kind, icon: <EngineIcon engine=\{kind\}/);
  assert.match(read('../web/quick/QuickComposer.tsx'), /items=\{ENGINES\.filter\(e => snapshot\?\.engines\[e\]\?\.available\)/, 'an older paired Mac that reports no Antigravity is skipped, not a crash');
  assert.match(read('../web/panes/SettingsPage.tsx'), /models\?\.\[kind\]\?\.discovered \? modelCount\(/);
});

test('Settings counts models in words: 1 model, 12 models', () => {
  assert.equal(modelCount(1), '1 model');
  assert.equal(modelCount(12), '12 models');
  assert.equal(modelCount(0), '0 models');
});

test('the Default row names agy\'s one model, and the model row says how many effort levels it has', async () => {
  let bin = '';
  const listing = (lines: string[]) => fs.writeFileSync(bin, `#!${process.execPath}\nconst a = process.argv.slice(2); process.stdout.write(a.includes('--version') ? '99.0.0-podcode-stub\\n' : ${JSON.stringify('Fetching available models...\n' + lines.join('\n') + '\n')});\n`, { mode: 0o755 });
  const oneModel = ['gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)', 'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)', 'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)', 'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)'];
  const target = await startRust({ seed: (_home, run) => {
    bin = replaceStandIn(run, 'agy', '');
    listing(oneModel);
  } });
  try {
    const one = (await target.api.call('POST', '/api/models/refresh')).antigravity;
    assert.equal(one.defaultLabel, 'Gemini 4 Hydrogen');
    assert.deepEqual(one.models.map((m: { label: string; description: string }) => [m.label, m.description]), [['Gemini 4 Hydrogen', '4 effort levels']]);
    listing(['a-model\tModel A', 'b-model\tModel B']);
    assert.equal((await target.api.call('POST', '/api/models/refresh')).antigravity.defaultLabel, 'CLI default', 'with more than one, agy picks');
  } finally { await target.stop(); }
});
