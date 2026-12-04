import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { ISSUE_STATUS_LABEL } from '../../shared/issues.ts';
import type { IssueStatus, SuperIssue } from '../../shared/types.ts';
import { api } from '../api.ts';
import { Plus, Route } from '../mono/icons.tsx';
import { WhoAvatar } from '../notes/parts.tsx';
import { isMenuKey, TIME_SLOT } from '../panelList.ts';
import { attempt, useApp } from '../store.ts';
import { cx, HeaderButton } from '../ui/common.tsx';
import { ContextMenu, openContextMenu, type MenuAnchor } from '../ui/ContextMenu.tsx';
import { HoverCard, useHoverCard } from '../ui/HoverCard.tsx';
import { IssueKeyChip } from '../ui/IssueKeyChip.tsx';
import { blockedNote, blockedWords, claimHover, claimSince, claimWords, openBlockers } from './issueClaims.ts';
import { assigneeName, IssueMenu, PriorityMark, StatusIcon } from './issueParts.tsx';
import { boardDrop, boardKeyMove, type IssuesDisplay } from './issuesView.ts';

// The Issues page's board (ACH-207, ACH-D186, look approved as ACH-D187 from the ACH-208 demo): one
// column per status in the backlog order, Done and Canceled folded at the end, flat cards with the
// issue key chip, the title, the priority, the Blocked mark and the claim mark or the assignee
// (ACH-D167). Dragging a card to another column changes its status through the status picker's update
// (api.updateIssue) and, in the backlog order, its place (api.moveIssue); Alt with the arrows does the
// same from the keyboard. No shadows or side stripes: the columns and cards differ by surface shade.

type Column = { status: IssueStatus; items: SuperIssue[]; closed: boolean };

interface Drag {
  id: string;
  /** The column a drop would go to, and the place in it. */
  to: IssueStatus;
  at: number;
  /** The held card's top left, where the pointer took hold of it, and its size. */
  x: number;
  y: number;
  dx: number;
  dy: number;
  width: number;
  height: number;
  /** Past 4 px of travel it is a drag; less stays a click. */
  moved: boolean;
  startX: number;
  startY: number;
}

/** A card moved, shown in its new place until the issue's own update arrives. */
type Pending = { id: string; to: IssueStatus; at: number };

const KEY_MOVES = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);

