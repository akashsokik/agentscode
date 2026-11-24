import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { PrPageData, PullRequest } from '../shared/prs.ts';
import { REMOTE_CAPABILITIES } from '../shared/remote.ts';
import { editableHere, removableHere } from '../web/remote/machines.ts';
import { mergePrPages } from '../web/prs/prsMerge.ts';

// ACH-93 (ACH-D128): a paired Mac's agents, projects and machines work in the existing UI like this
// Mac's, through the routes ACH-93, ACH-94 and ACH-97 merged, each where that Mac can (canDo).

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const MINI = { id: 'mach_1a2b3c4d', state: 'connected' as const, capabilities: [...REMOTE_CAPABILITIES] };

test('removableHere: this Mac\'s agents; a paired Mac\'s where it can delete; never its SuperAgent', () => {
  const ref = { id: MINI.id, name: 'Mac mini' };
  assert.equal(removableHere({ role: 'super' }, []), true, 'this Mac\'s, as before');
  assert.equal(removableHere({ role: 'dev', machine: ref }, [MINI]), true);
  assert.equal(removableHere({ role: 'super', machine: ref }, [MINI]), false, '403 super-not-allowed there');
  assert.equal(removableHere({ role: 'dev', machine: ref }, [{ ...MINI, capabilities: [] }]), false, 'an older PodCode');
  assert.equal(removableHere({ role: 'dev', machine: ref }, [{ ...MINI, state: 'unreachable' as const }]), false);
  assert.equal(removableHere({ role: 'dev', machine: ref }, []), false, 'a machine no longer paired');
});

test('editableHere: an agent change goes to a paired Mac only where it lists agents:edit; else it is held back', () => {
  const ref = { id: MINI.id, name: 'Mac mini' };
  assert.equal(editableHere({}, []), true, 'this Mac\'s agents');
  assert.equal(editableHere({ machine: ref }, [MINI]), true);
  assert.equal(editableHere({ machine: ref }, [{ ...MINI, capabilities: ['agents:create', 'agents:delete'] }]), false, 'an older PodCode: 409, so held back');
  assert.equal(editableHere({ machine: ref }, [{ ...MINI, capabilities: null }]), false, 'before its first hello');
  assert.equal(editableHere({ machine: ref }, [{ ...MINI, state: 'connecting' as const }]), false);
});

const pr = (id: string, over: Partial<PullRequest> = {}): PullRequest => ({
  id, repo: id.split('#')[0], number: Number(id.split('#')[1]), title: id, url: '', state: 'open', author: 'a', authorIsBot: false, branch: 'b',
  updatedAt: '2026-11-24T10:00:00Z', body: '', checks: [], checksSummary: { total: 0, passed: 0, failed: 0, pending: 0 }, reviews: [], reviewDecision: null, projects: [], ...over,
} as PullRequest);
const page = (prs: PullRequest[], over: Partial<PrPageData> = {}): PrPageData => ({ pullRequests: prs, skipped: [], fetchedAt: 1000, ...over });

test('Pull requests: a paired Mac\'s join this Mac\'s in one list, one row per PR', () => {
  const here = page([pr('o/r#1', { projects: [{ id: 'p-ach', name: 'agent-comms-harness' }] })]);
  assert.deepEqual(mergePrPages(here, []), { data: here, from: {} }, 'no paired Mac: as before');
  const there = page([
    pr('o/r#1', { agentId: 'mach_1a2b3c4d--hal', projects: [{ id: 'mach_1a2b3c4d--p-ach', name: 'agent-comms-harness' }] }),
    pr('o/site#7', { projects: [{ id: 'mach_1a2b3c4d--p-site', name: 'orca-site' }] }),
  ], { skipped: [{ project: 'notes', reason: 'not on GitHub' }], fetchedAt: 900 });
  const { data, from } = mergePrPages(here, [{ machineId: MINI.id, data: there }]);
  assert.deepEqual(data?.pullRequests.map(p => p.id), ['o/r#1', 'o/site#7']);
  const shared = data!.pullRequests[0];
  assert.equal(shared.agentId, 'mach_1a2b3c4d--hal', 'the Mac mini\'s agent worked on it');
  assert.deepEqual(shared.projects.map(p => p.id), ['p-ach', 'mach_1a2b3c4d--p-ach']);
  assert.deepEqual(from, { 'o/site#7': MINI.id }, 'only the PR this Mac cannot see reads its detail there');
  assert.deepEqual(data?.skipped, [{ project: 'notes', reason: 'not on GitHub' }]);
  assert.equal(data?.fetchedAt, 1000);
});

