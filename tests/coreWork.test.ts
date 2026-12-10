import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { MergeRecords, WorkService } from '../server/work.ts';
import { WorkOwners } from '../server/workOwners.ts';
import type { Agent, PeerMessage, Project } from '../shared/types.ts';
import type { WorkProject } from '../shared/work.ts';
import { tempDir } from './helpers.ts';

// No server, Git subprocess or writer: exercise the per-call snapshot and cache commit proof.
test('Work core snapshots are detached, include live mail/owners, and reject changed inputs', async () => {
  const dir = tempDir('core-work');
  const owner = { id: 'a', name: 'Ada', status: 'done', role: 'dev', worktree: { path: dir, branch: 'feat/a' } } as Agent;
  const agents = [owner];
  const messages: PeerMessage[] = [];
  const owners = new WorkOwners(path.join(dir, 'work'));
  const records = new MergeRecords(path.join(dir, 'work'));
  const service = new WorkService(records, { agents: () => agents, messages: () => messages, agentsDir: dir, dataDir: dir, owners, knownRef: id => id === 'ACH-N1' });
  const projects = [{ id: 'p', code: 'PRO', name: 'Project', path: dir }] as Project[];
  const source = service.coreContext(projects, true)!;
  assert.equal(source.agents[0].status, 'done');
  owner.status = 'working';
  assert.equal(source.agents[0].status, 'done');
  assert.equal(service.coreResult(projects, true, source.version, []), false);
  owners.noteBranch('p', 'feat/a', { agentId: 'a', name: 'Ada' });
  assert.equal(service.coreContext(projects, true), null, 'unflushed TS owner writes force handback');
  owners.save();
  const current = service.coreContext(projects, true)!;
  assert.equal((current.owners as any).p.branches['feat/a'].name, 'Ada');
  const row = await service.project(projects[0], true); // non-git temp folder: empty view
  const next = service.coreContext(projects, true)!;
  assert.equal(service.coreResult(projects, true, current.version, [row]), false, 'a concurrent TS build invalidates the version');
  assert.equal(service.coreResult(projects, true, next.version, [row]), true);
  assert.deepEqual(service.coreContext(projects, false)!.cache[0]!.view, row);
  messages.push({ id: 'm', fromAgentId: 'a', toAgentId: 'b', fromName: 'Ada', toName: 'B', text: '', delegation: { task: 'feat/a ACH-N1 ACH-N999\n\nDecisions in force: ACH-D1', context: '', acceptanceCriteria: '' } } as PeerMessage);
  const changed = service.coreContext(projects, true)!;
  assert.deepEqual(changed.messages[0].refs, ['ACH-N1']);
  assert.notEqual(changed.version, next.version);
  assert.equal(service.coreResult(projects, true, next.version, [row]), false);
});

test('ACH-354: a row the core built hands onMerges TypeScript\'s own records for the hashes it verified', () => {
  const dir = tempDir('core-work-merges');
  const root = '/srv/repo';
  const record = (hash: string, at: number) => ({ hash, tree: `t${hash}`, tip: 'b'.repeat(40), branch: 'feat/a', at, subject: 'Merge feat/a', names: ['Ada'], refs: [] });
  const [a, b, ff] = ['a'.repeat(40), 'c'.repeat(40), 'd'.repeat(40)];
  new MergeRecords(path.join(dir, 'work')).merge(root, [record(a, 1000), record(b, 2000)]);
  new MergeRecords(path.join(dir, 'issue-links'), 'fast-forwards.json').merge(root, [{ ...record(ff, 3000), fastForward: true }]);
  const calls: [string, string[]][] = [];
  const service = new WorkService(new MergeRecords(path.join(dir, 'work')), {
    agents: () => [], messages: () => [], agentsDir: dir, dataDir: dir, owners: new WorkOwners(path.join(dir, 'work')), knownRef: () => false,
    onMerges: (project, list) => { calls.push([project.id, list.map(r => r.hash)]); },
  });
  const projects = [{ id: 'p', code: 'PRO', name: 'P', path: dir }, { id: 'q', code: 'QRO', name: 'Q', path: dir }] as Project[];
  const rows = projects.map(p => ({ projectId: p.id })) as unknown as WorkProject[];
  const source = service.coreContext(projects, true)!;
  assert.equal(service.coreResult(projects, true, source.version, rows, [{ root, hashes: [b] }]), false, 'one entry per row, or the proof fails');
  assert.deepEqual(calls, []);
  assert.equal(service.coreResult(projects, true, source.version, rows, [{ root, hashes: [b, ff, 'f'.repeat(40), 7] }, null]), true);
  assert.deepEqual(calls, [['p', [b, ff]]], 'TS\'s records, normal then fast-forwards; an unknown hash or a non-string chooses nothing; null: no call');
  // Rows served from TS's cache: TS's own build would not run onMerges for them either.
  const cached = service.coreContext(projects, false)!;
  assert.ok(cached.cache.every(Boolean));
  assert.equal(service.coreResult(projects, false, cached.version, rows, [{ root, hashes: [a] }, { root, hashes: [a] }]), true);
  assert.equal(calls.length, 1);
});
