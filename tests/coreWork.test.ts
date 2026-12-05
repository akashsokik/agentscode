import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { MergeRecords, WorkService } from '../server/work.ts';
import { WorkOwners } from '../server/workOwners.ts';
import type { Agent, PeerMessage, Project } from '../shared/types.ts';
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
