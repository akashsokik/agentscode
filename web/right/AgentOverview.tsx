import type { ReactNode } from 'react';
import type { Agent, Approval, GitStatus } from '../../shared/types.ts';
import { rolePreset } from '../../shared/roles.ts';
import { api } from '../api.ts';
import { relativeTime } from '../format.ts';
import { open, openToSide, setProject } from '../layout.ts';
import { projectLabel } from '../projects.ts';
import { attempt, useApp } from '../store.ts';
import { AgentAvatar } from '../ui/Avatar.tsx';
import { StatusMark } from '../ui/StatusMark.tsx';
import { TextButton } from '../ui/common.tsx';
import { ChevronRight, FileDiff, GitBranch, MessageMultiple, Route } from '../mono/icons.tsx';
import { whereabouts } from '../whereabouts.ts';
import { useNow } from '../ui/useNow.ts';
import { QuestionPrompt } from '../panes/Composer.tsx';
import { ApprovalRow } from '../panes/Transcript.tsx';
import { setWorkUi } from '../work/workData.ts';
import { memberStatus, overviewNow, overviewStatus, teamCounts } from './overviewPresentation.ts';
import { producedSummary } from './overviewModel.ts';
import { useOverviewData, type OverviewOutputView } from './overviewData.ts';

const ROW = '-mx-1.5 flex w-[calc(100%+0.75rem)] min-w-0 items-start gap-[9px] rounded-md px-1.5 py-[7px] text-left hover:bg-content/5';
/** How many of the team's outputs the SuperAgent's Overview lists: the latest few, not a second Work view. */
const TEAM_PRODUCED = 5;

function Label({ children, trailing, attention = false }: { children: ReactNode; trailing?: ReactNode; attention?: boolean }) {
  return <h3 className={`mb-2 flex items-center justify-between gap-2 text-[11px] font-medium ${attention ? 'text-warning' : 'text-content/50'}`}><span className="shrink-0">{children}</span>{trailing ? <span className="min-w-0 truncate font-normal text-content/40">{trailing}</span> : null}</h3>;
}

/** What waits for you, with the real question and approval actions. Only drawn when something does (ACH-77). */
function NeedsYou({ approvals, waiting, askers }: { approvals: Approval[]; waiting: Agent[]; askers?: Agent[] }) {
  if (!approvals.length && !waiting.length) return null;
  return <section className="mb-5" aria-label="Needs you" data-overview-needs>
    <Label attention trailing={`${approvals.length || waiting.length} waiting`}>Needs you</Label>
    {approvals.length ? <div className="space-y-5">{approvals.map(a => <div key={a.id}>{a.type === 'question' ? <QuestionPrompt approval={a} compact asker={askers?.find(agent=>agent.id===a.agentId)} /> : <ApprovalRow approval={a} compact />}</div>)}</div>
      : waiting.map(a => <p key={a.id} className="text-[12px] text-content/55">{a.name} is waiting for your response. <TextButton onClick={()=>message(a)}>Open conversation</TextButton></p>)}
  </section>;
}

function Produced({ items, label, summary }: { items: OverviewOutputView[]; label: string; summary: string }) {
  if (!items.length) return null;
  return <section className="mt-5" aria-label={label} data-overview-produced>
    <Label trailing={summary}>{label}</Label>
    {items.map(item => <button key={item.id} type="button" onClick={item.open} className={ROW}>
      {item.kind === 'diff' ? <FileDiff className="mt-0.5 size-3.5 shrink-0 text-content/50" /> : item.kind === 'commit' ? <GitBranch className="mt-0.5 size-3.5 shrink-0 text-content/50" /> : item.kind === 'walkthrough' ? <Route className="mt-0.5 size-3.5 shrink-0 text-content/50" /> : <StatusMark state={item.outcome === 'failed' ? 'fail' : item.outcome === 'blocked' ? 'warn' : 'pass'} quiet className="mt-0.5 size-3.5" />}
      <span className="min-w-0 flex-1"><span className="block break-words text-[12.5px] leading-[1.45]">{item.title}</span><span className="mt-0.5 block break-words text-[11px] text-content/40">{item.detail}{item.kind !== 'diff' ? ` · ${relativeTime(item.at)} ago` : ''}</span></span>
      {item.kind === 'diff' && (item.added || item.removed) ? <span className="mt-0.5 flex shrink-0 gap-1.5 font-mono text-[11px] tabular-nums">{item.added ? <span className="text-diff-add-fg">+{item.added}</span> : null}{item.removed ? <span className="text-diff-del-fg">−{item.removed}</span> : null}</span> : null}
      <ChevronRight className="size-3 shrink-0 self-center text-content/45" />
    </button>)}
  </section>;
}

function message(agent: Agent) {
  open({ kind: 'agent', agentId: agent.id });
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('section[data-pane-focused] [data-composer] textarea')?.focus());
}

/**
 * ACH-D98/D100 Work sheet, as reworked in ACH-77 (ACH-D107): what needs you first and only when
 * something does, then the state, the task as a 16px heading and the actions right under it, then
 * what was produced, counted. No plan steps or bars.
 */