export function IssueBoard({ columns, all, display, now, onOpen, onAdd }: {
  columns: Column[];
  /** Every issue: what blocks a card, and the open backlog a drop places it in. */
  all: readonly SuperIssue[];
  display: IssuesDisplay;
  now: number;
  /** Open an issue's detail (the page's select). */
  onOpen: (id: string) => void;
  /** A column's add button: add an issue with that status. */
  onAdd: (status: IssueStatus) => void;
}) {
  const [opened, setOpened] = useState<IssueStatus[]>([]);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [said, setSaid] = useState('');
  const board = useRef<HTMLDivElement>(null);
  const dragged = useRef(false);
  /** A drop's updates are on their way. */
  const moving = useRef(false);

  // A move shows at once; the issue's own update replaces it once it has arrived.
  const shown = pending ? place(columns, pending) : columns;
  useEffect(() => {
    if (pending && !moving.current && all.find(g => g.id === pending.id)?.status === pending.to) setPending(null);
  });

  const focusCard = (id: string) => requestAnimationFrame(() => board.current?.querySelector<HTMLElement>(`[data-board-card="${CSS.escape(id)}"] [data-card-face]`)?.focus({ preventScroll: false }));

  /** Drop `id` at place `at` of the column `to`: its status by the status picker's update, then its place. */
  const drop = async (id: string, to: IssueStatus, at: number) => {
    const column = columns.find(c => c.status === to)?.items ?? [];
    const patch = boardDrop(all, id, to, column, at, display.orderBy);
    const issue = all.find(g => g.id === id);
    if (!patch || !issue) return;
    moving.current = true;
    setPending({ id, to, at });
    setSaid(`${issue.key} moved to ${ISSUE_STATUS_LABEL[to]}.`);
    let ok = true;
    if (patch.status) ok = Boolean(await attempt(() => api.updateIssue(id, { status: patch.status })));
    if (ok && patch.move !== undefined) await attempt(() => api.moveIssue(id, patch.move!));
    moving.current = false;
    // Refused: back where it was. Saved: render again, so the move gives way once the issue shows it.
    setPending(p => (!ok ? null : p ? { ...p } : p));
  };

  /** Where a drop at this pointer would go: the column under it, and the place among its other cards. */
  const target = (x: number, y: number, id: string): { to: IssueStatus; at: number } | null => {
    const col = document.elementsFromPoint(x, y).map(el => el.closest<HTMLElement>('[data-board-column]')).find(Boolean);
    if (!col) return null;
    const cards = [...col.querySelectorAll<HTMLElement>('[data-board-card]')].filter(el => el.dataset.boardCard !== id);
    const at = cards.findIndex(el => { const r = el.getBoundingClientRect(); return y < r.top + r.height / 2; });
    return { to: col.dataset.boardColumn as IssueStatus, at: at < 0 ? cards.length : at };
  };
  const onPointerDown = (e: ReactPointerEvent<HTMLElement>, card: SuperIssue) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button, a, [data-mark], .ref-chip')) return;
    const r = e.currentTarget.getBoundingClientRect();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragged.current = false;
    setDrag({ id: card.id, to: card.status, at: 0, x: r.left, y: r.top, dx: e.clientX - r.left, dy: e.clientY - r.top, width: r.width, height: r.height, moved: false, startX: e.clientX, startY: e.clientY });
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    if (!drag) return;
    const moved = drag.moved || Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 4;
    const where = moved ? target(e.clientX, e.clientY, drag.id) : null;
    setDrag({ ...drag, moved, x: e.clientX - drag.dx, y: e.clientY - drag.dy, ...(where ?? {}) });
  };
  const onPointerUp = () => {
    if (drag?.moved) {
      dragged.current = true;
      void drop(drag.id, drag.to, drag.at);
    }
    setDrag(null);
  };

  const onCardKey = (e: KeyboardEvent<HTMLElement>, card: SuperIssue) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(card.id); return; }
    if (!KEY_MOVES.has(e.key)) return;
    e.preventDefault();
    const key = e.key as 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';
    if (e.altKey) {
      // Alt with an arrow moves the card; it keeps focus in its new place.
      // Only into a column that shows its cards: a folded one is skipped (ACH-219).
      const to = boardKeyMove(shown.map(c => ({ ...c, folded: c.closed && !opened.includes(c.status) })), card.id, key);
      if (to) { void drop(card.id, to.to, to.at); focusCard(card.id); }
      return;
    }
    // The arrows alone move focus: up and down in the column, left and right to the next column's card at that height.
    const from = shown.findIndex(c => c.items.some(g => g.id === card.id));
    const index = shown[from].items.findIndex(g => g.id === card.id);
    let next: SuperIssue | undefined;
    if (key === 'ArrowUp') next = shown[from].items[index - 1];
    else if (key === 'ArrowDown') next = shown[from].items[index + 1];
    else {
      const step = key === 'ArrowLeft' ? -1 : 1;
      for (let c = from + step; c >= 0 && c < shown.length && !next; c += step) {
        const items = shown[c].closed && !opened.includes(shown[c].status) ? [] : shown[c].items;
        next = items[Math.min(index, items.length - 1)];
      }
    }
    if (next) focusCard(next.id);
  };

  const held = drag?.moved ? all.find(g => g.id === drag.id) : undefined;
  return (
    <div ref={board} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => setDrag(null)} className="flex min-h-0 flex-1 gap-2 overflow-x-auto p-2 font-sans">
      {shown.map(({ status, items, closed }) => {
        const label = ISSUE_STATUS_LABEL[status];
        if (closed && !opened.includes(status)) {
          return (
            <button key={status} type="button" data-board-column={status} aria-expanded={false} aria-label={`${label}, ${items.length}: show`} onClick={() => setOpened([...opened, status])}
              className={cx('flex w-9 shrink-0 flex-col items-center gap-2 rounded-lg py-2.5 text-[12px] text-content/60 transition-colors duration-150 hover:bg-content/5 hover:text-content', held && drag!.to === status ? 'bg-selection-subtle' : 'bg-content/[0.03]')}>
              <StatusIcon status={status} />
              <span className="font-medium [writing-mode:vertical-rl]">{label}</span>
              <span className="tabular-nums text-content/35">{items.length}</span>
            </button>
          );
        }
        const over = Boolean(held) && drag!.to === status;
        const rest = held ? items.filter(g => g.id !== drag!.id || !over) : items;
        return (
          <section key={status} data-board-column={status} aria-label={label}
            className={cx('flex min-w-[12.5rem] max-w-[22rem] flex-1 basis-0 flex-col rounded-lg transition-colors duration-150', over ? 'bg-selection-subtle' : 'bg-content/[0.03]')}>
            <div className="flex h-8 shrink-0 items-center gap-2 pl-2.5 pr-1 text-[12px]">
              {closed ? (
                <button type="button" aria-expanded onClick={() => setOpened(opened.filter(s => s !== status))} className="flex min-w-0 items-center gap-2 text-left">
                  <StatusIcon status={status} /><span className="font-medium text-content/80">{label}</span><span className="tabular-nums text-content/35">{items.length}</span>
                </button>
              ) : (
                <>
                  <StatusIcon status={status} />
                  <span className="font-medium text-content/80">{label}</span>
                  <span className="tabular-nums text-content/35">{items.length}</span>
                  <HeaderButton icon={Plus} label={`Add an issue to ${label}`} className="ml-auto size-6!" onClick={() => onAdd(status)} />
                </>
              )}
            </div>
            <ol className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-1.5 pb-1.5">
              {rest.map((card, i) => (
                <BoardSlot key={card.id} before={over && drag!.at === i} height={drag?.height ?? 0}>
                  <BoardCard issue={card} all={all} display={display} now={now} lifted={Boolean(held) && card.id === drag!.id}
                    onPointerDown={e => onPointerDown(e, card)} onKeyDown={e => onCardKey(e, card)}
                    onOpen={() => { if (dragged.current) { dragged.current = false; return; } onOpen(card.id); }} />
                </BoardSlot>
              ))}
              {over && drag!.at >= rest.length ? <li data-drop-slot aria-hidden className="shrink-0 rounded-md bg-content/[0.07]" style={{ height: drag!.height }} /> : null}
            </ol>
          </section>
        );
      })}
      {held ? (
        // The card in the hand: the selection fill on an opaque base, flat, with no shadow or tilt.
        <div aria-hidden className="pointer-events-none fixed z-50 cursor-grabbing rounded-md bg-background-base" style={{ left: drag!.x, top: drag!.y, width: drag!.width }}>
          <CardFace issue={held} all={all} display={display} now={now} className="bg-selection text-content" />
        </div>
      ) : null}
      <p aria-live="polite" className="sr-only">{said}</p>
    </div>
  );
}

