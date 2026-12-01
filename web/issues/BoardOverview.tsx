import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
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
// The keyboard reaches that filter through the card, which is portalled out of the tab order, so the
// line never gets wider: focusing "done" opens its card, as hovering does, and Tab from "done" moves
// focus onto the filter; Enter picks it. From the filter, Shift+Tab goes back to "done", Escape closes
// the card on "done", Tab carries on to what follows "done" on the page, and leaving it closes the card.
// Focus shows as the hover fill, as everywhere in the app (no rings, web/styles.css).
// A count is never cut off: where the line does not fit its column (the right panel's narrowest is 260 px,
// or two-digit counts), its spacing tightens, and only there; past that it wraps (useFit).

/** How the line sits: 0, the approved spacing; 1, tighter padding; 2, wrapped onto a second row. */
export type Fit = 0 | 1 | 2;
/**
 * The line's fit (`line` is the element, `content` what changes its width: the counts and the pick). It
 * starts at the approved spacing whenever its column's width or the content changes, and steps up only
 * while the counts overflow, before the line is painted, so the look holds wherever it fits.
 */
function useFit(line: HTMLElement | null, content: string): Fit {
  const [fit, setFit] = useState<Fit>(0);
  const [width, setWidth] = useState(0);
  // Web fonts change the text's width without a render: measure again once they load.
  const [fonts, setFonts] = useState(0);
  // The column's width, not the line's: tightening the line's own padding must not count as a resize.
  useLayoutEffect(() => {
    const column = line?.parentElement;
    if (!column) return;
    setWidth(column.clientWidth);
    const observer = new ResizeObserver(() => setWidth(column.clientWidth));
    observer.observe(column);
    return () => observer.disconnect();
  }, [line]);
  useEffect(() => {
    const loaded = () => setFonts(n => n + 1);
    document.fonts?.addEventListener('loadingdone', loaded);
    return () => document.fonts?.removeEventListener('loadingdone', loaded);
  }, []);
  // One step per render, each a real change of state: back to the approved spacing when the width,
  // content or fonts change, then tighter, then wrapped, while it overflows.
  const settledFor = useRef('');
  useLayoutEffect(() => {
    if (!line) return;
    const key = `${width} ${fonts} ${content}`;
    if (settledFor.current !== key) {
      settledFor.current = key;
      if (fit !== 0) { setFit(0); return; }
    }
    if (fit < 2 && line.scrollWidth > line.clientWidth) setFit(fit === 0 ? 1 : 2);
  });
  return fit;
}

/** What a Tab would reach after `from`, in the page's order, outside `skip` (the portalled card). */
function nextTabStop(from: HTMLElement, skip: HTMLElement | null): HTMLElement | null {
  const stops = [...document.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]')]
    .filter(e => e.tabIndex >= 0 && !skip?.contains(e) && e.getClientRects().length > 0);
  const at = stops.indexOf(from);
  return at >= 0 ? stops[at + 1] ?? null : null;
}

