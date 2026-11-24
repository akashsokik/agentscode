/**
 * A Mac's agent browser tabs seen from a paired Mac (ACH-96, ACH-D131, ACH-D140;
 * docs/ACH-96-remote-browser.md). The rules both Macs and the page share, without Node or Electron.
 */
import type { BrowserTabState } from './browser.ts';

/** The fields of an agent `remoteBrowserTabs` needs. */
export interface TabOwner {
  id: string;
  role: string;
}

/**
 * Whether a paired device may see and stream this tab (section 4, rules 1 and 2): an agent's tab,
 * of an agent this Mac has, that is not the SuperAgent. The user's own tabs (no agent) and the
 * SuperAgent's never leave this Mac. The tab list, the feed and the stream socket all ask this.
 */
export function remoteTabAllowed(tab: Pick<BrowserTabState, 'agentId'>, agents: readonly TabOwner[]): 'ok' | 'not-an-agent-tab' | 'super-not-allowed' {
  if (!tab.agentId) return 'not-an-agent-tab';
  const owner = agents.find(agent => agent.id === tab.agentId);
  if (!owner) return 'not-an-agent-tab';
  return owner.role === 'super' ? 'super-not-allowed' : 'ok';
}

/** A tab as a paired device sees it: without who took it over here (that is this Mac's list of devices). */
export function remoteTabState(tab: BrowserTabState): BrowserTabState {
  const { takenBy: _takenBy, ...rest } = tab;
  return rest;
}

/** The tabs a paired device may see, as it sees them. */
export function remoteBrowserTabs(tabs: Iterable<BrowserTabState>, agents: readonly TabOwner[]): BrowserTabState[] {
  return [...tabs].filter(tab => remoteTabAllowed(tab, agents) === 'ok').map(remoteTabState);
}

// ---- The stream (S9.2): /ws/browser/:tabId on the remote listener ----

/** The spike's conditions (section 7) and section 4's limits. */
export const STREAM = {
  /** About 15 fps: at least this long between acks. */
  minAckMs: 66,
  /** JPEG quality, within the spike's 60-70. */
  quality: 65,
  maxWidth: 1600,
  maxHeight: 1200,
  /** Before any viewer says its size. */
  defaultWidth: 1280,
  defaultHeight: 800,
  /** No frame for this long: a screenshot, and again every this long, while none comes (option B). */
  fallbackMs: 2000,
  /** A frame is acked only while every viewer socket has less than this waiting. */
  viewerBuffer: 256 * 1024,
  /** Limits on what a viewer sends. */
  inputBytes: 4096,
  textChars: 2000,
  maxPayload: 64 * 1024,
  /** Viewer sockets per tab per device, and per device. */
  perTabPerDevice: 2,
  perDevice: 4,
  /** A driving device with no socket left on the tab for this long hands it back. */
  handBackMs: 60_000,
} as const;

/** CDP's modifier bits. */
export const MODS = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;

export type MouseButton = 'none' | 'left' | 'middle' | 'right';
export type NavOp = 'navigate' | 'back' | 'forward' | 'reload' | 'stop';

/** Input a viewer sends; only the device that took the tab over gets it through. Positions are in frame pixels. */
export type RemoteInput =
  | { t: 'mouse'; kind: 'move' | 'down' | 'up'; x: number; y: number; button: MouseButton; clicks: number; mods: number }
  | { t: 'wheel'; x: number; y: number; dx: number; dy: number }
  | { t: 'key'; kind: 'down' | 'up'; key: string; code: string; mods: number }
  | { t: 'text'; text: string }
  | { t: 'nav'; op: NavOp; url?: string };

/** Everything a viewer may send (section 6). */
export type ViewerMessage =
  | RemoteInput
  | { t: 'take-over' }
  | { t: 'hand-back' }
  /** The viewer's pane in CSS pixels and its devicePixelRatio, for the frame size. */
  | { t: 'size'; w: number; h: number; dpr: number };

