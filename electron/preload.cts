/**
 * The desktop app's bridge to the page, as `window.podcodeDesktop`:
 * - `updates`, which the sidebar's update row reads (web/sidebar/SidebarUpdate.tsx);
 * - `browser`, the integrated browser's controls and events (web/browser.ts);
 * - `super`, the SuperAgent's menu bar item and system-wide shortcut (web/super.ts, electron/superTray.ts);
 * - `viewer`, so an open diagram or image viewer gets Cmd+Plus, Cmd+Minus and Cmd+0 (web/ui/ZoomViewer.tsx);
 * - `system`, the Machines page's Local Network settings button (ACH-88, ACH-D124);
 * - `onPairingLink`, podcode:// pairing links opened from outside the app (ACH-90).
 * The page is the PodCode server's own UI on 127.0.0.1; main.ts answers only that origin, and
 * browser tabs run without any preload. CommonJS because sandboxed preload scripts cannot be ES
 * modules; tsc compiles this .cts to preload.cjs.
 */
import type { DesktopBrowser } from '../shared/browser.ts';
import type { DesktopPairing, DesktopSystem } from '../shared/machines.ts';
import type { DesktopQuick, DesktopSuper, SuperCommand } from '../shared/superAgent.ts';
import type { DesktopUpdates, InstallResult, UpdateSnapshot } from '../shared/updates.ts';
import type { DesktopViewer } from '../shared/viewerKeys.ts';

const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

const updates: DesktopUpdates = {
  get: () => ipcRenderer.invoke('updates:get') as Promise<UpdateSnapshot>,
  install: () => ipcRenderer.invoke('updates:install') as Promise<InstallResult | undefined>,
  onChange(callback) {
    const listener = (_event: unknown, snapshot: UpdateSnapshot) => callback(snapshot);
    ipcRenderer.on('updates:changed', listener);
    return () => {
      ipcRenderer.removeListener('updates:changed', listener);
    };
  },
  check: () => ipcRenderer.invoke('updates:check') as Promise<void>,
  onShowAbout(callback) {
    const listener = () => callback();
    ipcRenderer.on('updates:about', listener);
    return () => {
      ipcRenderer.removeListener('updates:about', listener);
    };
  },
};

const browser: DesktopBrowser = {
  call: (op, args) => ipcRenderer.invoke('browser:call', op, args),
  onEvent(callback) {
    const listener = (_event: unknown, payload: Parameters<typeof callback>[0]) => callback(payload);
    ipcRenderer.on('browser:event', listener);
    return () => {
      ipcRenderer.removeListener('browser:event', listener);
    };
  },
};

const superAgent: DesktopSuper = {
  status: state => ipcRenderer.send('super:status', state),
  focus: () => ipcRenderer.send('super:focus'),
  onCommand(callback) {
    const listener = (_event: unknown, command: SuperCommand) => callback(command);
    ipcRenderer.on('super:command', listener);
    return () => {
      ipcRenderer.removeListener('super:command', listener);
    };
  },
};

/** The floating quick composer's window; main answers these only from that window. */
const quick: DesktopQuick = {
  fit: height => ipcRenderer.send('quick:fit', height),
  hide: () => ipcRenderer.send('quick:hide'),
  openInMain: agentId => ipcRenderer.send('quick:open', agentId),
  onShow(callback) {
    const listener = () => callback();
    ipcRenderer.on('quick:shown', listener);
    return () => {
      ipcRenderer.removeListener('quick:shown', listener);
    };
  },
};

const viewer: DesktopViewer = {
  captureZoomKeys: on => ipcRenderer.send('viewer:zoom-keys', Boolean(on)),
};
// A page going away (reload, navigation) takes its viewer with it; main also clears it on did-navigate.
(globalThis as unknown as { addEventListener(type: string, listener: () => void): void }).addEventListener('pagehide', () => ipcRenderer.send('viewer:zoom-keys', false));

const system: DesktopSystem = {
  openLocalNetworkSettings: () => ipcRenderer.invoke('system:local-network-settings') as Promise<boolean>,
};

// A pairing link main hands over (ACH-90). Listening starts with the preload, before the page's
// scripts: a link that arrives before the page subscribes waits here (the newest only).
let pairingWaiting: string | null = null;
let pairingHandler: ((link: string) => void) | null = null;
ipcRenderer.on('pairing:link', (_event: unknown, link: unknown) => {
  if (typeof link !== 'string') return;
  if (pairingHandler) pairingHandler(link);
  else pairingWaiting = link;
});
const onPairingLink: DesktopPairing['onPairingLink'] = callback => {
  pairingHandler = callback;
  const waiting = pairingWaiting;
  pairingWaiting = null;
  if (waiting) callback(waiting);
  return () => {
    if (pairingHandler === callback) pairingHandler = null;
  };
};

contextBridge.exposeInMainWorld('podcodeDesktop', { updates, browser, super: superAgent, quick, viewer, system, onPairingLink });
