// The Changes tab's content (ACH-77, ACH-D107, ACH-78): uncommitted files grouped by folder, the
// status letter first, a rename's old name, and the branch's own commits apart. Pure, so tested directly.
import type { Agent, ChangedFile } from '../../shared/types.ts';
import type { WorkProject } from '../../shared/work.ts';
import type { Root } from '../api.ts';

/** The letter a file's row leads with: M, A (every new file, staged or not), D, R, C, or U for a conflict. */
export function changeLetter(status: string): string {
  if (status === '??' || status === '?') return 'A';
  const code = status.replace(/\s/g, '');
  if (/U/.test(code) || code === 'AA' || code === 'DD') return 'U';
  return code.charAt(0) || '?';
}

/** Each letter's colour, MonoCode's Changes list: changed amber, new green, deleted red, renamed sky. */
export const LETTER_TONE: Record<string, string> = {
  M: 'text-warning', A: 'text-success', D: 'text-danger', R: 'text-info', C: 'text-info', U: 'text-danger',
};

export interface FolderGroup {
  /** The folder relative to the agent's, '' for files at its top. */
  folder: string;
  label: string;
  files: ChangedFile[];
}

export const TOP_FOLDER = 'Top folder';

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
export const fileName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const folderOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** Files grouped by folder: folders by name with the top folder last, files by name inside each. */
export function groupByFolder(files: readonly ChangedFile[]): FolderGroup[] {
  const groups = new Map<string, ChangedFile[]>();
  for (const file of files) {
    const folder = folderOf(file.path);
    groups.set(folder, [...(groups.get(folder) ?? []), file]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : byName(a, b)))
    .map(([folder, list]) => ({ folder, label: folder || TOP_FOLDER, files: [...list].sort((x, y) => byName(fileName(x.path), fileName(y.path))) }));
}

/** What a renamed or copied file was: its old name, or its old path when it moved folders. */
export function renamedFrom(file: ChangedFile): string | null {
  if (!file.from) return null;
  return folderOf(file.from) === folderOf(file.path) ? fileName(file.from) : file.from;
}

/** The one heading: "9 files changed", "1 file changed", or none left to commit. */
export function changesHeading(files: number): string {
  if (!files) return 'No uncommitted changes';
  return `${files} ${files === 1 ? 'file' : 'files'} changed`;
}

/** The quiet second line's count of the branch's own commits. */
export function commitsWords(count: number): string {
  return `${count} ${count === 1 ? 'commit' : 'commits'} on this branch`;
}

/** What the tab lays out for a reading: the uncommitted part by folder, or its empty state, then the branch's commits. */
export function changesSections<C>(files: readonly ChangedFile[], commits: readonly C[]): { uncommitted: FolderGroup[] | null; committed: C[] | null } {
  return { uncommitted: files.length ? groupByFolder(files) : null, committed: commits.length ? [...commits] : null };
}

/** One checkout the right panel's Changes can show: an agent's workspace, or a worktree Work lists. */
export interface ChangesChoice {
  key: string;
  projectId: string;
  agent: Agent;
  root: Root;
  label: string;
}

/**
 * Every checkout Changes can show, per project: the project's own agents (their workspace), and agents on
 * all projects with a checkout in it, as Work lists them (WorkProject.inProgress), read by that folder.
 */
export function changesChoices(agents: readonly Agent[], projects: readonly { id: string }[], work: readonly WorkProject[]): ChangesChoice[] {
  const out: ChangesChoice[] = [];
  for (const project of projects) {
    for (const a of agents) {
      if (a.role !== 'super' && a.projectIds?.includes(project.id)) out.push({ key: `a:${a.id}`, projectId: project.id, agent: a, root: { agent: a.id }, label: a.name });
    }
    for (const b of work.find(w => w.projectId === project.id)?.inProgress ?? []) {
      const a = b.agentId ? agents.find(x => x.id === b.agentId) : undefined;
      // Never the SuperAgent, on this path too: it is not a worker with a checkout.
      if (!a || a.projectIds !== null || a.role === 'super') continue;
      out.push({ key: `f:${b.folder}`, projectId: project.id, agent: a, root: { project: project.id, folder: b.folder }, label: `${a.name} · ${b.branch}` });
    }
  }
  return out;
}

