import { useEffect, useMemo, useState } from 'react';
import type { Agent, ChangedFile, GitStatus } from '../../shared/types.ts';
import type { Root } from '../api.ts';
import { relativeTime } from '../format.ts';
import { refreshGit, useGitStatus } from '../git.ts';
import { currentProjectId, focusedAgentId, open, setProject, useLayout } from '../layout.ts';
import { Select } from '../mono/settings.tsx';
import { useWork, useWorkData } from '../work/workData.ts';
import { useApp } from '../store.ts';
import { ALL_PROJECTS } from '../projects.ts';
import { Bot, CheckCircle, ChevronDown, Copy, Folder, GitBranch, RefreshCw } from '../mono/icons.tsx';
import { cx, Empty, HeaderButton, Loading } from '../ui/common.tsx';
import { useNow } from '../ui/useNow.ts';
import { openCommit, useBranchCommits, type BranchCommit } from './branchCommits.ts';
import { changeLetter, changesChoices, changesHeading, changesSections, commitsWords, fileName, LETTER_TONE, renamedFrom, type ChangesChoice } from './changesModel.ts';

/** The git root for an agent's changes; an agent with no project has no one folder to diff. */
export function changesRoot(agent: Agent | undefined): Root | null {
  return agent && agent.projectIds !== null ? { agent: agent.id } : null;
}

