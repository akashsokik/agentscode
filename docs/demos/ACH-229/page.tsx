// ACH-229 before and after shots: the app's loading mark where it lives, drawn by the real components
// (DelegationRow, InboxCard, HeaderButton, SecondaryButton, StatusText, StatusMark). It imports only what
// both main and the branch export, so one page builds against each: before is the radial-tick spinner,
// after is the dots engine's thinking mark in the neutral text colour (ACH-D192).
//
// index.html?theme=dark|light&freeze=1&reduce=1
//   freeze: every animation held at one moment, for shots;
//   reduce: the page reports Reduce motion on, so the engine shows its still glyphs by its own rule.
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { PeerMessage } from '../../../shared/types.ts';
import { ACTIVITY_MOTIONS, MOTION_LABEL } from '../../../web/activityMotion.ts';
import { DelegationRow } from '../../../web/panes/PeerMessages.tsx';
import { InboxCard } from '../../../web/ui/Inbox.tsx';
import { HeaderButton } from '../../../web/ui/common.tsx';
import { StatusMark, StatusText } from '../../../web/ui/StatusMark.tsx';
import { SecondaryButton } from '../../../web/mono/SecondaryButton.tsx';
import { ListFilter, RefreshCw } from '../../../web/mono/icons.tsx';
import './demo.css';

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle('theme-light', params.get('theme') === 'light');
if (params.get('reduce') === '1') {
  // The engine reads Reduce motion from this query; the page answers yes, so it stills every mark itself.
  const real = window.matchMedia.bind(window);
  window.matchMedia = (query: string) => (query.includes('prefers-reduced-motion') ? { ...real(query), matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} } as MediaQueryList : real(query));
}

const delegation = {
  id: 'm1', conversationId: 'c1', fromAgentId: 'hal', fromName: 'Hal', toAgentId: 'ada', toName: 'Ada',
  text: 'Check the board drop path', expectsReply: true, ts: 0, status: 'delivering',
  delegation: { kind: 'review', task: 'Check the board drop path' },
} as unknown as PeerMessage;

function Slot({ title, where, children }: { title: string; where: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-md bg-background-base px-3 py-2.5">
      <div className="flex items-baseline gap-2 font-sans text-[11px]"><span className="text-content/60">{title}</span><span className="truncate text-content/30">{where}</span></div>
      {children}
    </section>
  );
}

createRoot(document.getElementById('root')!).render(
  <div className="body-glass min-h-screen w-screen px-6 py-5 text-content">
    <div className="flex max-w-[760px] flex-col gap-3">
      <Slot title="Comms: a delegation at work" where="panes/PeerMessages.tsx DelegationRow">
        <DelegationRow message={delegation} />
      </Slot>
      <Slot title="A list row" where="ui/Inbox.tsx InboxCard, StatusText pending">
        <ul className="-mx-1">
          <li>
            <InboxCard id="r1" active={false} onSelect={() => {}} label="ACH-229" title="Build the loading mark app-wide"
              top={<><span className="shrink-0 font-mono text-[11px] text-content/55">ACH-229</span><span className="ml-auto shrink-0 text-[11px] tabular-nums text-content/40">2m</span></>}
              meta={<StatusText state="pending">3 delivering</StatusText>} />
          </li>
        </ul>
      </Slot>
      <Slot title="Buttons" where="mono/SecondaryButton.tsx (Storage, Updates); ui/common.tsx HeaderButton busy">
        <div className="flex items-center gap-3">
          <SecondaryButton disabled><StatusMark state="pending" className="size-3.5" label="Measuring disk usage" />Refresh</SecondaryButton>
          <SecondaryButton disabled><StatusMark state="pending" className="size-3.5" />Check for updates</SecondaryButton>
          <HeaderButton icon={ListFilter} label="Filter" busy />
          <HeaderButton icon={ListFilter} label="Filter" />
        </div>
      </Slot>
      <Slot title="The status bar" where="ui/UsageFooter.tsx refresh">
        <div className="flex h-7 items-center gap-1.5 font-sans text-[11px] text-content/45">
          <span>Claude</span><span className="tabular-nums text-content/70">64%</span><span className="text-content/35">resets in 3h</span>
          <span className="grid size-5 shrink-0 place-items-center rounded-md text-content/40"><StatusMark state="pending" className="size-3" /></span>
          <span className="grid size-5 shrink-0 place-items-center rounded-md text-content/40"><RefreshCw className="size-3" strokeWidth={1.75} /></span>
        </div>
      </Slot>
      <Slot title="Sizes" where="StatusMark pending: size-3, size-3.5 and size-4 (12, 14 and 16 px)">
        <div className="flex items-center gap-6 font-sans text-[12px] text-content/55">
          {['size-3', 'size-3.5', 'size-4'].map(size => <span key={size} className="flex items-center gap-1.5"><StatusMark state="pending" className={size} />{size}</span>)}
        </div>
      </Slot>
      <Slot title="Agent marks at 12 px" where="the four motions in an agent's colour; with reduce=1, the coarse still glyphs they share">
        <div className="flex items-center gap-6 font-sans text-[12px] text-content/55">
          {ACTIVITY_MOTIONS.map(m => <span key={m} className="flex items-center gap-1.5"><StatusMark state="pending" activity={{ motion: m, colour: '#686efe', size: 12 }} />{MOTION_LABEL[m]}</span>)}
        </div>
      </Slot>
    </div>
  </div>,
);

// Shots: every animation held at one moment (the engine's marks are Web Animations; the old spinner is CSS).
if (params.get('freeze') === '1') setTimeout(() => {
  for (const a of document.getAnimations()) {
    a.pause();
    a.currentTime = 650;
  }
}, 300);
