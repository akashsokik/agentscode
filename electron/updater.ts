/**
 * Updates for the packaged app, from the GitHub Releases of akashsokik/agentscode (the `publish`
 * entry in package.json, which electron-builder writes into the app as app-update.yml).
 *
 * The app checks at launch and every few hours, without a word unless it finds something. A found
 * update shows in the sidebar as MonoCode's "Update to X" row (web/sidebar/SidebarUpdate.tsx),
 * which reads this module's snapshot through the preload bridge (electron/preload.cts). Clicking it
 * downloads the update with its progress in the row, then restarts into it (Windows NSIS, Linux AppImage).
 *
 * macOS can only swap the app in place when the running app carries the release's Developer ID
 * signature (Squirrel.Mac installs only an update signed like the running app). A local build
 * (signed "PodCode Dev" by the restart slot) or an unsigned one cannot: a click on its row says so
 * and offers the download (ACH-239), never nothing. Everything the updater does goes to
 * <dataDir>/logs/updater.log, since the installed app drops the main process's console.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { app, clipboard, dialog, shell, type BrowserWindow } from 'electron';
import electronUpdater, { type UpdateInfo } from 'electron-updater';
import { resolveDataDir } from '../server/dataDir.ts';
import { RotatingFile } from '../server/stallLog.ts';
import { downloadUrl, installBlockedReason, installRefusal, MAC_INSTALL_COMMAND, releaseNotesUrl, type InstallResult, type UpdateSnapshot } from '../shared/updates.ts';

const { autoUpdater } = electronUpdater;

/** How often a running app looks for a new release. */
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** Give the server and window a moment before the first check. */
const FIRST_CHECK_DELAY_MS = 10_000;

type Options = {
  /** The window to attach dialogs to, when there is one. */
  window: () => BrowserWindow | null;
  /** Stops the bundled server (and its agents) so the app can quit and install. */
  stopServer: () => Promise<void>;
};

let options: Options | null = null;
/** True when this app can install an update itself; false for a Mac build without the Developer ID. */
let canInstall = false;
/** Who signed the running Mac app, when that is why it cannot install. */
let signer: string | undefined;

