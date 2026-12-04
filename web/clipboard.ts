import { toast } from './store.ts';
import { browserClipboard, copyTextWith } from './copyTextWith.ts';

/**
 * Copy text for a menu row or icon button and say so with the app's toast (ACH-179): "Copied ACH-12.",
 * or "Couldn't copy ACH-12." when the clipboard is missing or refuses. `what` names the thing copied.
 * Never rejects, so a refused clipboard is no unhandled rejection. True when it was copied.
 */
export function copyText(text: string, what: string): Promise<boolean> {
  return copyTextWith(text, what, browserClipboard(), toast);
}
