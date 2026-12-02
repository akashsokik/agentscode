/**
 * A browser tab. In the desktop app the page itself is a native view main lays over this pane's
 * body (electron/browser.ts); the pane keeps it at the body's bounds every frame, hides it when
 * the tab leaves the screen, and shows a still of it while a dialog or menu is open over it.
 * In a plain browser tab, localhost pages show in an iframe and anything else opens outside.
 */
import { useEffect, useRef, useState, type CompositionEvent as ReactCompositionEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type WheelEvent as ReactWheelEvent } from 'react';
import { isLocalUrl, normalizeAddress, type BrowserTabState } from '../../shared/browser.ts';
import { browserCall, coveredBy, HAS_NATIVE_BROWSER, onAddressFocus, primeBrowserTab, useBrowserTab } from '../browser.ts';
import { useApp } from '../store.ts';
import { ChevronLeft, ChevronRight, Code, ExternalLink, Globe, RefreshCw, X } from '../mono/icons.tsx';
import { Empty, HeaderButton, TextButton } from '../ui/common.tsx';
import { PaneFrame, type PaneChrome } from './PaneFrame.tsx';
import { friendlyMachineName } from '../../shared/machineName.ts';
import { useMachines } from '../remote/machinesStore.ts';
import { sendRemoteInput, setRemoteDriving, sizeRemoteTab, useRemoteTab, watchRemoteTab } from '../remoteBrowser.ts';
import { splitRemoteId, type MachineView } from '../../shared/machines.ts';
import { MODS } from '../../shared/remoteBrowser.ts';
import { canDo } from '../remote/machines.ts';
import { watchBrowserGeometry } from './browserVisibility.ts';

interface Props {
  id: string;
  url: string;
  agentId: string | null;
  chrome: PaneChrome;
  presented: boolean;
}

/** The part of the body no floating panel covers: the right panel floats over panes below 1280px. */
function visibleRect(body: HTMLElement): DOMRect {
  const rect = body.getBoundingClientRect();
  const panel = document.querySelector<HTMLElement>('aside[aria-label="Panel"]');
  if (panel && getComputedStyle(panel).position === 'absolute') {
    const p = panel.getBoundingClientRect();
    if (p.left < rect.right && p.right > rect.left && p.width > 0) return new DOMRect(rect.x, rect.y, Math.max(0, p.left - rect.x), rect.height);
  }
  return rect;
}

function AddressBar({ id, url, onSubmit, readOnly = false }: { id: string; url: string; onSubmit: (value: string) => void; /** A paired Mac's tab you are not driving. */ readOnly?: boolean }) {
  const [draft, setDraft] = useState(url);
  const [editing, setEditing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!editing) setDraft(url);
  }, [url, editing]);
  useEffect(() => onAddressFocus(target => {
    if (target !== id) return;
    input.current?.focus();
    input.current?.select();
  }), [id]);
  // A new blank tab starts with the caret in its address bar.
  useEffect(() => {
    if (!url) input.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit(draft);
    setEditing(false);
    input.current?.blur();
  };
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-1">
      <input
        ref={input}
        value={draft}
        // Typed text only once it differs from the page's address (web/unsent.ts).
        data-unsent-baseline={url}
        onChange={e => { setDraft(e.target.value); setEditing(true); }}
        onFocus={e => { setEditing(true); e.currentTarget.select(); }}
        onBlur={() => setEditing(false)}
        onKeyDown={e => { if (e.key === 'Escape') { setDraft(url); setEditing(false); e.currentTarget.blur(); } }}
        spellCheck={false}
        readOnly={readOnly}
        aria-label="Address"
        placeholder="Type an address, like localhost:3000"
        className="h-6 min-w-0 flex-1 rounded-md border border-transparent bg-content/5 px-2 font-mono text-[11.5px] font-normal text-content/80 outline-none placeholder:font-sans placeholder:text-content/35 focus:border-content/15 focus:bg-background-base"
      />
    </form>
  );
}

