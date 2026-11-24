import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { memoryHere } from '../web/remote/machines.ts';
import { agentSections, openingSection, sectionForKey } from '../web/settingsSections.ts';

// A paired Mac's SuperAgent keeps its memory, dreams and soul proposal on its own Mac: its routes are
// 403 super-not-allowed from here, and its events never arrive (Hal's 80096a6, SUPER_LOCAL_ROUTES).
// So this Mac never asks for them, and offers no Memory, Dreaming or Dream now for it.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const MINI = { id: 'mach_1a2b3c4d', name: 'Mac mini' };

test('memoryHere: every agent here and a paired Mac\'s, except that Mac\'s SuperAgent', () => {
  assert.equal(memoryHere({ role: 'super' }), true, 'this Mac\'s SuperAgent');
  assert.equal(memoryHere({ role: 'super', machine: null }), true);
  assert.equal(memoryHere({ role: 'dev' }), true);
  assert.equal(memoryHere({ role: 'dev', machine: MINI }), true, 'a paired Mac\'s agent (ACH-D130)');
  assert.equal(memoryHere({ role: 'lead', machine: MINI }), true);
  assert.equal(memoryHere({ role: 'super', machine: MINI }), false, 'that Mac\'s SuperAgent');
});

test('Agent settings for a paired Mac\'s SuperAgent: General and Soul only, and nothing opens or steps to the others', () => {
  assert.deepEqual(agentSections(true).map(s => s.id), ['general', 'soul', 'memory', 'dreaming']);
  const shown = agentSections(false).map(s => s.id);
  assert.deepEqual(shown, ['general', 'soul']);
  assert.equal(openingSection('memory', undefined, shown), 'general', 'a deep link to Memory opens General');
  assert.equal(openingSection(undefined, 'dreaming', shown), 'general', 'the last section, if hidden, too');
  assert.equal(openingSection('soul', 'memory', shown), 'soul');
  assert.equal(openingSection(undefined, 'memory'), 'memory', 'every other agent as before');
  assert.equal(sectionForKey('soul', { key: 'ArrowDown' }, true, shown), 'general', 'the arrows wrap within the two');
  assert.equal(sectionForKey('general', { key: '3', metaKey: true }, false, shown), null, 'Cmd 3 is no section');
});

test('wiring: no memory, dreams or soul request for it, and no Dream now', () => {
  const store = read('web/store.ts');
  // Every load (Agent settings, the soul notice, a reconnect's reload, a dream event) passes these two.
  assert.match(store, /export async function loadMemory\(agentId: string, force = false\): Promise<void> \{\n\s+if \(keptElsewhere\(agentId\)\) return;/);
  assert.match(store, /export async function loadDreams\(agentId: string, force = false\): Promise<void> \{\n\s+if \(keptElsewhere\(agentId\)\) return;/);
  assert.match(store, /return agent !== undefined && !memoryHere\(agent\);/);
  assert.match(read('web/dialogs/Dreaming.tsx'), /if \(here\) void loadDreams\(agent\.id\);[\s\S]*if \(!here \|\| !proposal\) return null;/, 'no soul notice for it');
  assert.match(read('web/ui/DreamNowMenuRow.tsx'), /if \(!memoryHere\(agent\)\) return null;/, 'no Dream now for it');
  const settings = read('web/dialogs/AgentSettingsDialog.tsx');
  assert.match(settings, /const sections = agentSections\(memoryHere\(agent\)\);/);
  assert.match(settings, /sectionForKey\(section, event, inNav, shown\)/);
  assert.doesNotMatch(settings, /\bSECTIONS\.map/, 'the nav lists only the sections shown');
});
