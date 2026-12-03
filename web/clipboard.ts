import { toast } from './store.ts';

/** What copyText writes to: the browser's clipboard, or a stand-in in tests. */
export type ClipboardWriter = { writeText(text: string): Promise<void> };
/** How copyText says what happened: the app's toast. */
export type Notify = (text: string, tone: 'error' | 'info') => void;

/**
 * Copy text for a menu row or icon button and say so with the app's toast (ACH-179): "Copied ACH-12."
 * or, when the clipboard is missing or refuses, "Couldn't copy ACH-12.". `what` names the thing copied.
 * Never rejects, so a refused clipboard is not an unhandled rejection. True when it was copied.
 */
export async function copyText(text: string, what: string, clipboard: ClipboardWriter | undefined = globalThis.navigator?.clipboard, notify: Notify = toast): Promise<boolean> {
  try {
    if (!clipboard) throw new Error('No clipboard here.');
    await clipboard.writeText(text);
  } catch {
    notify(`Couldn't copy ${what}.`, 'error');
    return false;
  }
  notify(`Copied ${what}.`, 'info');
  return true;
}
