import { useState, type ReactNode } from 'react';
import type { Agent, Approval, GitStatus } from '../../shared/types.ts';
import { rolePreset } from '../../shared/roles.ts';
import { api } from '../api.ts';
import { open, setProject } from '../layout.ts';
import { projectLabel } from '../projects.ts';
import { attempt, useApp } from '../store.ts';
import { AgentAvatar } from '../ui/Avatar.tsx';
import { IssueKeyChip } from '../ui/IssueKeyChip.tsx';
import { PanelRow, PanelSection } from '../ui/PanelList.tsx';
import { StatusMark } from '../ui/StatusMark.tsx';
import { ChipButton, TextButton } from '../ui/common.tsx';
import { ChevronRight, FileDiff, GitBranch, MessageMultiple, Route } from '../mono/icons.tsx';
import { isOtherOption, questionsFromUnknown, selectedAnswerLabels } from '../mono/userQuestion.ts';
import { whereabouts } from '../whereabouts.ts';
import { useNow } from '../ui/useNow.ts';
import { QuestionPrompt } from '../panes/Composer.tsx';
import { ApprovalRow } from '../panes/Transcript.tsx';
import { setWorkUi } from '../work/workData.ts';
import { elapsedWords, outcomeWord, overviewNow, overviewStatus, plural, shortAgo } from './overviewPresentation.ts';
import { TIME_SLOT } from '../panelList.ts';
import { agentIssue, reportCounts, teamSplit, type ProducedGroup, type ProducedItem, type ProducedKind } from './overviewModel.ts';
import { openOutput, useOverviewData } from './overviewData.ts';
import { AgentName } from '../ui/AgentName.tsx';
import { agentActivity } from '../agentActivity.ts';

/** Which rows are open, and how to open or close one. Every row in the Overview opens in place for the full text (ACH-D110). */
interface Opened { has: (id: string) => boolean; toggle: (id: string) => void }

const KIND: Record<ProducedKind, string> = { report: 'Reports', commit: 'Commits', walkthrough: 'Walkthroughs', diff: 'Not committed' };
/** The buttons under an opened row. */
const BUTTONS = '-ml-1 mt-1.5 flex flex-wrap items-center gap-0.5';
/** Rows a row unfolds sit one step in, so the fold reads as their parent. */
const FOLD = 'pl-3.5';

function message(agent: Agent) {
  open({ kind: 'agent', agentId: agent.id });
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('section[data-pane-focused] [data-composer] textarea')?.focus());
}

/** A title made of parts: a name or a chip stays whole, the text after it truncates. */
function Parts({ children }: { children: ReactNode }) {
  return <span className="flex min-w-0 items-center gap-1.5">{children}</span>;
}

function Nums({ added, removed }: { added?: number; removed?: number }) {
  if (!added && !removed) return null;
  return <span className="flex gap-1 font-mono">{added ? <span className="text-diff-add-fg">+{added}</span> : null}{removed ? <span className="text-diff-del-fg">−{removed}</span> : null}</span>;
}

/**
 * One thing that waits for you. A question with a few plain answers is who asks, the question (it
 * may take a second line: it is the one thing you have to read) and its answers right under it.
 * Anything else keeps the real question form or approval row, so what you allow is always in view.
 */
