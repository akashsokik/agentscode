// ACH-201: the main window's renderer errors, from Electron main to the server, so /api/health can say
// the app failed to render (a blank window still redeems its socket ticket, so `window` alone is no
// proof: ACH-N160, ACH-N163). The log itself is electron/rendererErrors.ts.

/** The utility-process message that carries the last uncaught renderer error (or null when a new page load cleared it). */
export const RENDERER_ERROR_MESSAGE = 'podcode:renderer-error';

/** The last uncaught error of the main window's current page, as /api/health reports it. */
export interface RendererError {
  /** 'uncaught': an exception nothing caught ("Uncaught TypeError: ..."); 'gone': the renderer process ended. */
  kind: 'uncaught' | 'gone';
  message: string;
  /** Script and line, when Chromium gives them. */
  source?: string;
  /** When it happened (ISO). */
  at: string;
}

/** A message from Electron main, checked: the error it carries, null to clear, or undefined when it is not one. */
export function rendererErrorFrom(message: unknown): RendererError | null | undefined {
  const m = message as { type?: unknown; error?: unknown } | null;
  if (!m || m.type !== RENDERER_ERROR_MESSAGE) return undefined;
  if (m.error === null) return null;
  const e = m.error as Partial<RendererError> | undefined;
  if (!e || (e.kind !== 'uncaught' && e.kind !== 'gone') || typeof e.message !== 'string' || typeof e.at !== 'string') return undefined;
  return { kind: e.kind, message: e.message.slice(0, 2000), at: e.at, ...(typeof e.source === 'string' ? { source: e.source.slice(0, 500) } : {}) };
}