/** Who drives the tab, as one viewer sees it: that viewer's Mac, the person at the tab's Mac, another paired Mac, or nobody (the agent). */
export type Controller = 'you' | 'host' | 'device' | null;
/** How the pixels come: the screencast, or a screenshot every 2 s because it went quiet while the page changed. */
export type StreamMode = 'live' | 'screenshots';

/** What the host sends a viewer besides binary frames (JPEG bytes). */
export type HostMessage =
  | { t: 'state'; tab: BrowserTabState; controller: Controller; stream: StreamMode }
  | { t: 'notice'; text: string }
  | { t: 'closed' };

export const INPUT_TYPES: ReadonlySet<string> = new Set(['mouse', 'wheel', 'key', 'text', 'nav']);

const num = (v: unknown, min: number, max: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);
const int = (v: unknown, min: number, max: number): number | null => (Number.isInteger(v) ? num(v, min, max) : null);

/**
 * A viewer's message, checked: its size, its type and every field. Null for anything else, which
 * the host drops. A key that would reach the host app rather than the page is dropped too
 * (blockedRemoteKey).
 */
export function parseViewerMessage(raw: string): ViewerMessage | null {
  if (typeof raw !== 'string' || raw.length > STREAM.inputBytes || new TextEncoder().encode(raw).length > STREAM.inputBytes) return null;
  let m: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    m = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  switch (m.t) {
    case 'take-over':
    case 'hand-back':
      return { t: m.t };
    case 'size': {
      const w = num(m.w, 1, 10_000);
      const h = num(m.h, 1, 10_000);
      const dpr = num(m.dpr, 0.25, 8);
      return w === null || h === null || dpr === null ? null : { t: 'size', w, h, dpr };
    }
    case 'mouse': {
      const x = num(m.x, 0, 10_000);
      const y = num(m.y, 0, 10_000);
      const clicks = int(m.clicks ?? 0, 0, 3);
      const mods = int(m.mods ?? 0, 0, 15);
      const kind = m.kind === 'move' || m.kind === 'down' || m.kind === 'up' ? m.kind : null;
      const button: MouseButton = m.button === 'left' || m.button === 'middle' || m.button === 'right' ? m.button : 'none';
      return x === null || y === null || clicks === null || mods === null || !kind ? null : { t: 'mouse', kind, x, y, button, clicks, mods };
    }
    case 'wheel': {
      const x = num(m.x, 0, 10_000);
      const y = num(m.y, 0, 10_000);
      const dx = num(m.dx, -10_000, 10_000);
      const dy = num(m.dy, -10_000, 10_000);
      return x === null || y === null || dx === null || dy === null ? null : { t: 'wheel', x, y, dx, dy };
    }
    case 'key': {
      const kind = m.kind === 'down' || m.kind === 'up' ? m.kind : null;
      const key = typeof m.key === 'string' && m.key.length >= 1 && m.key.length <= 32 ? m.key : null;
      const code = typeof m.code === 'string' && /^[A-Za-z0-9]{0,32}$/.test(m.code) ? m.code : null;
      const mods = int(m.mods ?? 0, 0, 15);
      if (!kind || key === null || code === null || mods === null || blockedRemoteKey(key, code, mods)) return null;
      return { t: 'key', kind, key, code, mods };
    }
    case 'text': {
      const text = typeof m.text === 'string' && m.text.length >= 1 && m.text.length <= STREAM.textChars ? m.text : null;
      return text === null ? null : { t: 'text', text };
    }
    case 'nav': {
      const op = m.op === 'navigate' || m.op === 'back' || m.op === 'forward' || m.op === 'reload' || m.op === 'stop' ? m.op : null;
      if (!op) return null;
      if (op !== 'navigate') return { t: 'nav', op };
      const url = typeof m.url === 'string' && m.url.trim() && m.url.length <= 2048 ? m.url : null;
      return url === null ? null : { t: 'nav', op, url };
    }
    default:
      return null;
  }
}