function Need({ approval, own, now, opened }: { approval: Approval; own: boolean; now: number; opened: Opened }) {
  const agent = useApp(s => s.snapshot?.agents.find(a => a.id === approval.agentId));
  const [full, setFull] = useState(false);
  const questions = approval.type === 'question' ? questionsFromUnknown({ questions: approval.questions ?? [] }) : [];
  const one = questions[0];
  const simple = questions.length === 1 && one && !one.multiSelect && one.options.length > 0 && one.options.length <= 3 && one.options.every(o => !o.description);
  const lead = own ? <StatusMark state="warn" className="size-3" /> : <AgentAvatar agent={agent ?? { id: approval.agentId }} className="size-4" />;
  if (!simple || full) return <div data-overview-need={approval.id} className="flex min-w-0 gap-2 px-1.5 py-1.5">
    <span aria-hidden className="grid h-[18px] w-4 shrink-0 place-items-center">{lead}</span>
    <div className="min-w-0 flex-1">{approval.type === 'question' ? <QuestionPrompt approval={approval} compact asker={own ? undefined : agent} /> : <ApprovalRow approval={approval} compact />}</div>
  </div>;
  const id = `need:${approval.id}`;
  // The same reply the question form sends: the answer's label, keyed by the question's own text.
  const answer = (optionId: string) => void attempt(() => api.resolveApproval(approval.id, { allow: true, answers: { [one.prompt]: selectedAnswerLabels(one, { kind: 'answered', answers: { [one.id]: [optionId] } }).join(', ') } }));
  return <div data-overview-need={approval.id}>
    <button type="button" aria-expanded={opened.has(id)} onClick={() => opened.toggle(id)} className="flex w-full min-w-0 items-start gap-2 rounded-[7px] px-1.5 py-1.5 text-left text-[12px] outline-none hover:bg-content/5 focus-visible:bg-content/7">
      <span aria-hidden className="grid h-[18px] w-4 shrink-0 place-items-center">{lead}</span>
      <span data-overview-question className={`min-w-0 flex-1 break-words leading-[18px] text-content/85 ${opened.has(id) ? '' : 'line-clamp-2'}`}>{!own && agent ? <><span className="mr-0.5 font-medium"><AgentName agent={agent} /></span>{' '}</> : null}{one.prompt}</span>
      <span className="shrink-0 text-[11px] leading-[18px] tabular-nums text-warning">{elapsedWords(Math.max(0, now - approval.createdAt))}</span>
    </button>
    <div className="flex flex-wrap items-center gap-1.5 pb-1.5 pl-[30px] pr-1.5">
      {one.options.map(o => <ChipButton key={o.id} onClick={() => (isOtherOption(o) ? setFull(true) : answer(o.id))}>{o.label}</ChipButton>)}
      {one.allowCustom ? <TextButton onClick={() => setFull(true)}>Another answer</TextButton> : null}
    </div>
  </div>;
}

/** What waits for you, first, and only drawn when something does (ACH-D95, ACH-D100). */
function NeedsYou({ approvals, waiting, own, now, opened }: { approvals: Approval[]; waiting: Agent[]; own: boolean; now: number; opened: Opened }) {
  const count = approvals.length + waiting.length;
  if (!count) return null;
  return <section aria-label="Needs you" data-overview-needs>
    {/* PanelSection's geometry, in the warning colour: the one label that asks for you. */}
    <h4 className="flex h-7 w-full items-end justify-between px-1.5 pb-1 text-[11px] font-medium text-warning"><span>Needs you</span><span className="font-normal tabular-nums text-content/40">{count} waiting</span></h4>
    {approvals.map(a => <Need key={a.id} approval={a} own={own} now={now} opened={opened} />)}
    {waiting.map(a => <PanelRow key={a.id} id={`waiting:${a.id}`} lead={own ? <StatusMark state="warn" className="size-3" /> : <AgentAvatar agent={a} className="size-4" />}
      title={<Parts>{own ? null : <span className="shrink-0 font-medium"><AgentName agent={a} /></span>}<span className="min-w-0 truncate">Waiting for your reply</span></Parts>}
      label={`${a.name} is waiting for your reply. Open the conversation.`} onOpen={() => message(a)} />)}
  </section>;
}

