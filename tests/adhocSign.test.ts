import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// ACH-91: a locally packaged PodCode.app must be signed as itself (com.agentscode.app), not as
// Electron's stock ad-hoc signature (Identifier=Electron, Info.plist not bound). macOS matches the
// user's Local Network allow for "PodCode" by that identifier (ALL-N19), so an app signed as
// "Electron" gets EHOSTUNREACH on every LAN connection.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string>; build: { mac: { identity?: unknown; hardenedRuntime?: boolean; entitlements?: string } } };

test('npm run dist:mac ad-hoc signs the app as itself when the "PodCode Dev" identity is not set up (ACH-104)', () => {
  // Through the heavy-job queue (ACH-165), which runs dist:mac:now.
  assert.equal(pkg.scripts['dist:mac'], 'node scripts/heavy.mjs build -- npm run -s dist:mac:now --');
  assert.equal(pkg.scripts['dist:mac:now'], 'npm run build:desktop && node scripts/dist-mac.mjs');
  // identity "-": electron-builder 26 signs ad-hoc with the bundle's own identifier.
  assert.match(read('scripts/dist-mac.mjs'), /return \{ kind: 'adhoc', args: \['-c\.mac\.identity=-'\], warning: ADHOC_WARNING \};/);
});

test('the release workflow keeps its own signing: Developer ID when it has the certificate, ad-hoc otherwise', () => {
  // build.mac.identity would apply to the workflow too: "-" there would turn a Developer ID build ad-hoc.
  assert.equal(pkg.build.mac.identity, undefined);
  const workflow = read('.github/workflows/release.yml');
  assert.match(workflow, /extra=\(-c\.mac\.identity=- -c\.mac\.hardenedRuntime=false\)/, 'no certificate: ad-hoc');
  assert.match(workflow, /export CSC_LINK="\$MAC_CSC_LINK"/, 'a certificate: Developer ID');
  assert.doesNotMatch(read('package.json'), /"afterSign"/, 'no second signing pass over electron-builder\'s');
});

test('ad-hoc signing with the hardened runtime keeps library validation off, so the app and node-pty still load', () => {
  assert.equal(pkg.build.mac.hardenedRuntime, true);
  const entitlements = read(pkg.build.mac.entitlements ?? 'build/entitlements.mac.plist');
  assert.match(entitlements, /<key>com\.apple\.security\.cs\.disable-library-validation<\/key>\s*<true\/>/);
});
