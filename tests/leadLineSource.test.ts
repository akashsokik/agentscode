import assert from 'node:assert/strict';
import test from 'node:test';
import type { Snapshot } from '../shared/types.ts';
import { leadChoices, leadLine, leadTag } from '../web/sidebar/projectLead.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-206 / ACH-522: preserve both UI rules and persisted project-lead behavior through Rust HTTP.
test('the Lead role alone does not make an agent the project\'s lead: the line says the SuperAgent stands in', async () => {
  const t = await startRust();
  try {
    const web = await t.api.addProject({ path: t.dir('web'), name: 'web' });
    const dee = await t.api.createAgent({ name: 'Dee', engine: 'claude', projectId: web.id, role: 'lead', worktree: false });
    const state: Snapshot = await t.api.state();
    const project = state.projects.find(p => p.id === web.id)!;
    assert.equal(project.leadId, undefined);
    assert.equal(leadLine(project, leadChoices(project, state.agents)), 'No lead: the SuperAgent leads web');
    assert.equal(leadTag(dee, project), null, 'the Lead role alone assigns no project leadership');
  } finally { await t.stop(); }
});

test('once the user picks Dee in the project\'s menu, the line says "Led by Dee", and it outlives a restart', async () => {
  const t = await startRust();
  try {
    const web = await t.api.addProject({ path: t.dir('web'), name: 'web' });
    const dee = await t.api.createAgent({ name: 'Dee', engine: 'claude', projectId: web.id, role: 'lead', worktree: false });
    await t.api.setProjectLead(web.id, { leadId: dee.id });
    const state: Snapshot = await t.api.state();
    const project = state.projects.find(p => p.id === web.id)!;
    assert.equal(leadLine(project, leadChoices(project, state.agents)), 'Led by Dee');
    assert.equal(leadTag(dee, project), 'leads web');
    await t.restart();
    const reloaded: Snapshot = await t.api.state();
    const again = reloaded.projects.find(p => p.id === web.id)!;
    assert.equal(again.leadId, dee.id);
    assert.equal(leadLine(again, leadChoices(again, reloaded.agents)), 'Led by Dee');
  } finally { await t.stop(); }
});