/** One team member, one line: who, what on, and for how long. It opens to the task or the last result. */
function Member({ agent: a, issue, now, opened }: { agent: Agent; issue: { key: string; title: string } | undefined; now: number; opened: Opened }) {
  const id = `member:${a.id}`;
  const current = overviewNow(a, now);
  const working = a.status === 'working';
  const failed = a.status === 'error';
  const task = issue?.title || current.title;
  const time = working ? (a.turnStartedAt ? elapsedWords(Math.max(0, now - a.turnStartedAt)) : '') : shortAgo(now - a.lastActiveAt);
  return <PanelRow id={id} lead={<AgentAvatar agent={a} className="size-4" />} expanded={opened.has(id)} onOpen={() => opened.toggle(id)}
    label={working ? `${a.name}, working${time ? ` for ${time}` : ''}: ${task}` : failed ? `${a.name}, stopped with an error ${time} ago` : `${a.name}, idle, last active ${time} ago`}
    title={<Parts>
      <span className="shrink-0 font-medium"><AgentName agent={a} /></span>
      {working && issue ? <IssueKeyChip issueKey={issue.key} inert /> : null}
      {/* The task is the first to go when the panel is narrow; the name, the chip and the time stay whole. */}
      {working ? <span data-overview-task className="hidden min-w-0 truncate text-content/50 @min-[20rem]/overview:block">{task}</span> : null}
    </Parts>}
    // The mark while it works, the time once it stops, never both (ACH-D193), in one fixed slot.
    meta={working ? <span className={TIME_SLOT}><StatusMark state="pending" quiet className="size-3" activity={agentActivity(a, 12)} /></span>
      : <>{failed ? <StatusMark state="fail" className="size-3" /> : null}<span className={TIME_SLOT}>{time}</span></>}>
    {working ? <><p className="line-clamp-[8] break-words">{a.currentTask?.summary || task}</p>{current.activity ? <p className="break-words text-content/50">Now: {current.activity}</p> : null}</>
      : failed ? <p className="break-words text-danger">{a.error || 'Stopped with an error.'}</p>
      : <p className="line-clamp-5 break-words text-content/50">{a.lastSummary || 'Ready for the next task.'}</p>}
    <div className={BUTTONS}>
      <TextButton className="text-content" onClick={() => message(a)}>Open conversation</TextButton>
      {working ? <TextButton onClick={() => void attempt(() => api.stop(a.id))}>Stop</TextButton> : null}
    </div>
  </PanelRow>;
}

/** One output, one line: its kind, a short name, who and when. A report is its issue and how it ended, never its text. */
function Item({ item, team, now, opened }: { item: ProducedItem; team: boolean; now: number; opened: Opened }) {
  const agent = useApp(s => s.snapshot?.agents.find(a => a.id === item.agentId));
  const who = team ? <AgentAvatar agent={agent ?? { id: item.agentId }} className="size-3.5" /> : null;
  const ago = shortAgo(now - item.at);
  const expanded = opened.has(item.id);
  const toggle = () => opened.toggle(item.id);
  if (item.kind === 'report') {
    const outcome = item.outcome ?? 'done';
    const bad = outcome === 'failed' || outcome === 'blocked';
    return <PanelRow id={item.id} expanded={expanded} onOpen={toggle}
      lead={<StatusMark state={outcome === 'failed' ? 'fail' : outcome === 'blocked' ? 'warn' : 'pass'} quiet={!bad} className="size-3.5" />}
      label={`${item.agentName}’s report${item.issueKey ? ` on ${item.issueKey}` : ` to ${item.toName}`}: ${outcomeWord(outcome).toLowerCase()}, ${ago} ago`}
      title={<Parts>
        {item.issueKey ? <IssueKeyChip issueKey={item.issueKey} inert /> : null}
        <span className="min-w-0 truncate">{outcomeWord(outcome)}<span className="text-content/50"> · report{item.issueKey ? '' : ` to ${item.toName}`}</span></span>
      </Parts>}
      meta={<>{who}{ago}</>}>
      <p className="line-clamp-5 break-words">{item.summary}</p>
      <div className={BUTTONS}><TextButton className="text-content" onClick={() => openOutput(item.target)}>Open in Comms</TextButton></div>
    </PanelRow>;
  }
  if (item.kind === 'commit') return <PanelRow id={item.id} lead={<GitBranch className="size-3.5" strokeWidth={1.75} />} title={item.title} label={`${item.title}. ${item.detail}`} meta={<>{who}{ago}</>} expanded={expanded} onOpen={toggle}>
    <p className="break-words">{item.title}</p>
    <p className="break-words text-content/50">{item.detail}</p>
    <div className={BUTTONS}><TextButton className="text-content" onClick={() => openOutput(item.target)}>Open commit</TextButton></div>
  </PanelRow>;
  if (item.kind === 'walkthrough') return <PanelRow id={item.id} lead={<Route className="size-3.5" strokeWidth={1.75} />} title={item.title} label={`Walkthrough: ${item.title}`} meta={<>{who}{ago}</>} onOpen={() => openOutput(item.target)} />;
  // Uncommitted work, per agent on the team: whose, how much, and the diff on a click.
  return <PanelRow id={item.id} lead={who ?? <FileDiff className="size-3.5" strokeWidth={1.75} />} label={`${item.agentName}: ${plural(item.files ?? 0, 'file', 'files')} not committed, ${item.detail}. Open the diff.`}
    title={<Parts><span className="shrink-0 font-medium">{item.agentName}</span><span className="min-w-0 truncate text-content/50">{item.detail}</span></Parts>}
    meta={<>{plural(item.files ?? 0, 'file', 'files')}<Nums added={item.added} removed={item.removed} /></>} onOpen={() => openOutput(item.target)} />;
}

