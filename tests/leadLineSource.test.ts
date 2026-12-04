import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../server/store.ts';
import { leadChoices, leadLine, leadTag } from '../web/sidebar/projectLead.ts';
import { harness, projectDir } from './helpers.ts';

// ACH-206: the Agents tab said "No lead: the SuperAgent leads agent-comms-harness" while Dee showed
// "Lead". Cause: Dee's "Lead" is the agent's role, and the project's lead (leadId) was never saved: the
// user named Dee lead (ACH-D170) on 1 Dec at 12:30, before ACH-138's lead picker was merged, so the pick
// lived only as a decision. The line reads leadId alone, correctly. These pin both halves.

test('the Lead role alone does not make an agent the project\'s lead: the line says the SuperAgent stands in', async () => {
  const h = harness();
  try {
    const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
    const dee = await h.manager.create({ name: 'Dee', engine: 'claude', projectId: web.id, role: 'lead' });
    const project = h.store.projects.get(web.id)!;
    assert.equal(project.leadId, undefined);
    assert.equal(leadLine(project, leadChoices(project, [...h.store.agents.values()])), 'No lead: the SuperAgent leads web');
    assert.equal(leadTag(dee, project), null, 'and no "leads web" on the card: its "Lead" is the role');
  } finally {
    await h.manager.shutdown();
  }
});

test('once the user picks Dee in the project\'s menu, the line says "Led by Dee", and it outlives a restart', async () => {
  const h = harness();
  try {
    const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
    const dee = await h.manager.create({ name: 'Dee', engine: 'claude', projectId: web.id, role: 'lead' });
    h.manager.setProjectLead(web.id, dee.id, { kind: 'user' });
    const project = h.store.projects.get(web.id)!;
    assert.equal(leadLine(project, leadChoices(project, [...h.store.agents.values()])), 'Led by Dee');
    assert.equal(leadTag(dee, project), 'leads web');
    // Saved: a fresh store on the same data reads the same lead.
    h.store.flush();
    const again = new Store(h.store.dataDir);
    again.load();
    const reloaded = again.projects.get(web.id)!;
    assert.equal(reloaded.leadId, dee.id);
    assert.equal(leadLine(reloaded, leadChoices(reloaded, [...again.agents.values()])), 'Led by Dee');
  } finally {
    await h.manager.shutdown();
  }
});