/** A card's place, with the drop gap before it while a drag would land there. */
function BoardSlot({ before, height, children }: { before: boolean; height: number; children: ReactNode }) {
  return (
    <>
      {before ? <li data-drop-slot aria-hidden className="shrink-0 rounded-md bg-content/[0.07]" style={{ height }} /> : null}
      {children}
    </>
  );
}

/** The columns with a pending move applied: the card out of its column and into its new place. */
function place(columns: Column[], { id, to, at }: Pending): Column[] {
  const card = columns.flatMap(c => c.items).find(g => g.id === id);
  if (!card) return columns;
  return columns.map(c => {
    const items = c.items.filter(g => g.id !== id);
    if (c.status === to) items.splice(Math.min(at, items.length), 0, { ...card, status: to });
    return { ...c, items };
  });
}

/** One card on the board, with the list row's menu (right click, or the menu key). */
function BoardCard({ issue, all, display, now, lifted, onPointerDown, onKeyDown, onOpen }: {
  issue: SuperIssue; all: readonly SuperIssue[]; display: IssuesDisplay; now: number; lifted: boolean;
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void; onKeyDown: (e: KeyboardEvent<HTMLElement>) => void; onOpen: () => void;
}) {
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  return (
    <li data-board-card={issue.id} onPointerDown={onPointerDown} onContextMenu={e => openContextMenu(e, setMenu)} className={cx('shrink-0 touch-none', lifted ? 'opacity-35' : 'cursor-grab')}>
      <CardFace issue={issue} all={all} display={display} now={now} onOpen={onOpen}
        onKeyDown={e => { if (isMenuKey(e) && e.target === e.currentTarget) { e.preventDefault(); setMenu(e.currentTarget); return; } onKeyDown(e); }}
        // A shade off the column: on light, the base background on the column's grey; on dark, a lighter shade.
        className="bg-background-base hover:bg-content/8 focus-visible:bg-content/8 dark:bg-content/5 dark:hover:bg-content/8 dark:focus-visible:bg-content/8" />
      {menu ? <ContextMenu anchor={menu} onClose={() => setMenu(null)} label={`Issue ${issue.key}`}><IssueMenu issue={issue} close={() => setMenu(null)} onOpen={onOpen} /></ContextMenu> : null}
    </li>
  );
}