test('Pull requests: an error stands only when no Mac could read GitHub', () => {
  const there = { machineId: MINI.id, data: page([pr('o/r#2')]) };
  assert.equal(mergePrPages(page([], { error: 'gh is not logged in' }), [there]).data?.error, undefined);
  assert.deepEqual(mergePrPages(null, [there]).data?.pullRequests.map(p => p.id), ['o/r#2'], 'this Mac\'s read failed outright');
  assert.equal(mergePrPages(page([], { error: 'gh is not logged in' }), [{ machineId: MINI.id, data: page([], { error: 'no gh' }) }]).data?.error, 'gh is not logged in');
});

test('wiring: each remote action goes through its capability, in the existing controls', () => {
  const settings = read('web/dialogs/AgentSettingsDialog.tsx');
  assert.match(settings, /if \(!Object\.keys\(changes\)\.length\) \{ onClose\(\); return; \}/, 'Save asks nothing when nothing changed');
  assert.match(settings, /const own = useMemo\(\(\) => \(projects \?\? \[\]\)\.filter\(p => machineOf\(p\) === machineOf\(agent\)\)/, 'its own Mac\'s projects');
  assert.match(settings, /projects=\{own\}/);
  assert.match(settings, /\{removable \? \(\n\s+<Group title="Remove">/, 'Remove as the sidebar offers it');
  assert.match(read('web/sidebar/Sidebar.tsx'), /const removable = removableHere\(agent, useMachines\(\)\);/);
  // Held back, with no new look, on a paired Mac without agents:edit: Save, the Access picker, the Dreaming toggle.
  assert.match(settings, /disabled=\{!editable \|\| busy \|\| !name\.trim\(\) \|\| chosen === undefined\}/);
  assert.match(settings, /submitKey\(editable && !busy/);
  assert.match(read('web/panes/Composer.tsx'), /\{agent\.role === 'super' \|\| !editable \? null : <AccessPicker/);
  assert.match(read('web/dialogs/Dreaming.tsx'), /<Toggle label="Dream after sessions" on=\{agent\.dreaming\} disabled=\{busy \|\| !editable\}/);
  assert.match(read('web/panes/SettingsPage.tsx'), /machines\.filter\(m => canDo\(m, 'models:refresh'\)\)\.map\(m => attempt\(\(\) => api\.refreshModels\(m\.id\)\)\)/);
  const usage = read('web/ui/UsageFooter.tsx');
  assert.match(usage, /!canDo\(machine, 'usage'\)/, 'a paired Mac\'s usage only where it can');
  assert.match(usage, /api\.machineUsage\(id, kind\)/);
  const work = read('web/work/WorkView.tsx');
  assert.match(work, /useEffect\(\(\) => \(onMachine && id \? wantMachineWork\(id\) : undefined\), \[onMachine, id\]\);/, 'released when the view goes');
  assert.match(work, /if \(failure\) return <Empty title="Could not read this project"/, 'an unreachable Mac says so, with Retry');
  assert.match(work, /canDo\(machine, 'work:cleanup'\)/);
  assert.match(work, /\{cleanupHere \? <CleanupRow projects=\{\[project\]\} \/> : null\}/);
  assert.match(read('web/work/workData.ts'), /api\.work\(fresh, projectId\)/);
  const prs = read('web/prs/prsData.ts');
  assert.match(prs, /filter\(m => canDo\(m, 'prs'\)\)/);
  assert.match(prs, /useEffect\(\(\) => \{ if \(sources\) void loadPrs\(\); \}, \[sources\]\);/, 'read again when the paired Macs with PRs change');
  assert.match(read('web/prs/PullRequestsPane.tsx'), /prDetail\(pr, fresh !== first\.current\)/);
  const api = read('web/api.ts');
  for (const route of ['/api/machines/${encodeURIComponent(id)}/prs', '/api/machines/${encodeURIComponent(id)}/usage/${engine}', "'POST', '/api/models/refresh', machineId ? { machineId } : undefined"]) {
    assert.ok(api.includes(route), route);
  }
});
