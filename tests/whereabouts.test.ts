import assert from 'node:assert/strict';
import test from 'node:test';

// ACH-523: the first three backend cases now run verbatim in rust/podcode-core/tests/r14_ui_parity.rs.
test('the label names the project and branch, falling back to the folder for a removed project', async () => {
  const { whereabouts } = await import('../web/whereabouts.ts');
  const base = { projectId: null, worktree: null } as unknown as import('../shared/types.ts').Agent;
  const projects = [{ id: 'p', name: 'orcabox' }];
  assert.equal(whereabouts(base, projects), null);
  assert.deepEqual(whereabouts({ ...base, workingIn: { projectId: 'p', root: '/w/orcabox', branch: 'main', at: 0 } }, projects), { project: 'orcabox', branch: 'main', own: false });
  assert.deepEqual(whereabouts({ ...base, workingIn: { projectId: 'gone', root: '/w/old-site', branch: null, at: 0 } }, projects), { project: 'old-site', branch: null, own: false });
  assert.deepEqual(whereabouts({ ...base, projectIds: ['p'], workingIn: { projectId: 'p', root: '/w/orcabox', branch: 'dev', at: 0 } }, projects)?.own, true);
});