/**
 * A card's face: the key chip (IssueKeyChip, its hover card, ACH-D58), the title, then the priority,
 * the Blocked mark and the claim mark or the assignee, with the list row's classes and hover cards
 * (IssueCard, ACH-D167). The Display's Priority and Assignee properties show or hide theirs.
 */
function CardFace({ issue, all, display, now, className, onOpen, onKeyDown }: {
  issue: SuperIssue; all: readonly SuperIssue[]; display: IssuesDisplay; now: number; className: string;
  onOpen?: () => void; onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
}) {
  const agents = useApp(s => s.snapshot?.agents);
  const show = (p: 'priority' | 'assignee') => display.properties.includes(p);
  const claim = issue.claim;
  const claimer = claim ? agents?.find(a => a.id === claim.agentId) : undefined;
  const who = assigneeName(issue, agents?.find(a => a.id === issue.agentId)?.name);
  const blockers = openBlockers(all, issue);
  const since = claimSince(issue, now);
  const reviewer = issue.review ? agents?.find(a => a.id === issue.review!.agentId)?.name : undefined;
  const hover = claimer ? claimHover(issue, claimer.name, now, reviewer) : null;
  const claimText = claimer ? claimWords(issue, claimer.name, now) : null;
  const blockText = blockedWords(blockers);
  const claimCard = useHoverCard();
  const blockCard = useHoverCard();
  const [claimAt, setClaimAt] = useState<HTMLElement | null>(null);
  const [blockAt, setBlockAt] = useState<HTMLElement | null>(null);
  return (
    <div
      data-card-face
      {...(onOpen ? { role: 'button', tabIndex: 0, onClick: onOpen, onKeyDown } : {})}
      aria-label={`${issue.key}: ${issue.title}${claimText ? `, ${claimText}` : who ? `, with ${who}` : ''}${blockText ? `, ${blockText}` : ''}`}
      className={cx('flex flex-col rounded-md px-2.5 py-2 text-left font-sans outline-none transition-colors duration-100', className)}
    >
      <span className="flex min-w-0 items-center gap-2"><IssueKeyChip issueKey={issue.key} /></span>
      <span className="mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug text-content">{issue.title}</span>
      <span className="mt-1.5 flex min-w-0 items-center gap-1.5 text-[11px] text-content/45">
        {show('priority') && issue.priority !== 'none' ? <PriorityMark priority={issue.priority} /> : null}
        {blockers.length ? (
          <span ref={setBlockAt} {...blockCard.chipEvents} tabIndex={0} aria-describedby={blockCard.open ? blockCard.cardId : undefined} data-mark="blocked" className="flex shrink-0 items-center gap-1 rounded outline-none">
            <Route className="size-3" strokeWidth={1.75} />Blocked
          </span>
        ) : null}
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
      </span>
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
    </div>
  );
}