/** Keys a host app reads with Ctrl: its own shortcuts (electron/browser.ts appShortcut and the tab keys), the clipboard, quitting and hiding. */
const CTRL_BLOCKED: ReadonlySet<string> = new Set([
  'Tab', 'Backquote', 'KeyC', 'KeyV', 'KeyX', 'KeyW', 'KeyK', 'KeyN', 'KeyB', 'KeyJ', 'KeyR', 'KeyL', 'KeyQ', 'KeyH', 'KeyM',
  'Comma', 'BracketLeft', 'BracketRight', 'Enter', 'NumpadEnter',
  'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
]);

/**
 * A key a viewer may never send (section 4, rule 5): with Cmd held, anything, since a key the page
 * leaves unhandled goes on to the host app's menus (Cmd+Q, Cmd+W) and PodCode's own shortcuts on an
 * unattended Mac; with Ctrl, the host app's shortcuts and the clipboard (no copy or paste across
 * Macs). The page does not get these either.
 */
export function blockedRemoteKey(_key: string, code: string, mods: number): boolean {
  if (mods & MODS.meta) return true;
  return Boolean(mods & MODS.ctrl) && CTRL_BLOCKED.has(code);
}

/** Virtual key codes for keys that are not a letter or digit. */
const KEY_CODES: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Pause: 19, CapsLock: 20, Escape: 27, ' ': 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  Meta: 91, F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
};

/** A viewer's key as CDP's Input.dispatchKeyEvent takes it: printable keys type their text; nothing names an editor command. */
export function remoteKeyEvent(input: Extract<RemoteInput, { t: 'key' }>): { type: 'keyDown' | 'rawKeyDown' | 'keyUp'; key: string; code: string; windowsVirtualKeyCode: number; modifiers: number; text?: string; unmodifiedText?: string } {
  const letter = /^Key([A-Z])$/.exec(input.code)?.[1];
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(input.code)?.[1];
  const windowsVirtualKeyCode = letter ? letter.charCodeAt(0) : digit ? digit.charCodeAt(0) : KEY_CODES[input.key] ?? 0;
  const base = { key: input.key, code: input.code, windowsVirtualKeyCode, modifiers: input.mods };
  if (input.kind === 'up') return { type: 'keyUp', ...base };
  const printable = [...input.key].length === 1 && !(input.mods & (MODS.ctrl | MODS.meta));
  const text = input.key === 'Enter' ? '\r' : printable ? input.key : undefined;
  return text === undefined ? { type: 'rawKeyDown', ...base } : { type: 'keyDown', ...base, text, unmodifiedText: text };
}

/** The last image a viewer was sent, and the CSS size of the page area it shows. */
export interface FrameGeometry {
  width: number;
  height: number;
  cssWidth: number;
  cssHeight: number;
}

/** A position in frame pixels as the page's CSS pixels, inside the viewport. */
export function frameToCss(x: number, y: number, frame: FrameGeometry): { x: number; y: number } {
  const sx = frame.width > 0 ? frame.cssWidth / frame.width : 1;
  const sy = frame.height > 0 ? frame.cssHeight / frame.height : 1;
  const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), Math.max(max - 1, 0));
  return { x: clamp(x * sx, frame.cssWidth), y: clamp(y * sy, frame.cssHeight) };
}

/** The screencast's size for the viewers: the largest pane in device pixels, capped at 1600x1200. */
export function streamSize(viewers: readonly { w: number; h: number; dpr: number }[]): { maxWidth: number; maxHeight: number } {
  if (!viewers.length) return { maxWidth: STREAM.defaultWidth, maxHeight: STREAM.defaultHeight };
  const w = Math.max(...viewers.map(v => Math.round(v.w * v.dpr)));
  const h = Math.max(...viewers.map(v => Math.round(v.h * v.dpr)));
  return { maxWidth: Math.min(STREAM.maxWidth, Math.max(200, w)), maxHeight: Math.min(STREAM.maxHeight, Math.max(150, h)) };
}

/** A JPEG's width and height, from its SOF marker; null when it is not one. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) { i++; continue; }
    const marker = bytes[i + 1];
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    if (marker >= 0xc0 && marker <= 0xc3) return { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
    i += 2 + len;
  }
  return null;
}
