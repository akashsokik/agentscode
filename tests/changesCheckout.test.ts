import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { MergeRecords, readGit, WorkService } from '../server/work.ts';
import { gitStatus } from '../server/workspace.ts';
import type { Agent, Project } from '../shared/types.ts';
import type { WorkProject } from '../shared/work.ts';
import { changesChoices } from '../web/right/changesModel.ts';
import { tempDir } from './helpers.ts';

// ACH-80 (ACH-D115, Ivy L1): the right panel's Changes is project-scoped, and agents on all projects
// (projectIds null) working in the project are listed by the checkout Work shows for them.

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const agent = (id: string, projectIds: string[] | null, role = 'dev') => ({ id, name: id[0].toUpperCase() + id.slice(1), role, projectIds }) as unknown as Agent;
const branch = (folder: string, agentId: string, name = 'feat/x') => ({ branch: name, folder, inPlace: false, agentId, state: 'working', ahead: 1, behind: 0 }) as unknown as WorkProject['inProgress'][number];
const work = (projectId: string, inProgress: WorkProject['inProgress']) => ({ projectId, name: projectId, defaultBranch: 'main', remote: null, notPushed: 0, inProgress, merged: [] }) as unknown as WorkProject;

test('the picker lists the project\'s own agents and the all-projects agents with a checkout there', () => {
  const agents = [agent('ada', ['p1']), agent('fen', null), agent('cy', null), agent('super', null, 'super'), agent('bo', ['p2'])];
  const projects = [{ id: 'p1' }, { id: 'p2' }];
  const choices = changesChoices(agents, projects, [work('p1', [branch('/w/fen-1', 'fen', 'feat/search'), branch('/w/ada', 'ada')]), work('p2', [])]);
  const p1 = choices.filter(c => c.projectId === 'p1');
  assert.deepEqual(p1.map(c => [c.key, c.label]), [['a:ada', 'Ada'], ['f:/w/fen-1', 'Fen · feat/search']]);
  assert.deepEqual(p1[1].root, { project: 'p1', folder: '/w/fen-1' }, 'read by the folder Work lists');
  assert.equal(p1.some(c => c.agent.id === 'cy'), false, 'an all-projects agent with no checkout there is not listed');
  assert.equal(choices.some(c => c.agent.role === 'super'), false, 'never the SuperAgent');
  assert.deepEqual(choices.filter(c => c.projectId === 'p2').map(c => c.key), ['a:bo']);
});

test('a project where no agent has a checkout lists nothing, and the tab says so for that project', () => {
  assert.deepEqual(changesChoices([agent('fen', null)], [{ id: 'p1' }], [work('p1', [])]), []);
  const src = fs.readFileSync(new URL('../web/right/ChangesView.tsx', import.meta.url), 'utf8');
  const panel = src.slice(src.indexOf('export function PanelChanges'));
  assert.match(panel, /`No agent has changes in \$\{project\.name\}`/);
  assert.doesNotMatch(panel.slice(0, panel.indexOf('/** A section')), /Open an agent/, 'never "Open an agent" in the panel');
});

test('the git endpoints read only a checkout Work lists in the project, and never another folder', async () => {
  const dir = tempDir('changes-checkout');
  const repo = path.join(dir, 'app');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'app\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const folder = path.join(dir, 'fen-worktree');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/search', folder, 'main');
  fs.writeFileSync(path.join(folder, 'search.ts'), 'a\nb\n');
  const project = { id: 'p1', name: 'app', path: fs.realpathSync(repo), code: 'APP', exists: true, isGit: true } as unknown as Project;
  const svc = new WorkService(new MergeRecords(path.join(dir, 'data', 'work')), { agents: () => [], messages: () => [], agentsDir: path.join(dir, 'data', 'agents'), dataDir: path.join(dir, 'data'), knownRef: () => true }, readGit);
  const root = await svc.checkout(project, fs.realpathSync(folder));
  assert.equal(root, fs.realpathSync(folder));
  const status = await gitStatus(root);
  assert.equal(status.branch, 'feat/search');
  assert.deepEqual(status.files.map(f => [f.path, f.status, f.added]), [['search.ts', '??', 2]]);
  await assert.rejects(svc.checkout(project, dir), /no longer in this project/);
  await assert.rejects(svc.checkout(project, '/etc'), /no longer in this project/);
});
