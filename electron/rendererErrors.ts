import fs from 'node:fs';
import type { RendererError } from '../shared/rendererErrors.ts';

// ACH-201: the main window's renderer errors. Before this only browser tabs had a console hook
// (electron/browser.ts), so the blank-window builds of 2026-12-04 (two React copies, ACH-200) went
// unnoticed for an hour. Errors go to a log file in the user data dir; the last uncaught one of the
// current page goes to the server for /api/health, where the restart verifier reads it.

/** The log is cut back to its newest half past this size. */
export const RENDERER_LOG_MAX_BYTES = 1_000_000;

export interface RendererErrorLogOptions {
  /** The log file (renderer-errors.log in the user data dir). */
  file: string;
  /** The current page's last uncaught error changed: an error, or null for a new page load. */
  onChange?(error: RendererError | null): void;
  clock?: () => number;
  maxBytes?: number;
}

/**
 * Takes the main window's console-message, render-process-gone and navigation events (wired in
 * electron/main.ts; pure here, so tests drive it). Console errors are logged; an uncaught one
 * ("Uncaught ...", Chromium's text for an exception nothing caught) and a renderer that ended are the
 * page's last error, until the main frame loads a new page.
 */
export class RendererErrorLog {
  last: RendererError | null = null;
  private options: RendererErrorLogOptions;

  constructor(options: RendererErrorLogOptions) {
    this.options = options;
  }

  private now(): string {
    return new Date((this.options.clock ?? Date.now)()).toISOString();
  }

  /** A console message from the main window's page: errors are logged, uncaught ones become the last error. */
  console(level: string, message: string, sourceId?: string, line?: number): void {
    if (level !== 'error') return;
    const source = sourceId ? `${sourceId}:${line ?? 0}` : undefined;
    const at = this.now();
    this.write({ at, level: 'error', message: message.slice(0, 4000), ...(source ? { source } : {}) });
    if (/^Uncaught\b/.test(message)) this.set({ kind: 'uncaught', message: message.slice(0, 2000), at, ...(source ? { source } : {}) });
  }

  /** The renderer process ended. A clean exit (the window closing) is not an error. */
  gone(reason: string, exitCode?: number): void {
    if (reason === 'clean-exit') return;
    const at = this.now();
    const message = `The window's renderer stopped (${reason}${exitCode === undefined ? '' : `, exit code ${exitCode}`}).`;
    this.write({ at, level: 'gone', message });
    this.set({ kind: 'gone', message, at });
  }

  /** The main frame committed a new page (a load, a reload): its errors start afresh. */
  navigated(url: string): void {
    this.write({ at: this.now(), level: 'load', message: url });
    if (this.last) this.set(null);
  }

  private set(error: RendererError | null): void {
    this.last = error;
    this.options.onChange?.(error);
  }

  /** One JSON line; past the size cap, the older half goes. Never throws: logging must not break the window. */
  private write(entry: Record<string, string>): void {
    const { file } = this.options;
    const max = this.options.maxBytes ?? RENDERER_LOG_MAX_BYTES;
    try {
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
      if (fs.statSync(file).size > max) {
        const text = fs.readFileSync(file, 'utf8');
        const keep = text.slice(text.length - Math.floor(max / 2));
        fs.writeFileSync(file, keep.slice(keep.indexOf('\n') + 1));
      }
    } catch (err) {
      console.error('[renderer-errors] could not write the log:', (err as Error).message);
    }
  }
}
