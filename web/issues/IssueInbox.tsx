import { useState, type RefObject } from 'react';
import { ISSUE_STATUS_LABEL } from '../../shared/issues.ts';
import type { SuperIssue } from '../../shared/types.ts';
import { relativeTime } from '../format.ts';
import { open } from '../layout.ts';
import { Check, Copy, Route } from '../mono/icons.tsx';
import { HoverCard, useHoverCard } from '../ui/HoverCard.tsx';
import { blockedNote, blockedWords, claimHover, claimSince, claimWords, openBlockers } from './issueClaims.ts';
import { isMenuKey, TIME_SLOT } from '../panelList.ts';
import { WhoAvatar } from '../notes/parts.tsx';
import { useApp } from '../store.ts';
import { ContextMenu, openContextMenu, type MenuAnchor } from '../ui/ContextMenu.tsx';
import { InboxBar, InboxBarButton, InboxCard, InboxDetail, InboxHero, InboxSection } from '../ui/Inbox.tsx';
import { assigneeName, DueDate, IssueMenu, PriorityMark, StatusIcon } from './issueParts.tsx';
import { type RowProperty } from './issuesView.ts';
import { isPageKey } from './pageKeys.ts';
import { Activity } from './view/Activity.tsx';
import { IssueDescription, IssueTitle } from './view/EditableText.tsx';
import { propertyKey } from './view/issueViewModel.ts';
import { PropertySidebar, type PropertySidebarHandle } from './view/PropertySidebar.tsx';
import { Decisions, InGit, Relations, SubIssues, useIssueLinks } from './view/Sections.tsx';

// The Issues page on the shared inbox layout (ACH-D54): an issue as an InboxCard in the list, and
// its detail beside it, built from Ada's issue view pieces inside InboxDetail (web/ui/Inbox.tsx).

