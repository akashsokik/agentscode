import { useSyncExternalStore } from 'react';
import type { DesktopPairing } from '../../shared/machines.ts';
import { openSettings } from '../layout.ts';
import { readLink } from './machines.ts';

/**
 * A podcode:// pairing link opened from outside the app (ACH-90): main checks it and hands it over
 * the preload bridge, and it opens Settings > Machines > Add a machine at step 2 with the link filled
 * in (MachinesSettings' `link`). The Local Network gate there still applies (ACH-D125). `nonce`
 * changes with each link, so the form starts afresh for a new one.
 */
export interface OpenedPairingLink {
  link: string | null;
  nonce: number;
}

let opened: OpenedPairingLink = { link: null, nonce: 0 };
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Show this link in Settings > Machines > Add a machine; anything that is not a pairing link is ignored. */
export function openPairingLink(link: unknown): boolean {
  if (typeof link !== 'string' || !readLink(link).ok) return false;
  opened = { link, nonce: opened.nonce + 1 };
  emit();
  openSettings('machines');
  return true;
}

export function pairingLinkOpened(): OpenedPairingLink {
  return opened;
}

/** The form has the link now: forget it, so coming back to Machines later starts with no form open. */
export function clearPairingLink(): void {
  if (!opened.link) return;
  opened = { ...opened, link: null };
  emit();
}

export function usePairingLink(): OpenedPairingLink {
  return useSyncExternalStore(subscribe, pairingLinkOpened, pairingLinkOpened);
}

/** Listen to the desktop app's bridge; a browser tab has none. */
export function listenForPairingLinks(desktop: Partial<DesktopPairing> | null | undefined): void {
  desktop?.onPairingLink?.(link => { openPairingLink(link); });
}

// globalThis is the window in a page; in tests (Node) it has none.
listenForPairingLinks((globalThis as unknown as { window?: { podcodeDesktop?: Partial<DesktopPairing> } }).window?.podcodeDesktop);
