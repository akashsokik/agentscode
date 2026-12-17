// ACH-532: native literal cases moved to rust/podcode-core/src/r14_e5_tests.rs.
// The per-assertion map in fixtures/r14-reference/e5-ledger.json records ports and retained checks.
// ACH-556 (R14 final): the cases that still needed server/ now run in podcode-core too: the readers
// (usage_read tests), the tracker and its routes (core usage_tracker tests) and a turn's quota line
// reaching the footer (core turns user_work_tests). fixtures/r14-reference/ach556-ledger.json maps each.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('UsageFooter reads limits for claude, codex and antigravity', () => {
  const footer = fs.readFileSync(new URL('../web/ui/UsageFooter.tsx', import.meta.url), 'utf8');
  assert.match(footer, /const ENGINES:\s*EngineKind\[\]\s*=\s*\['claude',\s*'codex',\s*'antigravity'\]/);
});