const PICK_KEY = 'podcode:changes-agents';
function readPicks(): Record<string, string> {
  try { const v = JSON.parse(localStorage.getItem(PICK_KEY) ?? '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}
let picks: Record<string, string> = typeof localStorage === 'undefined' ? {} : readPicks();
const pickListeners = new Set<() => void>();
function setPick(projectId: string, agentId: string): void {
  picks = { ...picks, [projectId]: agentId };
  try { localStorage.setItem(PICK_KEY, JSON.stringify(picks)); } catch { /* private mode */ }
  for (const l of pickListeners) l();
}

/**
 * Whose changes the right panel's Changes tab shows (ACH-D115): project-scoped, like Work. It follows
 * the project of the focused pane (layout.projectId); within it, the checkout the user picked there,
 * remembered per project, or until then the focused agent's if it has one there (else the project's
 * first), which is then kept, so focusing another agent in the same project never swaps the content.
 * Picking a checkout in another project switches the project, as Work's picker does.
 */
export function useChangesAgent(mode: 'poll' | 'once' = 'poll'): { choice: ChangesChoice | undefined; choices: ChangesChoice[]; project: { id: string; name: string } | undefined; choose: (key: string) => void } {
  const [, bump] = useState(0);
  useEffect(() => { const l = () => bump(n => n + 1); pickListeners.add(l); return () => { pickListeners.delete(l); }; }, []);
  // Work's data keeps polling only while Changes is open; the panel's Changes dot loads it once (ACH-81).
  useWorkData(mode);
  const work = useWork(s => s.view?.projects);
  const agents = useApp(s => s.snapshot?.agents);
  const projects = useApp(s => s.snapshot?.projects);
  const layout = useLayout();
  const focused = focusedAgentId(layout);
  const projectId = currentProjectId(layout, (projects ?? []).map(p => p.id));
  const choices = useMemo(() => changesChoices(agents ?? [], projects ?? [], work ?? []), [agents, projects, work]);
  const here = choices.filter(c => c.projectId === projectId);
  const kept = here.find(c => projectId !== undefined && c.key === picks[projectId]);
  const choice = kept ?? here.find(c => c.agent.id === focused) ?? here[0];
  useEffect(() => { if (projectId && !kept && choice) setPick(projectId, choice.key); }, [projectId, kept, choice?.key]);
  const choose = (key: string) => {
    const picked = choices.find(c => c.key === key && c.projectId === projectId) ?? choices.find(c => c.key === key);
    if (!picked) return;
    setPick(picked.projectId, key);
    if (picked.projectId !== projectId) setProject(picked.projectId);
  };
  const project = projects?.find(p => p.id === projectId);
  return { choice, choices, project: project ? { id: project.id, name: project.name } : undefined, choose };
}

/**
 * The right panel's Changes: the picker, then the chosen checkout's changes, or a project-scoped empty
 * state when no agent has a checkout in the project (never "Open an agent").
 */
export function PanelChanges() {
  const { choice, choices, project, choose } = useChangesAgent();
  const projects = useApp(s => s.snapshot?.projects);
  const options = choices
    .map(c => ({ value: c.key, label: c.label, group: projects?.find(p => p.id === c.projectId)?.name }))
    .filter((o, i, all) => all.findIndex(x => x.value === o.value) === i)
    .sort((x, y) => (x.group ?? '').localeCompare(y.group ?? '') || x.label.localeCompare(y.label));
  return (
    <>
      {options.length ? (
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2 font-sans text-[12px] text-content/50">
          <span className="shrink-0">Agent</span>
          {/* At the row's end, as in Settings: the list opens under it, inside the panel. */}
          <Select label="Agent" value={choice?.key ?? ''} onChange={choose} searchable={options.length > 8} options={options} />
        </div>
      ) : null}
      {choice ? <ChangesView key={choice.key} agent={choice.agent} root={choice.root} />
        : <Empty icon={Folder} title={project ? `No agent has changes in ${project.name}` : 'No project yet'}>
          {project ? 'An agent working in this project, in its folder or a worktree, shows its changes here.' : 'Add a project to see its changes here.'}
        </Empty>}
    </>
  );
}

/** A section's quiet label with its count at the right, optionally folding. */
function SectionLabel({ label, count, folded, onToggle }: { label: string; count: number; folded?: boolean; onToggle?: () => void }) {
  const body = (
    <>
      <span className="flex min-w-0 items-center gap-1">
        {onToggle ? <ChevronDown aria-hidden className={cx('size-3 shrink-0 transition-transform', folded && '-rotate-90')} strokeWidth={2} /> : null}
        <span className="truncate">{label}</span>
      </span>
      <span className="shrink-0 tabular-nums">{count}</span>
    </>
  );
  const cls = 'flex h-7 w-full items-center justify-between gap-2 px-2 font-sans text-[11px] font-medium text-content/50';
  return onToggle
    ? <button type="button" aria-expanded={!folded} onClick={onToggle} className={cx(cls, 'text-left hover:text-content/80')}>{body}</button>
    : <h3 className={cls}>{body}</h3>;
}

/** One uncommitted file: the letter first, the name (struck through when deleted), what it was, its counts. */
function FileRow({ file, root }: { file: ChangedFile; root: Root }) {
  const letter = changeLetter(file.status);
  const was = renamedFrom(file);
  const [copied, setCopied] = useState(false);
  return (
    <div className="group/file flex h-8 min-w-0 items-center rounded-lg transition-colors duration-100 hover:bg-content/5">
      <button
        type="button"
        onClick={() => open({ kind: 'diff', root, path: file.path })}
        title={was ? `${file.path}, was ${file.from}` : file.path}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg pl-2 text-left font-sans outline-none focus-visible:bg-content/5"
      >
        <span aria-label={LETTER_WORDS[letter] ?? 'Changed'} className={cx('w-3 shrink-0 text-center font-mono text-[11px] font-semibold', LETTER_TONE[letter] ?? 'text-content/50')}>{letter}</span>
        <span className={cx('min-w-0 shrink-[100] truncate text-[13px]', letter === 'D' ? 'text-content/55 line-through decoration-content/40' : 'text-content/90')}>{fileName(file.path)}</span>
        {/* The old name stays whole; the new one is cut first (it is in the tooltip). */}
        {was ? <span className="min-w-0 max-w-[60%] shrink-0 truncate whitespace-nowrap text-[11px] text-content/40">was {was}</span> : null}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap pl-1 font-mono text-[11px] tabular-nums">
          {file.added > 0 ? <span className="text-diff-add-fg">+{file.added}</span> : null}
          {file.removed > 0 ? <span className="text-diff-del-fg">−{file.removed}</span> : null}
        </span>
      </button>
      <button
        type="button"
        aria-label={copied ? 'Copied' : `Copy the path of ${fileName(file.path)}`}
        title={copied ? 'Copied' : 'Copy path'}
        onClick={() => void navigator.clipboard?.writeText(file.path).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }, () => {})}
        className="mx-1 grid size-[22px] shrink-0 place-items-center rounded-[5px] text-content/35 transition-colors hover:bg-content/7 hover:text-content"
      >
        {copied ? <CheckCircle className="size-3" strokeWidth={1.75} /> : <Copy className="size-3" strokeWidth={1.75} />}
      </button>
    </div>
  );
}

const LETTER_WORDS: Record<string, string> = { M: 'Changed', A: 'New', D: 'Deleted', R: 'Renamed', C: 'Copied', U: 'Conflict' };

/** "49m ago", or "now". */
function ago(at: number, now: number): string {
  const when = relativeTime(at, now);
  return when === 'now' ? when : `${when} ago`;
}

/** One commit on the branch: its subject whole, then the short hash and when. Opens in Work. */
function CommitRow({ agent, commit, now }: { agent: Agent; commit: BranchCommit; now: number }) {
  return (
    <button type="button" onClick={() => openCommit(agent, commit.hash)} title={`${commit.subject}\n${commit.hash}`} className="flex w-full min-w-0 items-start gap-2 rounded-lg px-2 py-1.5 text-left font-sans transition-colors duration-100 hover:bg-content/5">
      <GitBranch aria-hidden className="mt-0.5 size-3.5 shrink-0 text-content/45" strokeWidth={1.75} />
      <span className="min-w-0 flex-1">
        <span className="block break-words text-[13px] leading-5 text-content/90">{commit.subject || '(no message)'}</span>
        <span className="block text-[11px] leading-4 text-content/40"><span className="font-mono">{commit.hash.slice(0, 7)}</span> · {ago(commit.at, now)}</span>
      </span>
    </button>
  );
}

/**
 * The Changes tab (ACH-77, ACH-D107, ACH-78), also the project column's Changes list: one heading that
 * never wraps, the branch on a quiet line, then "Not committed yet" grouped by folder and "Committed on
 * this branch". Read only: a file opens its diff, a commit opens in Work.
 */
export function ChangesView({ agent, root: given }: { agent: Agent | undefined; root?: Root }) {
  const own = useMemo(() => changesRoot(agent), [agent?.id, agent?.projectIds?.[0]]);
  const root = given ?? own;
  const refreshOn = agent ? `${agent.status}:${agent.turns}` : undefined;
  const { status, error } = useGitStatus(root, refreshOn);
  // The branch's own commits come from the agent's workspace; a checkout read by folder lists none.
  const commits = useBranchCommits(given && 'folder' in given ? undefined : agent, refreshOn);
  const now = useNow();
  if (!given && agent?.projectIds === null) {
    return (
      <Empty icon={Folder} title={ALL_PROJECTS}>
        {agent.name} has no project of its own, so there is no single working tree to show changes for. Open a project agent, or a project's Changes, to see what changed there.
      </Empty>
    );
  }
  if (!agent || !root) return <Empty icon={Bot} title="No agent selected">Open an agent to see the changes in its workspace.</Empty>;
  return <ChangesContent agent={agent} root={root} status={status} error={error} commits={commits} now={now} />;
}

/** What the Changes tab shows for a git reading: the presentational half, rendered directly in tests. */
export function ChangesContent({ agent, root, status, error, commits, now }: { agent: Agent; root: Root; status: GitStatus | null; error: string | null; commits: BranchCommit[]; now: number }) {
  const [commitsFolded, setCommitsFolded] = useState(false);
  const files = status?.isRepo ? status.files : [];
  const { uncommitted, committed } = useMemo(() => changesSections(files, commits), [files, commits]);
  const branchCommits = status?.commits ?? commits.length;
  return (
    <div className="flex min-h-0 flex-1 flex-col font-sans">
      <div className="shrink-0 px-3 pb-1.5 pt-2">
        <div className="flex h-7 min-w-0 items-center gap-2 whitespace-nowrap">
          <h2 className="min-w-0 truncate text-[13px] font-medium text-content/90">{status?.isRepo ? changesHeading(files.length) : 'Changes'}</h2>
          {status?.isRepo && files.length ? (
            <span className="shrink-0 font-mono text-[11px] tabular-nums">
              <span className="text-diff-add-fg">+{status.added}</span> <span className="text-diff-del-fg">−{status.removed}</span>
            </span>
          ) : null}
          <HeaderButton icon={RefreshCw} label="Refresh" onClick={() => refreshGit(root)} className="ml-auto" />
        </div>
        {status?.branch ? (
          <p className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-[11px] text-content/45">
            <GitBranch aria-hidden className="size-3 shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 truncate">{status.branch}</span>
            {branchCommits ? <span className="shrink-0">· {commitsWords(branchCommits)}</span> : null}
          </p>
        ) : null}
      </div>
      {error ? <p className="px-3 text-[12px] text-danger">{error}</p>
        : !status ? <Loading className="px-3 py-4" />
        : !status.isRepo ? <Empty icon={GitBranch} title="Not a git repository">Changes are tracked for folders inside a git repository.</Empty>
        : (
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-3">
            {uncommitted ? (
              <section aria-label="Not committed yet">
                <SectionLabel label="Not committed yet" count={files.length} />
                {uncommitted.map(group => (
                  <div key={group.folder} role="group" aria-label={group.label}>
                    <p className="flex h-7 min-w-0 items-center gap-1.5 px-2 text-[11px] text-content/45">
                      <Folder aria-hidden className="size-3 shrink-0" strokeWidth={1.75} />
                      <span className="min-w-0 truncate font-mono">{group.label}</span>
                    </p>
                    {group.files.map(file => <FileRow key={file.path} file={file} root={root} />)}
                  </div>
                ))}
              </section>
            ) : (
              <div className="flex flex-col items-center px-6 pb-4 pt-6 text-center">
                <CheckCircle aria-hidden className="size-5 text-content/30" strokeWidth={1.75} />
                <p className="mt-2 text-[13px] text-content/65">Nothing left uncommitted</p>
                <p className="mt-0.5 text-[12px] leading-relaxed text-content/45">{agent.name}'s folder matches its last commit.</p>
              </div>
            )}
            {committed ? (
              <section aria-label="Committed on this branch" className="mt-2">
                <SectionLabel label="Committed on this branch" count={committed.length} folded={commitsFolded} onToggle={() => setCommitsFolded(f => !f)} />
                {commitsFolded ? null : committed.map(commit => <CommitRow key={commit.hash} agent={agent} commit={commit} now={now} />)}
              </section>
            ) : null}
          </div>
        )}
    </div>
  );
}