/** One issue in the list: status, key, project and when; the title; then status, priority, due and who. */
export function IssueCard({ issue, active, onSelect, properties, today, now }: {
  issue: SuperIssue;
  active: boolean;
  /** Select it on purpose: the page's select (the detail opens, in a narrow pane too). */
  onSelect: () => void;
  properties: readonly RowProperty[];
  today: string;
  now: number;
}) {
  const project = useApp(s => (issue.projectId ? s.snapshot?.projects.find(p => p.id === issue.projectId) : undefined));
  const agentName = useApp(s => (issue.agentId ? s.snapshot?.agents.find(a => a.id === issue.agentId)?.name : undefined));
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const show = (p: RowProperty) => properties.includes(p);
  const who = assigneeName(issue, agentName);
  const select = onSelect;
  // ACH-131 (ACH-D167): the agent's claim, and the open issues that block this one (shared/issues.ts).
  const claim = issue.claim;
  const claimer = useApp(s => (claim ? s.snapshot?.agents.find(a => a.id === claim.agentId) : undefined));
  const all = useApp(s => s.snapshot?.super.issues);
  const blockers = openBlockers(all ?? [], issue);
  const since = claimSince(issue, now);
  const reviewer = useApp(s => (issue.review ? s.snapshot?.agents.find(a => a.id === issue.review!.agentId)?.name : undefined));
  const hover = claimer ? claimHover(issue, claimer.name, now, reviewer) : null;
  // The same words in the card's label, for screen readers.
  const claimText = claimer ? claimWords(issue, claimer.name, now) : null;
  const blockText = blockedWords(blockers);
  const claimCard = useHoverCard();
  const blockCard = useHoverCard();
  const [claimAt, setClaimAt] = useState<HTMLElement | null>(null);
  const [blockAt, setBlockAt] = useState<HTMLElement | null>(null);
  return (
    <li
      onContextMenu={e => openContextMenu(e, setMenu)}
      // The menu from the keyboard too (⇧F10 or the menu key), on the card (ACH-D49 focus).
      onKeyDown={e => { if (isMenuKey(e) && (e.target as HTMLElement).dataset.inboxId) { e.preventDefault(); setMenu(e.target as HTMLElement); } }}
    >
      <InboxCard
        id={issue.id}
        active={active}
        onSelect={select}
        label={`${issue.key} ${ISSUE_STATUS_LABEL[issue.status]}: ${issue.title}${claimText ? `, ${claimText}` : who ? `, with ${who}` : ''}${blockText ? `, ${blockText}` : ''}${project ? `, ${project.name}` : ''}`}
        title={issue.title}
        top={(
          <>
            <StatusIcon status={issue.status} />
            {show('key') ? <span className="shrink-0 font-mono text-[11px] text-content/55">{issue.key}</span> : null}
            {show('project') && project ? <span className="min-w-0 truncate text-[11px] text-content/45">{project.code ?? project.name}</span> : null}
            {show('updated') ? <span className="ml-auto shrink-0 text-[11px] tabular-nums text-content/40">{relativeTime(issue.updatedAt, now)}</span> : null}
          </>
        )}
        meta={(
          <>
            <span className="shrink-0">{ISSUE_STATUS_LABEL[issue.status]}</span>
            {blockers.length ? (
              <span ref={setBlockAt} {...blockCard.chipEvents} tabIndex={0} aria-describedby={blockCard.open ? blockCard.cardId : undefined} data-mark="blocked" className="flex shrink-0 items-center gap-1 rounded outline-none">
                <Route className="size-3" strokeWidth={1.75} />Blocked
              </span>
            ) : null}
            {show('priority') && issue.priority !== 'none' ? <PriorityMark priority={issue.priority} /> : null}
            {show('due') && issue.dueDate ? <DueDate dueDate={issue.dueDate} today={today} /> : null}
            {show('labels') && issue.labels.length ? <span className="min-w-0 truncate">{issue.labels.join(', ')}</span> : null}
            {show('assignee') && since && claimer ? (
              <span ref={setClaimAt} {...claimCard.chipEvents} tabIndex={0} aria-describedby={claimCard.open ? claimCard.cardId : undefined} data-mark="claim" className="ml-auto flex min-w-0 items-center gap-1 rounded outline-none">
                <WhoAvatar name={claimer.name} agentId={claimer.id} className="size-3.5" />
                <span className="truncate">{claimer.name}</span>
                <span aria-hidden className="shrink-0 text-content/35">·</span><span className={`${TIME_SLOT} tabular-nums text-content/35`}>{since}</span>
              </span>
            ) : show('assignee') && who ? (
              <span className="ml-auto flex min-w-0 items-center gap-1">
                <WhoAvatar name={who} agentId={issue.forUser ? undefined : issue.agentId} className="size-3.5" />
                <span className="truncate">{who}</span>
              </span>
            ) : null}
          </>
        )}
      />
      {claimCard.open && hover && claimer ? (
        <HoverCard id={claimCard.cardId} anchor={claimAt} onEnter={claimCard.onCardEnter} onLeave={claimCard.onCardLeave} onClose={claimCard.close} width={300}>
          <div className="flex items-center gap-1.5 text-[11px] text-content/55"><span>Claimed</span><span className="text-content/35">·</span><span className="font-mono">{issue.key}</span></div>
          <div className="mt-1.5 flex items-center gap-1.5 text-[13px] text-content"><WhoAvatar name={claimer.name} agentId={claimer.id} className="size-4" />{hover.who}</div>
          <p className="mt-1 text-[12px] leading-relaxed text-content/55">{hover.note}</p>
        </HoverCard>
      ) : null}
      {blockCard.open && blockers.length ? (
        <HoverCard id={blockCard.cardId} anchor={blockAt} onEnter={blockCard.onCardEnter} onLeave={blockCard.onCardLeave} onClose={blockCard.close} width={300}>
          <div className="text-[11px] text-content/55">Blocked by</div>
          {blockers.map(b => (
            <div key={b.id} className="mt-1.5 flex min-w-0 items-center gap-1.5 text-[12.5px]">
              <StatusIcon status={b.status} className="size-3" /><span className="shrink-0 font-mono text-content/70">{b.key}</span><span className="min-w-0 truncate text-content">{b.title}</span>
            </div>
          ))}
          <p className="mt-1.5 text-[12px] leading-relaxed text-content/55">{blockedNote(blockers.length)}</p>
        </HoverCard>
      ) : null}
      {menu ? <ContextMenu anchor={menu} onClose={() => setMenu(null)} label={`Issue ${issue.key}`}><IssueMenu issue={issue} close={() => setMenu(null)} onOpen={select} /></ContextMenu> : null}
    </li>
  );
}

/** A hero pill, as Comms draws its participants (CommsPane): a button when it opens something. */
const PILL = 'inline-flex max-w-64 items-center gap-1.5 rounded-md bg-content/5 px-2 py-1 font-sans text-[11px]';