function DriverBar({ tab, place, note, noteFirst = false, onToggle }: {
  tab: BrowserTabState;
  /** A paired Mac's tab: that Mac's friendly name, so the bar reads "Ada on Mac mini" (ACH-96). */
  place?: string;
  /** Quiet words at the bar's end: the stream's state, or the signed-in notice while you drive. */
  note?: ReactNode;
  /** The note must show whole (the signed-in notice, ACH-D140): the sentence before it gives way. */
  noteFirst?: boolean;
  onToggle?: () => void;
}) {
  const agent = useApp(s => s.snapshot?.agents.find(a => a.id === tab.agentId));
  if (!tab.agentId) return null;
  const name = agent?.name ?? 'An agent';
  const who = place ? `${name} on ${place}` : name;
  return (
    <div className="flex h-7 shrink-0 items-center gap-2 border-b border-stroke px-3 font-sans text-[11.5px] text-content/55">
      <span className={`size-1.5 shrink-0 rounded-full ${tab.driving && !tab.paused ? 'bg-content/70' : 'bg-content/25'}`} />
      <span className="min-w-0 truncate">
        {tab.paused ? (tab.takenBy ? `${tab.takenBy} took over this tab` : `You have this tab. ${name} waits until you hand it back.`) : tab.driving ? `${who} is using this tab` : `${who}'s tab`}
      </span>
      {note ? <span data-browser-note className={noteFirst ? 'shrink-0 text-content/40' : 'min-w-0 shrink truncate text-content/40'}>{note}</span> : null}
      <TextButton className="ml-auto" onClick={onToggle ?? (() => void browserCall('pause', { id: tab.id, paused: !tab.paused }))}>
        {tab.paused ? 'Hand back' : 'Take over'}
      </TextButton>
    </div>
  );
}

function NativeBody({ id, tab, onRetry, presented }: { id: string; tab: BrowserTabState | undefined; onRetry: () => void; presented: boolean }) {
  const body = useRef<HTMLDivElement>(null);
  const [covered, setCovered] = useState(false);
  const coveredRef = useRef(false);
  // A still of the page while something covers it: null for none, '' when the capture came back empty.
  const [still, setStill] = useState<string | null>(null);
  const failure = tab?.failure ?? null;
  const blank = !tab?.url || tab.url === 'about:blank';
  const live = !failure && !blank;

  // Keep the view on the body's bounds while presented: panes split, columns drag, the terminal
  // grows, and none of that resizes the window. Hidden panes and documents do no geometry work.
  // While a dialog or menu covers the pane, the effect below hides the view once the still is up.
  useEffect(() => {
    const el = body.current;
    if (!el || !live) {
      void browserCall('hide', { id }).catch(() => {});
      return;
    }
    let last = '';
    return watchBrowserGeometry({
      presented,
      measure: () => {
        const r = visibleRect(el);
        const visible = r.width > 0 && r.height > 0;
        const isCovered = visible && coveredBy(r);
        if (isCovered !== coveredRef.current) {
          coveredRef.current = isCovered;
          setCovered(isCovered);
        }
        const key = isCovered ? 'covered' : visible ? `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}` : 'hidden';
        if (key !== last) {
          last = key;
          if (key === 'hidden') void browserCall('hide', { id }).catch(() => {});
          else if (key !== 'covered') void browserCall('show', { id, rect: { x: r.x, y: r.y, width: r.width, height: r.height } }).catch(() => {});
        }
      },
      hide: () => {
        if (last !== 'hidden') {
          last = 'hidden';
          void browserCall('hide', { id }).catch(() => {});
        }
        if (coveredRef.current) {
          coveredRef.current = false;
          setCovered(false);
        }
      },
      visibility: document,
      requestFrame: callback => requestAnimationFrame(callback),
      cancelFrame: frame => cancelAnimationFrame(frame),
    });
  }, [id, live, presented]);

  // Covered: take a still of the page as it is, put it in the view's place, then hide the view.
  useEffect(() => {
    if (!covered || !live || !presented || document.hidden) {
      setStill(null);
      return;
    }
    let cancelled = false;
    const done = (image: string | null) => {
      if (cancelled || document.hidden) return;
      setStill(image ?? '');
      void browserCall('hide', { id }).catch(() => {});
    };
    void browserCall<string | null>('capture', { id }).then(done, () => done(null));
    return () => { cancelled = true; };
  }, [covered, live, id, presented]);

  // Leaving the screen (another tab in this pane, or the pane closed) hides the view.
  useEffect(() => () => { void browserCall('hide', { id }).catch(() => {}); }, [id]);

  return (
    <div ref={body} className="relative min-h-0 flex-1 bg-background-base">
      {failure ? (
        <Empty icon={Globe} title="This page did not load" action={<TextButton onClick={onRetry}>Try again</TextButton>}>
          <span className="break-all">{failure}</span>
        </Empty>
      ) : blank ? (
        <Empty icon={Globe} title="New browser tab">Type an address above. Links to localhost from transcripts and terminals open here too.</Empty>
      ) : covered && still ? (
        <img src={still} alt="" className="absolute inset-0 size-full object-cover object-left-top" draggable={false} />
      ) : null}
    </div>
  );
}