/** One kind of output: its count on one line; it unfolds to the latest few. */
function Kind({ group, team, now, opened }: { group: ProducedGroup; team: boolean; now: number; opened: Opened }) {
  const id = `kind:${group.kind}`;
  const lead = group.kind === 'report' ? <StatusMark state="pass" quiet className="size-3.5" /> : group.kind === 'commit' ? <GitBranch className="size-3.5" strokeWidth={1.75} /> : group.kind === 'walkthrough' ? <Route className="size-3.5" strokeWidth={1.75} /> : <FileDiff className="size-3.5" strokeWidth={1.75} />;
  if (group.kind === 'diff') {
    const meta = <>{plural(group.files ?? 0, 'file', 'files')}<Nums added={group.added} removed={group.removed} /></>;
    // One agent's uncommitted work opens its diff; the team's unfolds to whose it is.
    if (!team || group.items.length === 1) return <PanelRow id={id} lead={lead} title={KIND.diff} label={`Not committed: ${plural(group.files ?? 0, 'file', 'files')}. Open the diff.`} meta={meta} onOpen={() => openOutput(group.items[0].target)} />;
    return <>
      <PanelRow id={id} lead={lead} title={KIND.diff} label={`Not committed: ${plural(group.files ?? 0, 'file', 'files')} in ${group.count} folders`} meta={meta} expanded={opened.has(id)} onOpen={() => opened.toggle(id)} />
      {opened.has(id) ? <div className={FOLD} data-overview-fold="diff">{group.items.map(item => <Item key={item.id} item={item} team={team} now={now} opened={opened} />)}</div> : null}
    </>;
  }
  const counts = group.kind === 'report' && group.outcomes ? reportCounts(group.outcomes) : [];
  const more = group.count - group.items.length;
  return <>
    <PanelRow id={id} lead={lead} title={KIND[group.kind]} expanded={opened.has(id)} onOpen={() => opened.toggle(id)}
      label={`${KIND[group.kind]}: ${counts.length ? counts.map(c => c.text).join(', ') : group.count}`}
      meta={counts.length ? counts.map((c, i) => <span key={c.text} className={c.tone === 'fail' ? 'text-danger' : c.tone === 'warn' ? 'text-warning' : ''}>{i ? <span className="text-content/45">· </span> : null}{c.text}</span>) : String(group.count)} />
    {opened.has(id) ? <div className={FOLD} data-overview-fold={group.kind}>
      {group.items.map(item => <Item key={item.id} item={item} team={team} now={now} opened={opened} />)}
      {more > 0 ? <div className="pb-1 pl-[26px]"><TextButton onClick={() => open(group.kind === 'report' ? { kind: 'comms' } : { kind: 'work' })}>{more} more in {group.kind === 'report' ? 'Comms' : 'Work'}</TextButton></div> : null}
    </div> : null}
  </>;
}