/** The updater's own log (ACH-239): the installed app sends the main process's console nowhere. */
const logFile = new RotatingFile(path.join(resolveDataDir(), 'logs', 'updater.log'), 512 * 1024);
function log(level: 'info' | 'warn' | 'error', ...parts: unknown[]): void {
  const text = parts.map(p => (p instanceof Error ? p.message : typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)('[updater]', text);
  try { logFile.append(`${new Date().toISOString()} ${level}: ${text}\n`); } catch { /* a log that cannot be written must not stop an update */ }
}
const fileLogger = { info: (...a: unknown[]) => log('info', ...a), warn: (...a: unknown[]) => log('warn', ...a), error: (...a: unknown[]) => log('error', ...a), debug: () => {} };
let available: UpdateInfo | null = null;
let snapshot: UpdateSnapshot = { phase: 'idle', currentVersion: app.getVersion(), canInstall: false };
const listeners = new Set<(next: UpdateSnapshot) => void>();

function setSnapshot(next: Partial<UpdateSnapshot>): void {
  snapshot = { ...snapshot, ...next, currentVersion: app.getVersion(), canInstall, ...(canInstall ? {} : { signer }) };
  for (const listener of listeners) listener(snapshot);
}

/** The current update state, for the page. */
export function updateSnapshot(): UpdateSnapshot {
  return snapshot;
}

/** Calls back with every new update state; returns the unsubscribe function. */
export function onUpdateChange(listener: (next: UpdateSnapshot) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Who signed the running .app: its first Authority ("Developer ID Application: …", which Squirrel.Mac
 * needs, or "PodCode Dev" for a local build), "ad hoc" for an unsigned one, undefined if unknown.
 */
function signingAuthority(): Promise<string | undefined> {
  const bundle = path.resolve(process.execPath, '..', '..', '..');
  return new Promise(resolve => {
    execFile('codesign', ['-dv', '--verbose=2', bundle], { timeout: 10_000 }, (_error, stdout, stderr) => {
      const text = `${stdout}\n${stderr}`;
      resolve(/^Authority=(.+)$/m.exec(text)?.[1]?.trim() ?? (/Signature=adhoc/.test(text) ? 'ad hoc' : undefined));
    });
  });
}

async function showMessage(message: Electron.MessageBoxOptions): Promise<number> {
  const win = options?.window();
  const result = win ? await dialog.showMessageBox(win, message) : await dialog.showMessageBox(message);
  return result.response;
}

/** A build that cannot replace itself, from the menu's Check for Updates: why, and how to update. */
async function offerDownload(info: UpdateInfo): Promise<void> {
  const response = await showMessage({
    type: 'info',
    buttons: ['Download', 'Copy Install Command', 'Later'],
    defaultId: 0,
    cancelId: 2,
    message: `PodCode ${info.version} is available`,
    detail: `You have ${app.getVersion()}. ${installBlockedReason(snapshot) ?? ''} Download the release, or quit PodCode and run this in Terminal:\n\n${MAC_INSTALL_COMMAND}`,
  });
  if (response === 0) void shell.openExternal(downloadUrl(info.version));
  if (response === 1) clipboard.writeText(MAC_INSTALL_COMMAND);
}

/**
 * Installs the available update: downloads it (progress in the row), stops the agents and restarts
 * into it. Answers what happened (ACH-239): started, or why not with the download, which the sidebar
 * row shows inline. `dialogs`: the menu's Check for Updates, which explains in a dialog instead.
 */
export async function installUpdate(dialogs = false): Promise<InstallResult> {
  const refused = installRefusal(snapshot, Boolean(options && available));
  if (refused) {
    if (!refused.started) {
      log('warn', `install not started: ${refused.reason}`, { signer, version: snapshot.availableVersion });
      if (dialogs && available && !canInstall) await offerDownload(available);
    }
    return refused;
  }
  const version = available!.version;
  try {
    log('info', `downloading ${version}`);
    setSnapshot({ phase: 'downloading', progress: 0, error: undefined });
    await autoUpdater.downloadUpdate();
    setSnapshot({ phase: 'ready', progress: 100 });
    log('info', `downloaded ${version}; stopping the server and restarting into it`);
    await options!.stopServer();
    // With the server stopped, the app's before-quit handler lets the quit through.
    autoUpdater.quitAndInstall(false, true);
    return { started: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log('error', `install of ${version} failed:`, message);
    // Back to "Update to X", so another click tries again.
    setSnapshot({ phase: 'available', progress: undefined, error: message });
    if (dialogs) await showMessage({ type: 'warning', message: `PodCode could not update to ${version}`, detail: message });
    return { started: false, reason: `The update could not be installed: ${message}`, downloadUrl: downloadUrl(version) };
  }
}

/** Looks for a new release. `manual` (Check for Updates) reports the outcome in a dialog. */
export async function checkForUpdates(manual = false): Promise<void> {
  if (!options) {
    if (manual) await showMessage({ type: 'info', message: 'Updates are only available in the installed app.' });
    return;
  }
  if (snapshot.phase === 'downloading' || snapshot.phase === 'ready') return;
  if (available && manual) {
    await offerInstall(available);
    return;
  }
  setSnapshot({ phase: 'checking' });
  try {
    const result = await autoUpdater.checkForUpdates();
    if (result?.isUpdateAvailable) {
      if (available?.version !== result.updateInfo.version) log('info', `update found: ${result.updateInfo.version} (running ${app.getVersion()})`);
      available = result.updateInfo;
      setSnapshot({ phase: 'available', availableVersion: result.updateInfo.version, error: undefined });
      if (manual) await offerInstall(result.updateInfo);
      return;
    }
    setSnapshot({ phase: 'current', availableVersion: undefined, error: undefined });
    if (manual) await showMessage({ type: 'info', message: 'PodCode is up to date', detail: `You have version ${app.getVersion()}.` });
  } catch (error) {
    log('error', 'check failed:', error);
    // Keep an update already found; otherwise there is nothing to show in the sidebar.
    setSnapshot({ phase: available ? 'available' : 'error', error: error instanceof Error ? error.message : String(error) });
    if (manual) {
      await showMessage({
        type: 'warning',
        message: 'PodCode could not check for updates',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** Check for Updates found one: offer it now, the same as the sidebar row. */
async function offerInstall(info: UpdateInfo): Promise<void> {
  if (!canInstall) {
    await offerDownload(info);
    return;
  }
  const response = await showMessage({
    type: 'info',
    buttons: ['Update Now', 'Later', 'Release Notes'],
    defaultId: 0,
    cancelId: 1,
    message: `PodCode ${info.version} is available`,
    detail: `You have ${app.getVersion()}. Updating downloads it, stops running agents and restarts; they pick up where they left off. You can also update later from the sidebar.`,
  });
  if (response === 2) void shell.openExternal(releaseNotesUrl(info.version));
  if (response === 0) await installUpdate(true);
}

/** Starts update checks: once shortly after launch, then every few hours. Packaged builds only. */
export async function startUpdater(opts: Options): Promise<void> {
  if (!app.isPackaged || (process.env.PODCODE_DISABLE_UPDATES || process.env.AGENTSCODE_DISABLE_UPDATES)) return;
  // A Linux build that is not an AppImage (say, unpacked by hand) has nothing to update.
  if (process.platform === 'linux' && !process.env.APPIMAGE) return;
  options = opts;
  signer = process.platform === 'darwin' ? await signingAuthority() : undefined;
  canInstall = process.platform !== 'darwin' || /^Developer ID Application/.test(signer ?? '');
  log('info', `PodCode ${app.getVersion()}; ${canInstall ? 'can install updates' : `cannot install updates in place (signed by ${signer ?? 'unknown'})`}`);

  autoUpdater.logger = fileLogger;
  // MonoCode's flow: a found update waits for a click, which downloads it and restarts.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = app.getVersion().includes('-');

  autoUpdater.on('download-progress', progress => {
    setSnapshot({ phase: 'downloading', progress: Math.floor(progress.percent) });
  });
  autoUpdater.on('error', error => {
    // Before the first release exists GitHub answers 404 for latest*.yml; that is not worth a dialog.
    log('error', error?.message ?? error);
  });

  setSnapshot({});
  setTimeout(() => void checkForUpdates(false), FIRST_CHECK_DELAY_MS).unref();
  setInterval(() => void checkForUpdates(false), CHECK_INTERVAL_MS).unref();
}