function FallbackBody({ url, reloadKey }: { url: string; reloadKey: number }) {
  if (!url) return <Empty icon={Globe} title="New browser tab">Type a localhost address above to preview it here.</Empty>;
  if (!isLocalUrl(url)) {
    return (
      <Empty icon={Globe} title="Opens outside PodCode" action={<TextButton onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}>Open in your browser</TextButton>}>
        Only localhost pages show here when PodCode runs in a browser. The desktop app opens any page.
      </Empty>
    );
  }
  return <iframe key={reloadKey} src={url} title="Preview" className="min-h-0 w-full flex-1 border-0 bg-background-base" sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-modals" />;
}

/** A browser tab: this Mac's (a native view), or a paired Mac's agent's, drawn from that Mac's stream (ACH-96). */
export function BrowserPane(props: Props) {
  // By the tab's id, so a tab whose Mac or agent is gone here still says why it does not show.
  const machineId = splitRemoteId(props.id)?.machineId;
  return machineId ? <RemoteBrowserPane {...props} machineId={machineId} /> : <LocalBrowserPane {...props} />;
}

/** Why a paired Mac's tab cannot show now, in that Mac's state (ACH-88's words). */
function awayEmpty(machine: MachineView | undefined, name: string): ReactNode {
  if (!machine || machine.state === 'revoked') {
    return <Empty icon={Globe} title={`${name} revoked this machine`}>Its tabs stop showing here. Pair it again in Settings &gt; Machines.</Empty>;
  }
  // Connected, but its hello lacks `browser`: an older PodCode.
  const state = machine.state === 'connected' ? 'update-needed' : machine.state;
  return <Empty icon={Globe} title={`${name} is ${state === 'local-network-blocked' ? 'blocked by Local Network permission' : state === 'update-needed' ? 'on another PodCode' : 'unreachable'}`}>The tab stays open there. It shows here again when that machine answers.</Empty>;
}

/** CDP's modifier bits for a page event (shared/remoteBrowser.ts MODS). */
function mods(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? MODS.alt : 0) | (e.ctrlKey ? MODS.ctrl : 0) | (e.metaKey ? MODS.meta : 0) | (e.shiftKey ? MODS.shift : 0);
}

const BUTTONS = ['left', 'middle', 'right'] as const;

/**
 * A paired Mac's agent tab (ACH-96 S9.3): the same pane, header and driver bar as this Mac's tabs.
 * Its page is that Mac's frames, letterboxed; you watch until you take over, and only then do the
 * address bar, back, forward and reload, and your mouse and keys reach it. DevTools, the error
 * count and opening the page in your browser stay on that Mac. While you drive, the bar says
 * signed-in sessions there show here. That Mac decides who drives: this pane only follows it.
 */