/** What was produced, counted by kind (ACH-D111). */
function Produced({ groups, team, now, opened }: { groups: ProducedGroup[]; team: boolean; now: number; opened: Opened }) {
  const label = team ? 'Produced today' : 'Produced';
  return <section className="mt-2.5" aria-label={label} data-overview-produced>
    <PanelSection label={label} />
    {groups.length ? groups.map(g => <Kind key={g.kind} group={g} team={team} now={now} opened={opened} />)
      : <p className="px-1.5 pt-0.5 text-[12px] text-content/40">Nothing yet{team ? ' today' : ''}.</p>}
  </section>;
}

/**
 * The terse Overview (ACH-79, ACH-D110, ACH-D111): one line per item, state words and counts in
 * place of sentences, the full text only when a row is opened. "Needs you" comes first and only
 * when something waits; then, for the team, who is at work and one folded line for the idle; for
 * one agent, its state and its task; then what was produced, counted by kind. No plan steps or
 * bars (ACH-D100).
 */
export function AgentOverview({ agent, git, team = false }: { agent: Agent; git: GitStatus | null | undefined; team?: boolean }) {
  const snapshot = useApp(s => s.snapshot);
  const now = useNow(agent.status === 'working' ? 1000 : 30_000);
  const { groups } = useOverviewData(agent, team, now);
  const [open_, setOpen] = useState<ReadonlySet<string>>(new Set());
  const opened: Opened = { has: id => open_.has(id), toggle: id => setOpen(prev => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next; }) };
  const current = overviewNow(agent, now);
  const where = whereabouts(agent, snapshot?.projects);
  const members = team ? (snapshot?.agents ?? []).filter(a => a.id !== agent.id) : [];
  const memberIds = new Set(members.map(a => a.id));
  const approvals = (snapshot?.approvals ?? []).filter(a => team ? memberIds.has(a.agentId) || a.agentId === agent.id : a.agentId === agent.id);
  const pending = new Set(approvals.map(a => a.agentId));
  const status = overviewStatus(agent, pending.has(agent.id), now);
  const branch = git?.branch || where?.branch || agent.worktree?.branch;
  const project = where?.project || projectLabel(agent.projectIds, snapshot?.projects);
  const issueOf = (a: Agent) => agentIssue(a, snapshot?.messages ?? [], snapshot?.super.issues ?? []);
  const split = teamSplit(members, pending);
  const openBranch = () => {
    const projectId = agent.workingIn?.projectId || agent.projectIds?.[0];
    const folder = agent.worktree?.path;
    if (projectId) { setProject(projectId); if (folder) setWorkUi(projectId, { tab: 'active', selected: { kind: 'branch', id: folder } }); }
    open({ kind: 'work' });
  };
  // One line, also at the panel's narrowest: Message, Stop while it works, and the way to the branch or to Work.
  const actions = <div className="mt-1.5 flex items-center gap-0.5 px-0.5" aria-label="Overview actions" data-overview-actions>
    <TextButton className="inline-flex items-center text-content" onClick={() => message(agent)}><MessageMultiple className="mr-1 size-3" />Message</TextButton>
    {!team && current.busy ? <TextButton onClick={() => void attempt(() => api.stop(agent.id))}>Stop</TextButton> : null}
    {team ? <TextButton onClick={() => open({ kind: 'work' })}>Open Work</TextButton> : branch ? <TextButton onClick={openBranch}>Open branch</TextButton> : null}
  </div>;
  const issue = team ? undefined : issueOf(agent);
  const lastReport = groups.find(g => g.kind === 'report')?.items[0];
  return <div className="@container/overview min-h-0 flex-1 overflow-y-auto font-sans" data-overview-sheet>
    {/* Rows move focus with the arrow keys, as in every panel list. */}
    <div className="px-3 pb-7 pt-[18px]" data-panel-list>
      <header className="mb-3 flex min-w-0 items-center gap-[9px] px-1.5">
        <AgentAvatar agent={agent} className="size-[25px]" />
        <div className="min-w-0 flex-1"><div className="flex min-w-0 items-baseline gap-1 text-[13px]"><span className="min-w-0 truncate font-semibold"><AgentName agent={agent} /></span><span className="min-w-0 shrink-[999] truncate text-content/50">{team ? 'Team' : rolePreset(agent.role).name}</span></div>
          <p className="mt-0.5 flex min-w-0 gap-2 text-[11px] text-content/50"><span className="min-w-0 truncate">{project}</span>{!team && branch ? <span className="min-w-0 truncate">{branch}</span> : null}</p>
        </div>
      </header>
      <NeedsYou approvals={approvals} own={!team} now={now} opened={opened} waiting={(team ? [...members, agent] : [agent]).filter(a => a.status === 'waiting' && !pending.has(a.id))} />
      {team ? <section className="mt-2.5 first:mt-0" aria-label="Team" data-overview-team>
        <PanelSection label="Team" count={members.length} />
        {split.shown.map(a => <Member key={a.id} agent={a} issue={issueOf(a)} now={now} opened={opened} />)}
        {split.idle.length ? <>
          <PanelRow id="idle" dim lead={<ChevronRight className={`size-3 transition-transform ${opened.has('idle') ? 'rotate-90' : ''}`} strokeWidth={1.75} />} title="Idle" label={`Idle: ${plural(split.idle.length, 'agent', 'agents')}`} meta={String(split.idle.length)} expanded={opened.has('idle')} onOpen={() => opened.toggle('idle')} />
          {opened.has('idle') ? <div className={FOLD} data-overview-fold="idle">{split.idle.map(a => <Member key={a.id} agent={a} issue={undefined} now={now} opened={opened} />)}</div> : null}
        </> : null}
      </section> : <section className="mt-2.5 first:mt-0" aria-label="Now" data-overview-now>
        <div className={`flex h-[26px] min-w-0 items-center gap-[7px] px-1.5 text-[12px] ${status.attention ? 'text-warning' : 'text-content/55'}`} data-overview-state><StatusMark state={status.tone} quiet={!status.attention} className="size-3" /><span className="min-w-0 truncate">{status.text}</span></div>
        {current.busy ? <PanelRow id="task" expanded={opened.has('task')} onOpen={() => opened.toggle('task')} label={issue ? `${issue.key}: ${issue.title}` : current.title}
          title={<Parts>{issue ? <IssueKeyChip issueKey={issue.key} inert /> : null}<span className="min-w-0 truncate">{issue?.title || current.title}</span></Parts>}>
          <p className="line-clamp-[8] break-words">{agent.currentTask?.summary || current.title}</p>
          {current.activity ? <p className="break-words text-content/50">Now: {current.activity}</p> : null}
        </PanelRow>
          // An idle agent's last result is a line, never its text: how its last report ended, or "Last result", and the words on a click.
          : agent.status === 'error' ? <PanelRow id="last" lead={<StatusMark state="fail" className="size-3.5" />} title="The error" label="The error it stopped with" meta={shortAgo(now - agent.lastActiveAt)} expanded={opened.has('last')} onOpen={() => opened.toggle('last')}><p className="break-words text-danger">{agent.error || 'Stopped with an error.'}</p></PanelRow>
          : lastReport ? <Item item={{ ...lastReport, id: 'last' }} team={false} now={now} opened={opened} />
          : agent.lastSummary ? <PanelRow id="last" lead={<StatusMark state="pass" quiet className="size-3.5" />} title="Last result" label="The last result" meta={shortAgo(now - agent.lastActiveAt)} expanded={opened.has('last')} onOpen={() => opened.toggle('last')}><p className="line-clamp-[8] break-words">{agent.lastSummary}</p></PanelRow>
          : null}
        {actions}
      </section>}
      <Produced groups={groups} team={team} now={now} opened={opened} />
      {team ? actions : null}
    </div>
  </div>;
}
