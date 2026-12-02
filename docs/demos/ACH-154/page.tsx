// ACH-156 (ACH-154 slice 2) demo: switching an agent's engine from its own model picker, and the
// transcript line that records it. Nothing in web/ changes.
// Imported as they are: EngineIcon and MonoMark (web/ui/EngineIcon.tsx), Popover (web/mono/Popover.tsx),
// LAYER and the icons (web/mono). Copied with their classes unchanged, because they are internal or
// their import pulls the whole transcript (Markdown, highlighting, diagrams) into the bundle:
// - ModelPicker's trigger, menu rows and ModelFlyout (web/composer/ModelPicker.tsx);
// - UserMessageBlock (web/panes/Transcript.tsx), the prose frame, Markdown's wrapper
//   (web/ui/Markdown.tsx, whose .agent-markdown rules style p and code) and EDGE (web/panes/PeerMessages.tsx).
// The list's group label is MonoCode's ModelFlyout's (src/features/sessions/ui/ModelPicker.tsx). The
// switch line is the transcript's note row (an entry between turns) holding DelegationRow's name chip
// (web/panes/PeerMessages.tsx), with EngineIcon in place of the avatar. Antigravity's mark is its
// one-colour logo drawn in the text colour with MonoMark, as ACH-D171 approved.
//   index.html?state=current|other|missing|working|switched&theme=dark|light
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Popover } from '../../../web/mono/Popover.tsx';
import { LAYER } from '../../../web/mono/layers.ts';
import { Check, ChevronDown, ChevronRight, Search } from '../../../web/mono/icons.tsx';
import { EngineIcon, MonoMark } from '../../../web/ui/EngineIcon.tsx';
import agyLogo from './antigravity.svg';
import './demo.css';

type State = 'current' | 'other' | 'missing' | 'working' | 'switched';
const params = new URLSearchParams(location.search);
const state = (params.get('state') ?? 'current') as State;
document.documentElement.classList.toggle('theme-light', params.get('theme') === 'light');