function RemoteBrowserPane({ id, url, chrome, machineId }: Props & { machineId: string }) {
  const remote = useRemoteTab(id);
  const machine = useMachines().find(m => m.id === machineId);
  const place = machine ? friendlyMachineName(machine.name) : 'that machine';
  const tab = remote?.tab;
  const driving = Boolean(tab?.paused);
  const away = !machine || !canDo(machine, 'browser');
  const body = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const moving = useRef<{ x: number; y: number; mods: number } | null>(null);

  useEffect(() => (away ? undefined : watchRemoteTab(id)), [id, away]);
  useEffect(() => {
    const el = body.current;
    if (away || !el) return;
    const observer = new ResizeObserver(() => sizeRemoteTab(id, el.clientWidth, el.clientHeight));
    observer.observe(el);
    sizeRemoteTab(id, el.clientWidth, el.clientHeight);
    return () => observer.disconnect();
  }, [id, away]);

  const nav = (op: 'back' | 'forward' | 'reload' | 'stop') => sendRemoteInput(id, { t: 'nav', op });
  /** A point on the page in the frame's pixels (the image is letterboxed at the top of the body); `clamp` keeps one outside it on its edge. */
  const at = (clientX: number, clientY: number, clamp = false): { x: number; y: number } | null => {
    const img = image.current;
    if (!img || !img.naturalWidth || !img.naturalHeight) return null;
    const r = img.getBoundingClientRect();
    const scale = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
    const left = r.left + (r.width - img.naturalWidth * scale) / 2;
    let x = (clientX - left) / scale;
    let y = (clientY - r.top) / scale;
    if (clamp) {
      x = Math.min(Math.max(x, 0), img.naturalWidth - 1);
      y = Math.min(Math.max(y, 0), img.naturalHeight - 1);
    }
    return x >= 0 && y >= 0 && x < img.naturalWidth && y < img.naturalHeight ? { x: Math.round(x), y: Math.round(y) } : null;
  };
  /**
   * A press on the page, and its release wherever it happens (outside the pane too), so the button
   * is never left down on that Mac.
   */
  const press = (e: ReactMouseEvent) => {
    const p = at(e.clientX, e.clientY);
    if (!p) return;
    body.current?.focus();
    const button = BUTTONS[e.button] ?? 'none';
    const clicks = Math.min(Math.max(e.detail, 1), 3);
    sendRemoteInput(id, { t: 'mouse', kind: 'down', ...p, button, clicks, mods: mods(e) });
    const release = (up: MouseEvent) => {
      if (up.button !== e.button) return;
      window.removeEventListener('mouseup', release, true);
      sendRemoteInput(id, { t: 'mouse', kind: 'up', ...(at(up.clientX, up.clientY, true) ?? p), button, clicks, mods: mods(up) });
    };
    window.addEventListener('mouseup', release, true);
  };
  // Moves go at most once a frame.
  const move = (e: ReactMouseEvent) => {
    const p = at(e.clientX, e.clientY);
    if (!p) return;
    const pending = moving.current;
    moving.current = { ...p, mods: mods(e) };
    if (pending) return;
    requestAnimationFrame(() => {
      const last = moving.current;
      moving.current = null;
      if (last) sendRemoteInput(id, { t: 'mouse', kind: 'move', x: last.x, y: last.y, button: 'none', clicks: 0, mods: last.mods });
    });
  };
  const key = (kind: 'down' | 'up', e: ReactKeyboardEvent) => {
    // Cmd stays with this Mac (its shortcuts); that Mac would drop it anyway. Typing being composed goes as text.
    if (e.metaKey || e.nativeEvent.isComposing || e.key === 'Process' || e.key === 'Dead') return;
    e.preventDefault();
    sendRemoteInput(id, { t: 'key', kind, key: e.key, code: e.code, mods: mods(e) });
  };
  const input = driving ? {
    tabIndex: 0,
    onMouseDown: press,
    onMouseMove: move,
    onContextMenu: (e: ReactMouseEvent) => e.preventDefault(),
    onWheel: (e: ReactWheelEvent) => {
      const p = at(e.clientX, e.clientY);
      const line = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      if (p) sendRemoteInput(id, { t: 'wheel', ...p, dx: Math.round(e.deltaX * line), dy: Math.round(e.deltaY * line) });
    },
    onKeyDown: (e: ReactKeyboardEvent) => key('down', e),
    onKeyUp: (e: ReactKeyboardEvent) => key('up', e),
    onCompositionEnd: (e: ReactCompositionEvent) => { if (e.data) sendRemoteInput(id, { t: 'text', text: e.data.slice(0, 2000) }); },
  } : {};

  const title = (
    <div className="flex min-w-0 flex-1 items-center gap-0.5">
      <HeaderButton icon={ChevronLeft} label="Back" disabled={!driving || !tab?.canGoBack} onClick={() => nav('back')} />
      <HeaderButton icon={ChevronRight} label="Forward" disabled={!driving || !tab?.canGoForward} onClick={() => nav('forward')} />
      <HeaderButton icon={tab?.loading ? X : RefreshCw} label={tab?.loading ? 'Stop' : 'Reload'} disabled={!driving} onClick={() => nav(tab?.loading ? 'stop' : 'reload')} />
      <AddressBar id={id} url={tab?.url || url} onSubmit={value => { if (driving && value.trim()) sendRemoteInput(id, { t: 'nav', op: 'navigate', url: value.trim() }); }} readOnly={!driving} />
    </div>
  );
  const note = driving ? `Signed-in sessions on ${place} are visible here.`
    : remote?.stream === 'screenshots' ? 'Slow link: a screenshot every 2 s' : undefined;
  return (
    <PaneFrame chrome={chrome} title={title}>
      {tab && !away ? <DriverBar tab={tab} place={place} note={note} noteFirst={driving} onToggle={() => setRemoteDriving(id, !tab.paused)} /> : null}
      <div ref={body} {...input} className="relative min-h-0 flex-1 bg-background-base outline-none" data-remote-browser={remote?.stream ?? 'connecting'}>
        {away ? awayEmpty(machine, place)
          : remote?.frame ? <img ref={image} src={remote.frame} alt="" className="absolute inset-0 size-full object-contain object-top" draggable={false} />
          : <Empty icon={Globe} title={`Connecting to ${place}`}>Its tab shows here as soon as the first frame comes.</Empty>}
      </div>
    </PaneFrame>
  );
}