/**
 * The selected issue, laid out as a Comms conversation (ACH-D54): the bar (status, then the issue
 * and when it was added; when it was updated on the right), the hero (title, then who and the project
 * as pills), then stacked sections: Description, Properties, sub-issues, relations, In git, decisions
 * and the Activity with its comment box. No tabs. S, P, D and L open Status, Priority, Due date and
 * Labels, as in Ada's issue view.
 */
export function IssueInboxDetail({ issue, issues, now, sidebar, onBack }: {
  issue: SuperIssue;
  issues: SuperIssue[];
  now: number;
  /** The properties' handle, held by the page so S, P, D and L work from the list as well. */
  sidebar: RefObject<PropertySidebarHandle | null>;
  /** Esc, or Back in a narrow pane: to the list, on this issue's card. */
  onBack: () => void;
}) {
  const project = useApp(s => (issue.projectId ? s.snapshot?.projects.find(p => p.id === issue.projectId) : undefined));
  const agentName = useApp(s => (issue.agentId ? s.snapshot?.agents.find(a => a.id === issue.agentId)?.name : undefined));
  const links = useIssueLinks(issue);
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(issue.key).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  const who = assigneeName(issue, agentName);
  const agentId = issue.forUser ? undefined : issue.agentId;
  return (
    <InboxDetail
      bar={(
        <InboxBar backLabel="All issues" onBack={onBack}>
          <span className="flex shrink-0 items-center gap-1.5">
            <StatusIcon status={issue.status} />
            <span className="text-content/70">{ISSUE_STATUS_LABEL[issue.status]}</span>
          </span>
          <span className="min-w-0 truncate">
            <span className="font-mono">{issue.key}</span> · added {relativeTime(issue.createdAt, now)} ago by {issue.by === 'user' ? 'you' : 'the SuperAgent'}
          </span>
          {issue.updatedAt !== issue.createdAt ? (
            <span className="ml-auto shrink-0 tabular-nums text-content/45 @max-[28rem]/detail:hidden">updated {relativeTime(issue.updatedAt, now)} ago</span>
          ) : <span className="ml-auto" />}
          {/* Comms' Stop place: the issue's one action (ACH-23). */}
          <InboxBarButton
            icon={copied ? <Check className="size-3.5 text-success" strokeWidth={2} /> : <Copy className="size-3.5" strokeWidth={1.75} />}
            label={copied ? 'Copied' : 'Copy key'}
            title={`Copy ${issue.key}`}
            onClick={copy}
          />
        </InboxBar>
      )}
    >
      <div
        // Focus lands here when a narrow pane swaps the list for this detail; S/P/D/L and Esc work at once.
        data-issue-detail
        tabIndex={-1}
        className="outline-none"
        onKeyDown={e => {
          // Not typed into a field, a menu or a picker (those are portals: isPageKey leaves them out).
          if (!isPageKey(e)) return;
          if (e.key === 'Escape') { e.preventDefault(); onBack(); return; }
          const property = propertyKey(e, e.target);
          if (!property) return;
          e.preventDefault();
          sidebar.current?.open(property);
        }}
      >
        {/* The title edits in place (Cy's heading slot): Enter saves, Esc puts it back. */}
        <InboxHero title={issue.title} heading={<IssueTitle id={issue.id} title={issue.title} size="text-[18px]" />}>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {who && agentId ? (
              <button type="button" onClick={() => open({ kind: 'agent', agentId })} title={`Open ${who}`} className={`${PILL} text-content/70 transition-colors duration-150 hover:bg-content/10 hover:text-content`}>
                <WhoAvatar name={who} agentId={agentId} className="size-3.5" />{who}
              </button>
            ) : (
              <span className={`${PILL} text-content/45`}>{who ? <><WhoAvatar name={who} className="size-3.5" />{who}</> : 'Nobody on it yet'}</span>
            )}
            {project ? <span className={`${PILL} text-content/45`}>{project.name}</span> : null}
          </div>
        </InboxHero>
        <InboxSection title="Description">
          <IssueDescription id={issue.id} text={issue.text} />
        </InboxSection>
        <InboxSection title="Properties">
          <PropertySidebar ref={sidebar} issue={issue} issues={issues} copyKey={false} />
        </InboxSection>
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 pb-10 @min-[40rem]/inbox:px-6">
          <SubIssues issue={issue} issues={issues} />
          <Relations issue={issue} issues={issues} />
          <InGit issue={issue} links={links} />
          <Decisions links={links} />
        </div>
        <Activity issue={issue} embedded />
      </div>
    </InboxDetail>
  );
}