type Kind = 'claude' | 'codex' | 'orcacode' | 'antigravity';
interface Model { id: string; label: string; hint?: string }
interface Engine { kind: Kind; label: string; models: Model[]; installed: boolean }
/** Every engine, in ENGINES order. The Default row's hint is the model it resolves to, as today. */
const ENGINES: Engine[] = [
  { kind: 'claude', label: 'Claude Code', installed: true, models: [{ id: '', label: 'Default', hint: 'Opus 5.5' }, { id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5.5' }, { id: 'haiku', label: 'Haiku 5.5' }] },
  { kind: 'codex', label: 'Codex', installed: true, models: [{ id: '', label: 'Default', hint: 'gpt-6' }, { id: 'gpt-6', label: 'gpt-6' }, { id: 'gpt-6-codex', label: 'gpt-6-codex' }, { id: 'gpt-6-mini', label: 'gpt-6-mini' }] },
  { kind: 'orcacode', label: 'OrcaCode', installed: true, models: [{ id: '', label: 'Default', hint: 'openai::gpt-6-sol' }, { id: 'openai::gpt-6-sol', label: 'gpt-6-sol' }] },
  { kind: 'antigravity', label: 'Antigravity', installed: false, models: [] },
];
const AGENT = 'Ana';
/** Before the switch: Claude Code, Opus 5.5, high reasoning. After it: Codex, gpt-6. */
const before = { engine: 'claude' as Kind, model: 'opus', name: 'Opus 5.5', effort: 'High' };
const after = { engine: 'codex' as Kind, model: 'gpt-6', name: 'gpt-6', effort: 'High' };
const agent = state === 'switched' ? after : before;
const working = state === 'working';
const tab: Kind = state === 'current' ? 'claude' : state === 'missing' ? 'antigravity' : 'codex';

/** EngineIcon, and for Antigravity its approved one-colour mark through MonoMark (what ACH-152 adds to EngineIcon). */
const mark = (kind: Kind, className = 'size-4') => (kind === 'antigravity' ? <MonoMark src={agyLogo} label="Antigravity" className={className} /> : <EngineIcon engine={kind} className={className} />);
const label = (kind: Kind) => ENGINES.find(e => e.kind === kind)!.label;

/** MonoCode's row classes, as ModelPicker's rowClass. */
function rowClass(highlighted: boolean, height = 'h-9'): string {
  return `flex ${height} w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] ${highlighted ? 'bg-selection text-content' : 'text-content hover:bg-content/5'}`;
}

/** The composer's model picker: trigger, menu and, open on Model, the flyout with every engine in its rail. */
function Picker() {
  const trigger = useRef<HTMLButtonElement>(null);
  const modelRow = useRef<HTMLButtonElement>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [flyoutAnchor, setFlyoutAnchor] = useState<HTMLButtonElement | null>(null);
  const open = state !== 'switched';
  useLayoutEffect(() => { if (open) setMenuAnchor(trigger.current); }, []);
  useLayoutEffect(() => { if (menuAnchor && modelRow.current) setFlyoutAnchor(modelRow.current); });
  return (
    <div data-model-picker className="relative min-w-0">
      <button
        ref={trigger}
        type="button"
        title={[label(agent.engine), agent.name, agent.effort].join(' · ')}
        aria-label={`${label(agent.engine)} ${agent.name}, reasoning ${agent.effort.toLowerCase()}`}
        aria-expanded={open}
        aria-haspopup="menu"
        className={`flex h-6.5 shrink-0 items-center gap-1 rounded-md px-1.5 transition-colors duration-150 ${open ? 'bg-selection text-content' : 'text-content/85 hover:bg-selection-hover hover:text-content'}`}
      >
        {mark(agent.engine, 'size-4 shrink-0')}
        <span className="whitespace-nowrap text-[11px]">{agent.name}</span>
        <span className="shrink-0 whitespace-nowrap text-[11px] text-content/50">{agent.effort}</span>
        <ChevronDown className={`size-3 shrink-0 text-content/50 transition-transform duration-150 ${open ? 'rotate-180' : ''}`} strokeWidth={1.75} />
      </button>
      {menuAnchor ? (
        <Popover anchor={menuAnchor} side="top" width={250} onDismiss={() => {}} role="menu" aria-label="Model and settings" data-model-picker className="p-1 font-sans">
          <button type="button" role="menuitem" aria-haspopup="menu" className={rowClass(false)}>
            <span className="min-w-0 flex-1">Reasoning</span>
            <span className="min-w-0 max-w-28 truncate text-content/55">{agent.effort}</span>
            <ChevronRight className="size-3.5 shrink-0 text-content/45" strokeWidth={1.75} />
          </button>
          <button ref={modelRow} type="button" role="menuitem" aria-haspopup="menu" aria-expanded title={working ? `${AGENT} is working: another engine's models wait for this turn to end.` : 'Another engine\'s model switches from the next turn, in a new session.'} className={rowClass(true)}>
            <span className="min-w-0 flex-1">Model</span>
            <span className="flex min-w-0 max-w-36 items-center gap-1 text-content/55">
              {mark(agent.engine, 'size-3.5 shrink-0')}
              <span className="min-w-0 truncate">{agent.name}</span>
            </span>
            <ChevronRight className="size-3.5 shrink-0 text-content/45" strokeWidth={1.75} />
          </button>
        </Popover>
      ) : null}
      {menuAnchor && flyoutAnchor ? <Flyout anchor={flyoutAnchor} /> : null}
    </div>
  );
}

/**
 * ModelFlyout with every engine in the provider rail (RAIL_WIDTH 48, MODEL_MENU_WIDTH 310). The tab
 * that is browsed has the selection fill; the list names its engine with MonoCode's group label,
 * "current" for the agent's own. Another engine's list ends with what a pick does, in the flyout's
 * quiet hint type; one that cannot be picked now says why and its rows are MonoCode's disabled rows.
 */
function Flyout({ anchor }: { anchor: HTMLButtonElement }) {
  const engine = ENGINES.find(e => e.kind === tab)!;
  const own = tab === agent.engine;
  const blocked = !own && working;
  const highlightedId = own ? agent.model : engine.models[1]?.id;
  return (
    <Popover anchor={anchor} side="right" gap={-4} width={310 + 48} maxHeight={420} layer={LAYER.submenu} onDismiss={() => {}} role="dialog" aria-label="Models" data-model-picker className="flex min-h-0 flex-row overflow-hidden font-sans">
      <div role="tablist" aria-label="Engines" aria-orientation="vertical" className="flex shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-stroke py-1.5" style={{ width: 48 }}>
        {ENGINES.map(e => {
          const selected = e.kind === tab;
          const name = e.kind === agent.engine ? `${e.label}, current` : e.installed ? e.label : `${e.label}, not installed`;
          return (
            <button key={e.kind} type="button" role="tab" aria-selected={selected} aria-label={name} title={name} className={`grid size-8 shrink-0 place-items-center rounded-lg transition-colors duration-100 ${selected ? 'bg-selection text-content' : 'text-content/70 hover:bg-content/5 hover:text-content'}`}>
              {mark(e.kind, 'size-4')}
            </button>
          );
        })}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <label className="flex shrink-0 items-center gap-2 border-b border-stroke px-3 py-2.5 text-content/50">
          <Search className="size-3.5 shrink-0" strokeWidth={1.75} />
          <input type="text" placeholder="Search or type a model id" aria-label="Search models" className="min-w-0 flex-1 bg-transparent text-[13px] text-content outline-none placeholder:text-content/40" />
        </label>
        <div role="listbox" aria-label="Models" className="min-h-0 flex-1 overflow-y-auto overscroll-none p-1">
          <div className="px-2.5 pb-1 pt-2 text-[10px] font-medium uppercase tracking-wide text-content/40">{own ? `${engine.label} · current` : engine.label}</div>
          {engine.installed ? engine.models.map(m => {
            const selected = own && m.id === agent.model;
            const highlighted = !blocked && m.id === highlightedId;
            return (
              <div key={m.id || 'default'} className={`flex h-8 items-center rounded-lg px-1 ${blocked ? 'text-content/30' : highlighted ? 'bg-selection text-content' : 'text-content hover:bg-content/5'}`}>
                <button type="button" role="option" aria-selected={selected} aria-disabled={blocked || undefined} className="flex min-w-0 flex-1 items-center gap-2 px-1.5 text-left text-[13px]">
                  <span className="min-w-0 flex-1 truncate">{m.label}</span>
                  {m.hint ? <span className="max-w-28 shrink-0 truncate text-[11px] text-content/40">{m.hint}</span> : null}
                </button>
                <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center">
                  {selected ? <Check className="size-3.5 text-content/55" strokeWidth={2} /> : null}
                </span>
              </div>
            );
          }) : null}
          {!engine.installed ? (
            <p className="px-2 py-2 text-[12px] text-content/50">{engine.label} is not installed, so {AGENT} cannot switch to it. Install it, then its models show here.</p>
          ) : blocked ? (
            <p className="px-2 py-2 text-[11px] leading-4 text-content/45">{AGENT} is working. Another engine's model can be picked once this turn ends.</p>
          ) : !own ? (
            <p className="px-2 py-2 text-[11px] leading-4 text-content/45">Picking one switches {AGENT} to {engine.label} from the next turn, in a new session that starts from a summary of this one. Its name, memory, issues and channels stay.</p>
          ) : null}
        </div>
      </div>
    </Popover>
  );
}

/** A one-line user message: UserMessageBlock's markup (web/panes/Transcript.tsx), classes unchanged. */
function You({ id, text, ts }: { id: string; text: string; ts: number }) {
  const time = new Date(ts).toTimeString().slice(0, 5);
  return (
    <div data-prompt-anchor={id} className="user-message-row group/usermsg flex flex-col items-end overflow-visible pl-14 pr-4 pb-5 pt-1.5">
      <div className="user-message-hover-zone flex w-fit min-w-0 max-w-full flex-col items-end overflow-visible">
        <div data-chat-message={id} data-chat-message-role="user" className="user-message-bubble relative w-fit min-w-0 max-w-[min(100%,36rem)] rounded-full bg-content/10 px-3 py-2 font-sans text-content transition-[background-color] duration-200">
          <pre className="line-clamp-4 min-w-0 whitespace-pre-wrap break-words font-sans text-sm">{text}</pre>
        </div>
        <div className="user-message-actions flex items-center gap-1 px-3 pt-1">
          <time dateTime={new Date(ts).toISOString()} className="ml-1 font-sans text-xs text-content/40">{time}</time>
        </div>
      </div>
    </div>
  );
}

/** The agent's prose: TurnItemView's frame and Markdown's wrapper, classes unchanged. */
function Prose({ children }: { children: ReactNode }) {
  return (
    <div data-chat-message-role="assistant" className={`min-w-0 ${EDGE} pb-1 pt-3 text-content`}>
      <div className="agent-markdown min-w-0 font-sans text-sm leading-6"><p>{children}</p></div>
    </div>
  );
}

/**
 * The switch, between the turns: the transcript's note row (EDGE, py-2, quiet text-sm) with
 * DelegationRow's name chip, the engine's mark and name in the stronger quiet tone. One line; no card,
 * divider, shadow or stripe. Its hover title has the models and what the new session starts from.
 */
function SwitchRow() {
  return (
    <div data-engine-switch className={`${EDGE} py-2`}>
      <p title={`From ${label(before.engine)} (${before.name}) to ${label(after.engine)} (${after.name}). The new session starts from a summary of the old one.`} className="min-w-0 truncate font-sans text-sm text-content/50">
        Switched to <span className="inline-flex items-center gap-1 align-[-2px] text-content/70">{mark(after.engine, 'size-3.5')}{label(after.engine)}</span>, new session
      </p>
    </div>
  );
}

/** The transcript's edge padding, EDGE in web/panes/PeerMessages.tsx (inlined: importing that file pulls the whole transcript in). */
const EDGE = 'pl-[46px] pr-4';

const T = Date.UTC(2026, 11, 2, 9, 14);
function Transcript() {
  return (
    <div className="mx-auto w-full max-w-3xl pb-4 pt-2">
      <You id="m1" ts={T} text="The orders migration fails on staging. Can you find out why?" />
      <Prose>Found it: <code>orders.total</code> is <code>numeric(10,2)</code> on staging, but the script casts it to <code>int</code>, so totals over 21,474,836.47 overflow. I changed the cast and added a test for the rounding on branch <code>fix/orders-total-cast</code>.</Prose>
      {state === 'switched' ? (
        <>
          <SwitchRow />
          <You id="m2" ts={T + 6 * 60_000} text="Run the migration on the staging copy and give me the row counts." />
          <Prose>Ran it against the staging copy: 48,120 orders migrated, none failed, and the rounding test passes. The counts per table are in the pull request.</Prose>
        </>
      ) : null}
    </div>
  );
}

/** The composer, as in ACH-142's demo: a frame with the message box and the model trigger. */
function Composer() {
  return (
    <div className="mx-auto w-full max-w-3xl px-4">
      <div className="flex flex-col gap-2 rounded-xl bg-content/3 p-3">
        <div className="min-h-12 text-[13px] text-content/40">{working ? `Queue a message for ${AGENT}…` : `Message ${AGENT}…`}</div>
        <div className="flex items-center gap-1"><Picker /></div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <div className="body-glass flex min-h-screen w-screen flex-col font-sans text-content">
    {/* The picker opens upward over the transcript, as in an agent's pane. */}
    <div className={state === 'switched' ? 'pt-2' : 'pt-48'}><Transcript /></div>
    <Composer />
  </div>,
);
