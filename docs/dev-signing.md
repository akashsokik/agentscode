# Signing local macOS builds (ACH-104)

`npm run dist:mac` signs the app with a stable self-signed identity, "PodCode Dev", when it is set
up on the Mac (ACH-D139). Without it, the app is signed ad hoc as itself (ACH-91).

## Why

macOS ties privacy grants to the app's *designated requirement* (DR), not to its name:

- Full Disk Access, Screen Recording and Accessibility (TCC);
- Local Network.

| Signing | DR | Next build |
|---|---|---|
| Ad hoc (`-c.mac.identity=-`) | `cdhash H"…"`, the hash of this exact build | Different DR: macOS drops every grant |
| "PodCode Dev" | `identifier "com.agentscode.app" and certificate leaf = H"…"` | Same DR: grants carry over |

This happened on 2026-11-24 at 13:37. tccd logged "Failed to match existing code requirement for
subject com.agentscode.app" for Full Disk Access and Screen Recording. Re-granting them made
macOS quit and reopen PodCode, which cut the agents' turns.

## Set it up once

```bash
npm run setup:dev-signing     # or: sh scripts/setup-dev-signing.sh
```

Run it yourself in Terminal; it prompts once.

- **The prompt:** macOS's "You are making changes to your Certificate Trust Settings" dialog asks
  for your login password. It trusts the certificate for code signing, which is the only kind of
  identity codesign and electron-builder will use.
- **Its own keychain:** the identity goes in `~/Library/Keychains/podcode-dev.keychain-db`, not your
  login keychain.
- **The search list, only while signing:** codesign finds identities only in keychains on your
  search list (`security list-keychains -d user`), even when it is given `--keychain`. So the dev
  keychain joins the list for the probe and for each `dist:mac` build, and comes off again straight
  after, on failure, Ctrl-C or a closed terminal too. Each signer holds a lease
  (`scripts/dev-keychain.mjs`, files in the dev-signing folder): overlapping builds keep it on until
  the last one ends, and an entry left by a crash or `kill -9` is taken off by the next run.
- **No other dialogs:** that keychain's random password is in
  `~/Library/Application Support/PodCode/dev-signing/keychain-password` (mode 0600), and the key
  lets codesign use it, so builds never show a dialog. The password guards only this self-signed
  dev key.
- **Lifetime:** the certificate lasts ten years. A new certificate would mean a new DR, and the
  grants would go once more.
- **Idempotent:** with the identity already there and trusted it makes nothing again, and only runs
  the probe: a test signature that ends with "Ready." and the designated requirement.

## What the build does

`scripts/dist-mac.mjs` runs after `build:desktop`:

1. **Look for the identity.** It unlocks the dev keychain with its password and lists the valid
   code-signing identities in it (`security find-identity -v -p codesigning`).
2. **Found:** it puts the dev keychain on your search list for the build, runs electron-builder
   with `CSC_KEYCHAIN=<that keychain>` and `-c.mac.identity=PodCode Dev`, then takes only that
   keychain off the list again.
   - The app is signed as `com.agentscode.app`.
   - The helpers and node-pty's binaries are signed too.
   - The hardened runtime and entitlements are as before.
3. **Not found:** `-c.mac.identity=-` (ad hoc as itself), with a warning printed before and after
   the build.

`CSC_LINK` is removed from the build's environment, so a release certificate in your shell is never
used here. The release workflow (`.github/workflows/release.yml`) runs electron-builder itself
(Developer ID with its secrets, ad hoc otherwise) and is unchanged.

## Risk and details

- **Residual risk:** any process running as you can sign as "PodCode Dev", because the keychain unlocks from a 0600 password file. That is acceptable for a dev identity: it is trusted for code signing only and only at user level, and Gatekeeper still needs notarization for downloads.
- **Partition list:** the key's partition list is the standard `apple-tool:`, `apple:`, `codesign:` set.

## Check it

```bash
codesign -d -r- release/mac-arm64/PodCode.app
# designated => identifier "com.agentscode.app" and certificate leaf = H"…"
```

Two builds in a row should print the same line. Grants made to one build then hold for the next.
Grants made to an older ad-hoc build are tied to that build's cdhash, so give them once more after
the first signed build.

## Remove it

```bash
security delete-keychain ~/Library/Keychains/podcode-dev.keychain-db
rm -r ~/Library/Application\ Support/PodCode/dev-signing
```

Then delete the "PodCode Dev" trust setting in Keychain Access, if it is still listed.
