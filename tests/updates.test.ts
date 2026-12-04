import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { DEV_SIGNER, installBlockedReason, installNote, installRefusal, isUpdateActionable, releaseNotesUrl, updatedNotice, updateLabel, type UpdateSnapshot } from '../shared/updates.ts';

const snap = (over: Partial<UpdateSnapshot>): UpdateSnapshot => ({ phase: 'idle', currentVersion: '0.1.0', canInstall: true, ...over });

test('the sidebar row shows only when there is an update to act on', () => {
  for (const phase of ['available', 'downloading', 'ready'] as const) assert.equal(isUpdateActionable(snap({ phase })), true, phase);
  for (const phase of ['idle', 'checking', 'current', 'error'] as const) assert.equal(isUpdateActionable(snap({ phase })), false, phase);
});

test('the row reads like MonoCode: Update to X, then Downloading with progress', () => {
  assert.equal(updateLabel(snap({ phase: 'available', availableVersion: '0.2.0' })), 'Update to 0.2.0');
  assert.equal(updateLabel(snap({ phase: 'downloading', progress: 42 })), 'Downloading 42%');
  assert.equal(updateLabel(snap({ phase: 'downloading' })), 'Downloading…');
  assert.equal(updateLabel(snap({ phase: 'ready' })), 'Restarting…');
});

test('"Updated to X" shows after the version changes, never on a first run', () => {
  assert.equal(updatedNotice(null, '0.2.0'), null);
  assert.equal(updatedNotice('0.2.0', '0.2.0'), null);
  assert.equal(updatedNotice('0.1.0', '0.2.0'), '0.2.0');
});

test('release notes link to the version\'s GitHub release', () => {
  assert.equal(releaseNotesUrl('0.2.0'), 'https://github.com/akashsokik/agentscode/releases/tag/v0.2.0');
});

// ACH-239: a click on "Update to X" never does nothing. A Mac build without the release's Developer ID
// (a local build signed "PodCode Dev" by the restart slot, or an unsigned one) cannot replace itself:
// the row says why and offers the download.

const update = (over: Partial<UpdateSnapshot> = {}): UpdateSnapshot => ({ phase: 'available', currentVersion: '0.4.2', availableVersion: '0.4.3', canInstall: true, ...over });

test('a local build says plainly why it cannot update itself; a signed one has no reason', () => {
  assert.equal(installBlockedReason({ canInstall: true }), null);
  assert.equal(installBlockedReason({ canInstall: false, signer: DEV_SIGNER }), 'This is a local build (signed PodCode Dev), so it can\'t update itself.');
  assert.match(installBlockedReason({ canInstall: false, signer: 'ad hoc' })!, /isn't signed with PodCode's Developer ID/);
  assert.match(installBlockedReason({ canInstall: false })!, /can't update itself/);
});

test('every click either starts the update or says why not with a download, in every state', () => {
  const phases: UpdateSnapshot['phase'][] = ['idle', 'checking', 'current', 'available', 'downloading', 'ready', 'error'];
  for (const phase of phases) for (const canInstall of [true, false]) for (const signer of [undefined, DEV_SIGNER, 'ad hoc']) for (const hasUpdate of [true, false]) for (const availableVersion of ['0.4.3', undefined]) {
    const s = update({ phase, canInstall, signer, availableVersion });
    const result = installRefusal(s, hasUpdate);
    const label = JSON.stringify({ phase, canInstall, signer, hasUpdate, availableVersion });
    if (result === null) {
      assert.ok(hasUpdate && canInstall && phase !== 'downloading' && phase !== 'ready', `install only when it can: ${label}`);
      continue;
    }
    if (result.started) { assert.ok(phase === 'downloading' || phase === 'ready', label); continue; }
    assert.ok(result.reason.length > 20, `a reason: ${label}`);
    assert.match(result.downloadUrl, /^https:\/\/github\.com\/akashsokik\/agentscode\/releases\/(tag\/v0\.4\.3|latest)$/, label);
  }
  // This Mac's case: a PodCode Dev build with 0.4.3 waiting.
  assert.deepEqual(installRefusal(update({ canInstall: false, signer: DEV_SIGNER }), true), {
    started: false,
    reason: 'This is a local build (signed PodCode Dev), so it can\'t update itself.',
    downloadUrl: 'https://github.com/akashsokik/agentscode/releases/tag/v0.4.3',
  });
});

test('the row shows a reason for anything but a started update, also when the app answers nothing', () => {
  const s = update();
  assert.equal(installNote({ started: true }, s), null);
  assert.deepEqual(installNote({ started: false, reason: 'Because.', downloadUrl: 'https://x/y' }, s), { reason: 'Because.', downloadUrl: 'https://x/y' });
  // An older app (install() resolved to nothing), a refused IPC call, a rejection turned to undefined, junk.
  for (const answer of [undefined, null, {}, { started: false }, 'ok', 42]) {
    assert.deepEqual(installNote(answer, s), { reason: 'PodCode could not start the update.', downloadUrl: 'https://github.com/akashsokik/agentscode/releases/tag/v0.4.3' }, JSON.stringify(answer));
  }
  assert.equal(installNote(undefined, { availableVersion: undefined })!.downloadUrl, 'https://github.com/akashsokik/agentscode/releases/latest');
});

test('the updater answers every click, logs to a file, and the row shows the answer inline', () => {
  const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const updater = read('electron/updater.ts');
  const body = updater.slice(updater.indexOf('export async function installUpdate'), updater.indexOf('/** Looks for a new release.'));
  assert.match(body, /: Promise<InstallResult> \{/);
  assert.doesNotMatch(body, /return;/, 'no bare return: every path answers');
  assert.match(body, /const refused = installRefusal\(snapshot, Boolean\(options && available\)\);/);
  assert.match(updater, /canInstall = process\.platform !== 'darwin' \|\| \/\^Developer ID Application\/\.test\(signer \?\? ''\);/);
  assert.match(updater, /new RotatingFile\(path\.join\(resolveDataDir\(\), 'logs', 'updater\.log'\)/);
  assert.match(updater, /autoUpdater\.logger = fileLogger;/);
  assert.match(read('electron/main.ts'), /ipcMain\.handle\('updates:install', event => \(fromApp\(event\) \? installUpdate\(\) : undefined\)\);/);
  const row = read('web/sidebar/SidebarUpdate.tsx');
  assert.match(row, /setNote\(installNote\(updates \? await updates\.install\(\)\.catch\(\(\) => undefined\) : undefined, snapshot\)\);/);
  assert.match(row, /<p className="text-\[11px\] leading-snug text-content\/55">\{note\.reason\}<\/p>\s*<SecondaryButton onClick=\{\(\) => window\.open\(note\.downloadUrl, '_blank'\)\}>/);
});
