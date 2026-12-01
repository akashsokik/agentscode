import { Fragment, useEffect, useMemo, useState } from 'react';
import type { Agent, SuperIssue } from '../../shared/types.ts';
import { relativeTime } from '../format.ts';
import { AgentAvatar } from '../ui/Avatar.tsx';
import { ChipButton } from '../ui/common.tsx';
import { HoverCard, useHoverCard } from '../ui/HoverCard.tsx';
import { StatusIcon } from './issueParts.tsx';
import { LAST_HOUR, overviewCounts, overviewPicked, runningHolders, workingAgents, type OverviewKind } from './boardOverview.ts';

// The board overview line (ACH-134, ACH-D168), shared by the Issues page and the right panel's Issues
// tab: "3 done 2 running 2 stalled 1 failed 1 blocked", flat, 11 px, no circle or glyph in it (ACH-D99).
// Its rules are web/issues/boardOverview.ts. Each count filters the list (the picked one is a filled
// ChipButton; clicked again, it clears). Zero counts are hidden; with nothing to count, there is no line.
// The hover on "running" lists who holds each; the one on "done" lists today's, with the last-hour filter.
// That filter is also a chip right after "done" that shows only while it has keyboard focus (Tab from
// "done"), since the hover is portalled out of the tab order; at rest the line looks the same.

/** The picked count, for the line and the list. A pick whose count empties is let go, so it never comes back by itself. */
export function useOverviewPick(issues: readonly SuperIssue[] | undefined, agents: readonly Agent[] | undefined, now: number) {
  const [kind, setKind] = useState<OverviewKind | null>(null);
  const working = useMemo(() => workingAgents(agents), [agents]);
  const picked = overviewPicked(kind, issues ?? [], now, working);
  const empty = Boolean(kind) && !picked;
  useEffect(() => { if (empty) setKind(null); }, [empty]);
  return { kind: picked ? kind : null, pick: setKind, picked };
}

export function BoardOverview({ issues, agents, now, value, onChange }: {
  issues: readonly SuperIssue[];
  agents: readonly Agent[];
  now: number;
  /** The picked count, or null for none. */
  value: OverviewKind | null;
  onChange: (kind: OverviewKind | null) => void;
}) {
  const working = useMemo(() => workingAgents(agents), [agents]);
  const board = overviewCounts(issues, now, working);
  const running = board.find(o => o.kind === 'running')?.items ?? [];
  const doneToday = board.find(o => o.kind === 'doneToday')?.items ?? [];
  const lastHour = overviewPicked(LAST_HOUR.kind, issues, now)?.items ?? [];
  const pickLastHour = () => onChange(value === LAST_HOUR.kind ? null : LAST_HOUR.kind);
  const runCard = useHoverCard();
  const doneCard = useHoverCard();
  const [runAt, setRunAt] = useState<HTMLElement | null>(null);
  const [doneAt, setDoneAt] = useState<HTMLElement | null>(null);
  if (!board.length) return null;
  return (
    <>
      <div data-board-overview role="group" aria-label="Board overview" className="flex min-w-0 items-center overflow-hidden whitespace-nowrap px-2.5 pb-1.5 font-sans text-[11px] tabular-nums">
        {board.map(o => {
          const card = o.kind === 'running' ? runCard : o.kind === 'doneToday' ? doneCard : null;
          const hover = card ? { ...card.chipEvents, ref: o.kind === 'running' ? setRunAt : setDoneAt, 'aria-describedby': card.open ? card.cardId : undefined } : {};
          // "In the last hour" is part of done: picked, the done count shows as the picked one.
          const isPicked = value === o.kind || (o.kind === 'doneToday' && value === LAST_HOUR.kind);
          return (
            <Fragment key={o.kind}>
              {isPicked ? (
                <ChipButton data-overview={o.kind} aria-pressed onClick={() => onChange(null)} {...hover} className="px-1.5">{o.items.length} {o.label}</ChipButton>
              ) : (
                <button type="button" data-overview={o.kind} aria-pressed={false} onClick={() => onChange(o.kind)} {...hover}
                  className="h-6 shrink-0 rounded-md px-1 text-content/45 transition-colors hover:bg-content/5 hover:text-content">
                  <span className="text-content/75">{o.items.length}</span> {o.label}
                </button>
              )}
              {o.kind === 'doneToday' && lastHour.length ? (
                // The last-hour filter for the keyboard: out of sight until Tab reaches it.
                <button type="button" data-overview={LAST_HOUR.kind} aria-pressed={value === LAST_HOUR.kind} onClick={pickLastHour}
                  className="sr-only shrink-0 rounded-md px-1 text-content/45 focus:not-sr-only focus:bg-content/5 focus:text-content aria-pressed:bg-content/10 aria-pressed:text-content">
                  {/* The line's 24 px on the content: not-sr-only sets the button's own height to auto. */}
                  <span className="inline-flex h-6 items-center gap-1"><span className="text-content/75">{lastHour.length}</span> {LAST_HOUR.label}</span>
                </button>
              ) : null}
            </Fragment>
          );
        })}
      </div>
      {runCard.open && running.length ? (
        <HoverCard id={runCard.cardId} anchor={runAt} onEnter={runCard.onCardEnter} onLeave={runCard.onCardLeave} onClose={runCard.close} width={320}>
          <div className="text-[11px] text-content/55">Running: who holds each</div>
          {runningHolders(running, agents).map(({ issue, agentId, name, claimedAt }) => (
            <div key={issue.id} data-holder={issue.key} className="mt-1.5 flex min-w-0 items-center gap-1.5 text-[12.5px]">
              {agentId ? <AgentAvatar agent={agents.find(a => a.id === agentId)!} animate={false} className="size-3.5" /> : null}
              <span className="shrink-0 text-content">{name}</span>
              <span className="shrink-0 font-mono text-content/55">{issue.key}</span>
              <span className="min-w-0 truncate text-content/70">{issue.title}</span>
              <span className="ml-auto shrink-0 tabular-nums text-content/40">{claimedAt !== undefined ? relativeTime(claimedAt, now) : 'assigned'}</span>
            </div>
          ))}
        </HoverCard>
      ) : null}
      {doneCard.open && doneToday.length ? (
        <HoverCard id={doneCard.cardId} anchor={doneAt} onEnter={doneCard.onCardEnter} onLeave={doneCard.onCardLeave} onClose={doneCard.close} width={320}>
          <div className="text-[11px] text-content/55">Done today</div>
          {doneToday.map(g => (
            <div key={g.id} className="mt-1.5 flex min-w-0 items-center gap-1.5 text-[12.5px]">
              <StatusIcon status={g.status} className="size-3" />
              <span className="shrink-0 font-mono text-content/55">{g.key}</span>
              <span className="min-w-0 truncate text-content/80">{g.title}</span>
              <span className="ml-auto shrink-0 tabular-nums text-content/40">{relativeTime(g.doneAt ?? g.updatedAt, now)} ago</span>
            </div>
          ))}
          {lastHour.length ? (
            <button type="button" data-overview-hover={LAST_HOUR.kind} aria-pressed={value === LAST_HOUR.kind}
              onClick={() => { pickLastHour(); doneCard.close(); }}
              className="mt-2 h-6 rounded-md px-1 text-[11px] text-content/55 transition-colors hover:bg-content/5 hover:text-content aria-pressed:bg-content/10 aria-pressed:text-content">
              <span className="text-content/80">{lastHour.length}</span> {LAST_HOUR.label}
            </button>
          ) : null}
        </HoverCard>
      ) : null}
    </>
  );
}