/** The picked count, for the line and the list. A pick whose count empties is let go, so it never comes back by itself. */
export function useOverviewPick(issues: readonly SuperIssue[] | undefined, agents: readonly Agent[] | undefined, now: number) {
  const [kind, setKind] = useState<OverviewKind | null>(null);
  const working = useMemo(() => workingAgents(agents, now), [agents, now]);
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
  const working = useMemo(() => workingAgents(agents, now), [agents, now]);
  const board = overviewCounts(issues, now, working);
  const running = board.find(o => o.kind === 'running')?.items ?? [];
  const doneToday = board.find(o => o.kind === 'doneToday')?.items ?? [];
  const lastHour = overviewPicked(LAST_HOUR.kind, issues, now)?.items ?? [];
  const runCard = useHoverCard();
  const doneCard = useHoverCard();
  const [runAt, setRunAt] = useState<HTMLElement | null>(null);
  const [doneAt, setDoneAt] = useState<HTMLElement | null>(null);
  const line = useRef<HTMLDivElement | null>(null);
  const [lineAt, setLineAt] = useState<HTMLDivElement | null>(null);
  const lineRef = useCallback((el: HTMLDivElement | null) => { line.current = el; setLineAt(el); }, []);
  const fit = useFit(lineAt, `${board.map(o => `${o.kind}:${o.items.length}`).join(' ')} ${value ?? ''}`);
  const lastHourButton = useRef<HTMLButtonElement>(null);
  // Keyboard: `quiet` marks focus put back on "done" (Escape, a pick), so its card stays closed;
  // `refocus` puts focus back on a count after a pick redraws it.
  const quiet = useRef(false);
  const [refocus, setRefocus] = useState<OverviewKind | null>(null);
  useEffect(() => {
    if (!refocus) return;
    quiet.current = true;
    line.current?.querySelector<HTMLElement>(`[data-overview="${refocus}"]`)?.focus({ preventScroll: true });
    quiet.current = false;
    setRefocus(null);
  }, [refocus, value]);
  /** Focus back on "done"; with `close`, its card closed too. */
  const toDone = (close: boolean) => {
    quiet.current = close;
    if (close) doneCard.close();
    doneAt?.focus({ preventScroll: true });
    quiet.current = false;
  };
  /** A count clicked (or Entered): picked or cleared; a keyboard user keeps focus on it as it redraws. */
  const pick = (kind: OverviewKind | null, at: OverviewKind, el: HTMLElement) => {
    if (document.activeElement === el) setRefocus(at);
    onChange(kind);
  };
  /** Focus on "done" opens its card, as hovering does (not when focus is put back on it). */
  const doneFocus = () => { if (quiet.current) doneCard.clear(); else doneCard.chipEvents.onFocus(); };
  /** Tab from "done", its card open with the filter: onto the filter. */
  const doneKeys = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Tab' || e.shiftKey || !doneCard.open || !lastHourButton.current) return;
    e.preventDefault();
    lastHourButton.current.focus({ preventScroll: true });
  };
  const cardKeys = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); toDone(true); return; }
    if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); toDone(false); return; }
    if (e.key === 'Tab' && doneAt) {
      // On to what follows "done" on the page; with nothing after it, the browser's own Tab.
      const next = nextTabStop(doneAt, e.currentTarget.closest<HTMLElement>('[role=dialog], [role=tooltip]'));
      if (!next) { doneCard.close(); return; }
      e.preventDefault();
      doneCard.close();
      next.focus({ preventScroll: true });
    }
  };
  if (!board.length) return null;
  return (
    <>
      <div ref={lineRef} data-board-overview data-fit={fit} role="group" aria-label="Board overview"
        className={`flex min-w-0 items-center whitespace-nowrap pb-1.5 font-sans text-[11px] tabular-nums ${fit === 0 ? 'px-2.5' : 'px-1.5'} ${fit === 2 ? 'flex-wrap' : 'overflow-hidden'}`}>
        {board.map(o => {
          const card = o.kind === 'running' ? runCard : o.kind === 'doneToday' ? doneCard : null;
          const hover = card ? {
            ...card.chipEvents,
            ...(o.kind === 'doneToday' ? { onFocus: doneFocus, onKeyDown: doneKeys, 'aria-haspopup': 'dialog' as const, 'aria-expanded': doneCard.open } : {}),
            ref: o.kind === 'running' ? setRunAt : setDoneAt,
            'aria-describedby': card.open ? card.cardId : undefined,
          } : {};
          // "In the last hour" is part of done: picked, the done count shows as the picked one.
          const isPicked = value === o.kind || (o.kind === 'doneToday' && value === LAST_HOUR.kind);
          return isPicked ? (
            <ChipButton key={o.kind} data-overview={o.kind} aria-pressed onClick={e => pick(null, o.kind, e.currentTarget)} {...hover} className={fit === 0 ? 'px-1.5' : 'px-1'}>{o.items.length} {o.label}</ChipButton>
          ) : (
            <button key={o.kind} type="button" data-overview={o.kind} aria-pressed={false} onClick={e => pick(o.kind, o.kind, e.currentTarget)} {...hover}
              className={`h-6 shrink-0 rounded-md ${fit === 0 ? 'px-1' : 'px-0.5'} text-content/45 transition-colors hover:bg-content/5 hover:text-content focus-visible:bg-content/5 focus-visible:text-content`}>
              <span className="text-content/75">{o.items.length}</span> {o.label}
            </button>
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
        <HoverCard id={doneCard.cardId} anchor={doneAt} onEnter={doneCard.onCardEnter} onLeave={doneCard.onCardLeave} onClose={doneCard.close} width={320} role={lastHour.length ? 'dialog' : 'tooltip'} label="Done today">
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
            <button ref={lastHourButton} type="button" data-overview-hover={LAST_HOUR.kind} aria-pressed={value === LAST_HOUR.kind}
              onFocus={doneCard.clear} onBlur={doneCard.chipEvents.onBlur} onKeyDown={cardKeys}
              onClick={() => { const keyboard = document.activeElement === lastHourButton.current; doneCard.close(); if (keyboard) setRefocus('doneToday'); onChange(value === LAST_HOUR.kind ? null : LAST_HOUR.kind); }}
              className="mt-2 h-6 rounded-md px-1 text-[11px] text-content/55 transition-colors hover:bg-content/5 hover:text-content focus-visible:bg-content/5 focus-visible:text-content aria-pressed:bg-content/10 aria-pressed:text-content">
              <span className="text-content/80">{lastHour.length}</span> {LAST_HOUR.label}
            </button>
          ) : null}
        </HoverCard>
      ) : null}
    </>
  );
}
