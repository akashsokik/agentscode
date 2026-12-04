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

/**
 * "Update to X" on a local build (ACH-239, ACH-D195): such a build (signed PodCode Dev, ACH-D139)
 * cannot take the release, so the click has the restart slot build and install the newest local main,
 * which keeps its signature and grants. Its phases, as the update row shows them.
 */
export type LocalUpdatePhase = 'none' | 'current' | 'building' | 'waiting' | 'restarting' | 'done' | 'failed';
export interface LocalUpdateStatus {
  phase: LocalUpdatePhase;
  /** What the row says. */
  detail: string;
  /** The main commit it builds, once known. */
  target?: string;
  /** The agents whose turns it waits for, by name. */
  waitingOn?: string[];
}

/** "Ada", "Ada and Bo", "Ada, Bo and Cy", "Ada, Bo, Cy and 2 more". */
export function nameList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
}

/**
 * The row's view of a restart-slot run (ACH-239): `slot` is the run's phase and checks as its Decisions
 * entry has them (null for none), `busy` the agents mid-turn now, `queued` the messages waiting.
 */
export function localUpdateFromSlot(
  slot: { phase: string; target?: string; checks: { name: string; status: string; detail: string }[]; summary: string } | null,
  version: string,
  busy: readonly string[],
  queued: number,
): LocalUpdateStatus {
  if (!slot) return { phase: 'none', detail: '' };
  const target = slot.target ? { target: slot.target } : {};
  const short = slot.target ? ` (main ${slot.target.slice(0, 7)})` : '';
  switch (slot.phase) {
    case 'queued':
    case 'building':
      return { phase: 'building', detail: `Building ${version} from your local main${short}.`, ...target };
    case 'waiting': {
      const idle = slot.checks.find(c => c.name === 'idle');
      if (idle?.status !== 'passed' && busy.length) {
        return { phase: 'waiting', detail: `Built. Waiting for ${nameList(busy)} to finish ${busy.length === 1 ? 'its turn' : 'their turns'}, then it installs and restarts.`, waitingOn: [...busy], ...target };
      }
      if (idle?.status !== 'passed' && queued > 0) return { phase: 'waiting', detail: `Built. Waiting for ${queued} queued message${queued === 1 ? '' : 's'} to go out, then it installs and restarts.`, ...target };
      const other = slot.checks.find(c => c.status === 'waiting' && c.name !== 'idle');
      return { phase: 'waiting', detail: other ? `Built. Waiting: ${other.detail}` : 'Built. Waiting for a quiet moment to install and restart.', ...target };
    }
    case 'restarting':
    case 'verifying':
      return { phase: 'restarting', detail: 'Installing and restarting PodCode.', ...target };
    case 'complete':
      return { phase: 'done', detail: 'Updated: PodCode restarted on the new build.', ...target };
    default:
      return { phase: 'failed', detail: slot.summary || 'The update stopped.', ...target };
  }
}

/** A local update under way: the row stays busy and follows it. */
export function isLocalUpdateActive(status: Pick<LocalUpdateStatus, 'phase'>): boolean {
  return status.phase === 'building' || status.phase === 'waiting' || status.phase === 'restarting';
}

/** The row's label while a local update goes; null keeps "Update to X". */
export function localUpdateLabel(status: Pick<LocalUpdateStatus, 'phase'>, version?: string): string | null {
  const what = version ?? 'the update';
  if (status.phase === 'building') return `Building ${what}…`;
  // Short: the sidebar is narrow, and the row shows the version beside it.
  if (status.phase === 'waiting') return 'Ready to install';
  if (status.phase === 'restarting') return 'Restarting…';
  return null;
}

/** The update row follows a local update this often while it goes. */
export const LOCAL_UPDATE_POLL_MS = 3000;