function LocalBrowserPane({ id, url, agentId, chrome, presented }: Props) {
  const tab = useBrowserTab(id);
  const [fallbackUrl, setFallbackUrl] = useState(url);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!HAS_NATIVE_BROWSER) return;
    void browserCall<BrowserTabState>('create', { id, url }).then(primeBrowserTab, () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const shownUrl = HAS_NATIVE_BROWSER ? (tab?.url && tab.url !== 'about:blank' ? tab.url : url) : fallbackUrl;
  const go = (value: string) => {
    const target = normalizeAddress(value);
    if (!target) return;
    if (HAS_NATIVE_BROWSER) void browserCall('navigate', { id, url: target }).catch(() => {});
    else setFallbackUrl(target);
  };
  const call = (op: string) => () => void browserCall(op, { id }).catch(() => {});
  const loading = Boolean(tab?.loading);

  const title = (
    <div className="flex min-w-0 flex-1 items-center gap-0.5">
      <HeaderButton icon={ChevronLeft} label="Back" disabled={!tab?.canGoBack} onClick={call('back')} />
      <HeaderButton icon={ChevronRight} label="Forward" disabled={!tab?.canGoForward} onClick={call('forward')} />
      <HeaderButton
        icon={loading ? X : RefreshCw}
        label={loading ? 'Stop' : 'Reload'}
        onClick={HAS_NATIVE_BROWSER ? call(loading ? 'stop' : 'reload') : () => setReloadKey(k => k + 1)}
      />
      <AddressBar id={id} url={shownUrl} onSubmit={go} />
    </div>
  );
  const actions = HAS_NATIVE_BROWSER ? (
    <>
      {tab?.errors ? (
        <button type="button" onClick={call('devtools')} title="Open DevTools to see them" className="shrink-0 rounded-md px-1.5 font-sans text-[11px] font-normal text-danger/85 hover:bg-content/8">
          {tab.errors} {tab.errors === 1 ? 'error' : 'errors'}
        </button>
      ) : null}
      <HeaderButton icon={Code} label="DevTools" onClick={call('devtools')} />
      <HeaderButton icon={ExternalLink} label="Open in your browser" disabled={!tab?.url || tab.url === 'about:blank'} onClick={call('external')} />
    </>
  ) : shownUrl ? (
    <HeaderButton icon={ExternalLink} label="Open in your browser" onClick={() => window.open(shownUrl, '_blank', 'noopener,noreferrer')} />
  ) : null;

  return (
    <PaneFrame chrome={chrome} title={title} actions={actions}>
      {tab && agentId ? <DriverBar tab={tab} /> : null}
      {HAS_NATIVE_BROWSER
        ? <NativeBody id={id} tab={tab} onRetry={() => go(shownUrl)} presented={presented} />
        : <FallbackBody url={fallbackUrl} reloadKey={reloadKey} />}
    </PaneFrame>
  );
}
