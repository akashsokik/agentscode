// ACH-179: the clipboard copy behind copyText (web/clipboard.ts), free of the app's store and the DOM's
// types, so it is tested on its own.

/** What a copy writes to: the browser's clipboard, or a stand-in in tests. */
export type ClipboardWriter = { writeText(text: string): Promise<void> };
/** How a copy says what happened: the app's toast. */
export type Notify = (text: string, tone: 'error' | 'info') => void;

/** The browser's clipboard, where there is one (none on an insecure origin or in an old webview). */
export function browserClipboard(): ClipboardWriter | undefined {
  return (globalThis as { navigator?: { clipboard?: ClipboardWriter } }).navigator?.clipboard;
}

/**
 * Copy `text` and say so: "Copied ACH-12." (info), or "Couldn't copy ACH-12." (error) when there is no
 * clipboard or it refuses. `what` names the thing copied. Never rejects. True when it was copied.
 */
export async function copyTextWith(text: string, what: string, clipboard: ClipboardWriter | undefined, notify: Notify): Promise<boolean> {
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
