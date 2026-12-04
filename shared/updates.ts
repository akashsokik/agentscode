/**
 * App updates as the desktop app reports them to the page (electron/updater.ts, through the
 * preload bridge), and the rules the sidebar's update row follows. The row is MonoCode's
 * (src/app/shell/SidebarUpdate.tsx and UpdateRailCard.tsx in hardbeat920/monocode).
 */

export type UpdatePhase = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'error';

export type UpdateSnapshot = {
  phase: UpdatePhase;
  /** The running app's version. */
  currentVersion: string;
  /** The newer release, once a check found one. */
  availableVersion?: string;
  /** Download progress, 0 to 100, while downloading. */
  progress?: number;
  error?: string;
  /**
   * False when this app cannot replace itself: a Mac build without the release's Developer ID
   * signature (Squirrel.Mac only installs an update signed like the running app). Its update row
   * then says why and offers the download instead of installing.
   */
  canInstall: boolean;
  /**
   * Who signed the running Mac app, when it cannot install (ACH-239): "PodCode Dev" for a local build
   * (scripts/setup-dev-signing.sh, the restart slot's), "ad hoc" for an unsigned one.
   */
  signer?: string;
};

/**
 * What clicking "Update to X" did (ACH-239): it started (downloading, then restarting), or why not,
 * with where to get the update instead. Never nothing.
 */
export type InstallResult = { started: true } | { started: false; reason: string; downloadUrl: string };

/** What the preload script puts on `window.podcodeDesktop.updates`. */
export type DesktopUpdates = {
  get(): Promise<UpdateSnapshot>;
  /**
   * Installs the available update: downloads it, then restarts into it. Says why when it cannot
   * (ACH-239); an older app, or a refused call, answers nothing.
   */
  install(): Promise<InstallResult | undefined>;
  /** Calls back with every new snapshot; returns the unsubscribe function. */
  onChange(callback: (snapshot: UpdateSnapshot) => void): () => void;
  /** Check for Updates: looks now and reports the outcome in a dialog, as the app menu's item does. */
  check(): Promise<void>;
  /** The app menu's About PodCode: calls back to open Settings at About. */
  onShowAbout(callback: () => void): () => void;
};

/**
 * The Mac installer (install.sh at the repo root). curl does not quarantine what it downloads, so
 * an unsigned build it installs opens without Gatekeeper's "Apple could not verify" refusal. A copy
 * downloaded in a browser is quarantined and needs Open Anyway in System Settings first.
 */
export const MAC_INSTALL_COMMAND = 'curl -fsSL https://raw.githubusercontent.com/akashsokik/agentscode/main/install.sh | bash';

export const RELEASES_URL = 'https://github.com/akashsokik/agentscode/releases';

export function releaseNotesUrl(version: string): string {
  return `${RELEASES_URL}/tag/v${version}`;
}

/** The local builds' self-signed identity (scripts/setup-dev-signing.sh): the restart slot installs these. */
export const DEV_SIGNER = 'PodCode Dev';

/** Why this app cannot replace itself, in the update row's words; null when it can (ACH-239). */
export function installBlockedReason(snapshot: Pick<UpdateSnapshot, 'canInstall' | 'signer'>): string | null {
  if (snapshot.canInstall) return null;
  if (snapshot.signer === DEV_SIGNER) return 'This is a local build (signed PodCode Dev), so it can\'t update itself.';
  return 'This build isn\'t signed with PodCode\'s Developer ID, so it can\'t update itself.';
}

/** Where to get a version by hand: its release page (the DMG is there), or the latest release. */
export function downloadUrl(version: string | undefined): string {
  return version ? releaseNotesUrl(version) : `${RELEASES_URL}/latest`;
}

/**
 * Whether a click on the update row may install now (ACH-239): null when it may, else why not, with
 * the download. A download already under way counts as started.
 */
export function installRefusal(snapshot: UpdateSnapshot, hasUpdate: boolean): InstallResult | null {
  const url = downloadUrl(snapshot.availableVersion);
  if (!hasUpdate) return { started: false, reason: 'PodCode has no update waiting right now. Check for updates again, or download the latest release.', downloadUrl: url };
  if (snapshot.phase === 'downloading' || snapshot.phase === 'ready') return { started: true };
  const blocked = installBlockedReason(snapshot);
  return blocked ? { started: false, reason: blocked, downloadUrl: url } : null;
}

/**
 * What the update row shows after a click (ACH-239): nothing when the update started, else the reason
 * and the download, also when the app answered nothing at all (an older app, a refused call).
 */
export function installNote(result: unknown, snapshot: Pick<UpdateSnapshot, 'availableVersion'>): { reason: string; downloadUrl: string } | null {
  const answer = result as Partial<{ started: boolean; reason: string; downloadUrl: string }> | null | undefined;
  if (answer?.started === true) return null;
  if (answer?.started === false && answer.reason) return { reason: answer.reason, downloadUrl: answer.downloadUrl || downloadUrl(snapshot.availableVersion) };
  return { reason: 'PodCode could not start the update.', downloadUrl: downloadUrl(snapshot.availableVersion) };
}

/**
 * The sidebar row only earns its space when there is something to act on: an update waiting, one
 * downloading, or one downloaded and about to restart. Every other phase, including a failed
 * check, stays silent; Check for Updates in the app menu reports those.
 */
export function isUpdateActionable(snapshot: UpdateSnapshot): boolean {
  return snapshot.phase === 'available' || snapshot.phase === 'downloading' || snapshot.phase === 'ready';
}

export function updateLabel(snapshot: UpdateSnapshot): string {
  if (snapshot.phase === 'downloading') return `Downloading${snapshot.progress != null ? ` ${snapshot.progress}%` : '…'}`;
  if (snapshot.phase === 'ready') return 'Restarting…';
  return `Update to ${snapshot.availableVersion ?? 'the latest version'}`;
}

/**
 * The "Updated to X" card after an update. The page remembers the last version it ran on; when the
 * app's version differs from it, the app was updated (by itself or by a reinstall) and the card
 * shows until dismissed. A first run only records the version.
 */
export function updatedNotice(lastSeen: string | null, current: string): string | null {
  if (!lastSeen || !current || lastSeen === current) return null;
  return current;
}