export function AgentOverview({ agent, git, team = false }: { agent: Agent; git: GitStatus | null | undefined; team?: boolean }) {
  const snapshot = useApp(s => s.snapshot);
  const data = useOverviewData(agent, team);
  const now = useNow(agent.status === 'working' ? 1000 : 30_000);
  const current = overviewNow(agent, now);
  const where = whereabouts(agent, snapshot?.projects);
  const members = team ? (snapshot?.agents ?? []).filter(a => a.id !== agent.id) : [];
  const memberIds = new Set(members.map(a => a.id));
  const approvals = (snapshot?.approvals ?? []).filter(a => team ? memberIds.has(a.agentId) || a.agentId === agent.id : a.agentId === agent.id);
  const pending = (a: Agent) => approvals.some(p => p.agentId === a.id);
  const status = overviewStatus(agent, pending(agent), now);
  const branch = git?.branch || where?.branch || agent.worktree?.branch;
  const project = where?.project || projectLabel(agent.projectIds, snapshot?.projects);
  const changed = !team && git?.isRepo ? git.files.length : 0;
  const teamDiff = team ? data.produced.find(i => i.kind === 'diff') : undefined;
  const openBranch = () => {
    const projectId = agent.workingIn?.projectId || agent.projectIds?.[0];
    const folder = agent.worktree?.path;
    if (projectId) { setProject(projectId); if (folder) setWorkUi(projectId, { tab: 'active', selected: { kind: 'branch', id: folder } }); }
    open({ kind: 'work' });
  };
  // Buttons that can do nothing are left out, not greyed (ACH-77).
  const actions = <div className="-ml-1 mt-3 flex flex-wrap items-center gap-1" aria-label="Overview actions" data-overview-actions>
    <TextButton className="inline-flex items-center text-content" onClick={() => message(agent)}><MessageMultiple className="mr-1 size-3" />Message</TextButton>
    {current.busy ? <TextButton onClick={() => void attempt(() => api.stop(agent.id))}>Stop</TextButton> : null}
    {changed ? <TextButton onClick={() => openToSide({kind:'diff',root:{agent:agent.id},path:git!.files[0].path})}>Open diff · {changed} {changed === 1 ? 'file' : 'files'}</TextButton> : null}
    {teamDiff ? <TextButton onClick={() => teamDiff.open()}>Open diff</TextButton> : null}
    {branch || team ? <TextButton onClick={openBranch}>{team ? 'Open Work' : 'Open branch'}</TextButton> : null}
  </div>;
  const states = team ? members.map(a => ({ agent: a, ...memberStatus(a, pending(a), now) })) : [];
  // Who needs you comes first in the team, then who is working, then the rest.
  const ordered = [...states].sort((a, b) => Number(b.attention) - Number(a.attention) || Number(b.tone === 'pending') - Number(a.tone === 'pending'));
  const produced = team ? data.produced.slice(0, TEAM_PRODUCED) : data.produced;
  return <div className="min-h-0 flex-1 overflow-y-auto font-sans" data-overview-sheet>
    <div className="px-[18px] pb-7 pt-[18px]">
      <header className="mb-4 flex min-w-0 items-center gap-[9px]">
        <AgentAvatar agent={agent} className="size-[25px]" />
        <div className="min-w-0 flex-1"><div className="flex min-w-0 items-baseline gap-1 text-[13px]"><span className="min-w-0 truncate font-semibold">{agent.name}</span><span className="min-w-0 shrink-[999] truncate text-content/50">{team ? 'Team' : rolePreset(agent.role).name}</span></div>
          <p className="mt-0.5 flex min-w-0 gap-2 text-[11px] text-content/50"><span className="min-w-0 truncate">{project}</span>{!team && branch ? <span className="min-w-0 truncate">{branch}</span> : null}</p>
        </div>
      </header>
      <NeedsYou approvals={approvals} askers={team ? snapshot?.agents : undefined} waiting={(team ? [...members, agent] : [agent]).filter(a => a.status === 'waiting' && !pending(a))} />
      {team ? <section aria-label="Team" data-overview-team>
        <Label trailing={teamCounts(states)}>Team</Label>
        {ordered.map(({ agent: a, text, tone, attention }) => <button type="button" key={a.id} className={ROW} onClick={() => open({kind:'agent',agentId:a.id})}>
          <AgentAvatar agent={a} className="mt-px size-[18px]" />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2 text-[12.5px]"><span className="min-w-0 flex-1 truncate font-medium">{a.name}</span><span className={`inline-flex shrink-0 items-center gap-[5px] text-[11px] ${attention ? 'text-warning' : 'text-content/50'}`}><StatusMark state={tone} quiet={!attention} className="size-3" />{text}</span></span>
            <span className="mt-0.5 block truncate text-[12px] text-content/55">{overviewNow(a, now).title}</span>
          </span>
        </button>)}
      </section> : <section aria-label="Now" data-overview-now>
        <div className={`flex items-center gap-[7px] text-[12px] ${status.attention ? 'text-warning' : 'text-content/50'}`} data-overview-state><StatusMark state={status.tone} quiet={!status.attention} className="size-3" /><span>{status.text}</span></div>
        {current.busy ? <>
          <h2 className="mt-2 break-words text-[16px] font-semibold leading-[1.35]">{current.title}</h2>
          {current.activity ? <p className="mt-1.5 break-words text-[12px] leading-relaxed text-content/50">{current.activity}</p> : null}
        </> : <div className="mt-3">
          {/* An idle agent's last result is text under a quiet label, never a headline (ACH-77). */}
          <Label>{agent.lastSummary ? 'Last result' : 'Now'}</Label>
          <p className="break-words text-[13px] leading-[1.55] text-content/85">{current.title}</p>
          {current.activity ? <p className="mt-1.5 break-words text-[12px] leading-relaxed text-danger">{current.activity}</p> : null}
        </div>}
        {actions}
      </section>}
      <Produced items={produced} label={team ? 'Produced by the team' : 'Produced'} summary={team && data.produced.length > produced.length ? `latest ${produced.length}` : producedSummary(produced)} />
      {team ? actions : null}
    </div>
  </div>;
}
