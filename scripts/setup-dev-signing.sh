#!/bin/sh
# One-time setup: a stable self-signed code-signing identity, "PodCode Dev", for local builds
# (ACH-104, ACH-D139). npm run dist:mac signs with it when it is here (scripts/dist-mac.mjs), so
# every local build has the same designated requirement and macOS privacy grants (Full Disk Access,
# Screen Recording, Local Network) carry over from one build to the next. An ad-hoc build gets a
# new code hash each time, and macOS drops the grants (2026-11-24 13:37: "Failed to match existing
# code requirement for com.agentscode.app", then a Quit & Reopen).
#
#   scripts/setup-dev-signing.sh
#
# Run it yourself in Terminal. It asks once: macOS's "You are making changes to your Certificate
# Trust Settings" dialog wants your login password, to trust the certificate for code signing.
# codesign and electron-builder use only trusted identities. Nothing else prompts:
# - The identity lives in its own keychain, ~/Library/Keychains/podcode-dev.keychain-db, not in
#   your login keychain. codesign finds identities only in keychains on your search list (with
#   --keychain too, ACH-104 2026-11-24), so that keychain joins the list just while something is
#   signed (the probe here, npm run dist:mac) and the list is put back as it was straight after.
# - That keychain's random password is kept in a file only you can read, ~/Library/Application
#   Support/PodCode/dev-signing/keychain-password, so the build unlocks it without asking. It
#   guards only this self-signed dev key.
# - The key's access list lets codesign use it with no "wants to use your key" dialog.
#
# Idempotent: with the identity already set up and trusted it changes nothing and only runs the
# probe (a test signature). A certificate that is there but not trusted yet only gets the trust step.
#
# To remove it: security delete-keychain ~/Library/Keychains/podcode-dev.keychain-db, then delete
# the dev-signing folder and the "PodCode Dev" trust setting in Keychain Access.
#
# For tests: PODCODE_DEV_KEYCHAIN, PODCODE_DEV_SIGNING_DIR and PODCODE_DEV_SIGNING_BIN (a folder
# put first on PATH, for fake security, openssl and codesign) override the defaults.
set -eu

NAME="PodCode Dev"
KC=${PODCODE_DEV_KEYCHAIN:-$HOME/Library/Keychains/podcode-dev.keychain-db}
DIR=${PODCODE_DEV_SIGNING_DIR:-$HOME/Library/Application Support/PodCode/dev-signing}
PWFILE="$DIR/keychain-password"
# Apple's own tools first: Homebrew's OpenSSL 3 writes .p12 files that security cannot import.
PATH=${PODCODE_DEV_SIGNING_BIN:+$PODCODE_DEV_SIGNING_BIN:}/usr/bin:/bin:/usr/sbin:/sbin:$PATH
unset PODCODE_DEV_KEYCHAIN PODCODE_DEV_SIGNING_DIR PODCODE_DEV_SIGNING_BIN

say() { echo "setup-dev-signing: $*"; }
fail() { say "$*" >&2; exit 1; }
# The identity is in the keychain and trusted for code signing.
valid() { security find-identity -v -p codesigning "$KC" 2>/dev/null | grep -q "\"$NAME\""; }
# Run a command with $KC on the user's keychain search list: codesign looks for identities only
# there, even with --keychain. This script holds a lease (scripts/dev-keychain.mjs) for the command,
# and the keychain comes off once no live lease is left; on any exit, and on the next run after a crash.
LEASE="$(cd "$(dirname "$0")" && pwd)/dev-keychain.mjs"
leased=
release_search_list() { if [ -n "$leased" ]; then leased=; node "$LEASE" release "$KC" "$DIR" $$ || say "Could not take $KC off your keychain search list; the next run will."; fi; }
with_search_list() {
  node "$LEASE" acquire "$KC" "$DIR" $$ || return 1
  leased=1
  if "$@"; then rc=0; else rc=$?; fi
  release_search_list
  return $rc
}

[ "$(uname -s)" = Darwin ] || fail "macOS only."

tmp=$(mktemp -d)
trap 'release_search_list; rm -rf "$tmp"' EXIT
trap 'exit 1' INT TERM HUP

if [ -f "$KC" ] && valid; then
  say "\"$NAME\" is already set up in $KC. Checking that it signs."
else
mkdir -p "$DIR"
chmod 700 "$DIR"

if [ ! -f "$KC" ]; then
  pw=$(openssl rand -hex 24)
  (umask 077 && printf '%s' "$pw" > "$PWFILE")
  security create-keychain -p "$pw" "$KC"
  say "Made the keychain $KC."
fi
[ -f "$PWFILE" ] || fail "$KC is there but its password file $PWFILE is not. Delete that keychain (security delete-keychain \"$KC\") and run this again."
pw=$(cat "$PWFILE")
security unlock-keychain -p "$pw" "$KC"
# No auto-lock after a timeout or on sleep, so a build later in the day still finds it open.
security set-keychain-settings "$KC"

if ! security find-certificate -c "$NAME" "$KC" >/dev/null 2>&1; then
  cat > "$tmp/cert.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $NAME
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
subjectKeyIdentifier = hash
EOF
  # Ten years: the designated requirement names this certificate, so a new one would drop the grants again.
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout "$tmp/key.pem" -out "$tmp/cert.pem" -config "$tmp/cert.cnf" >/dev/null 2>&1
  p12pw=$(openssl rand -hex 16)
  openssl pkcs12 -export -inkey "$tmp/key.pem" -in "$tmp/cert.pem" -name "$NAME" -out "$tmp/id.p12" -passout "pass:$p12pw" >/dev/null 2>&1
  security import "$tmp/id.p12" -k "$KC" -P "$p12pw" -T /usr/bin/codesign >/dev/null
  # codesign may use the key with no dialog.
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pw" "$KC" >/dev/null
  say "Made the \"$NAME\" certificate (valid ten years)."
fi

if ! valid; then
  security find-certificate -c "$NAME" -p "$KC" > "$tmp/trust.pem"
  say "macOS will now ask for your login password once, to trust \"$NAME\" for code signing."
  security add-trusted-cert -r trustRoot -p codeSign -k "$KC" "$tmp/trust.pem" || fail "The trust step did not go through (cancelled?). Nothing else changes; run this again to retry."
fi
valid || fail "\"$NAME\" is still not a valid code-signing identity in $KC (the trust step was cancelled?). Run this again."
fi

# A quick check that codesign can use it with no dialog: sign a copy of a small tool.
mkdir -p "$DIR"
pw=$(cat "$PWFILE") || fail "The password file $PWFILE is missing; delete $KC and run this again."
security unlock-keychain -p "$pw" "$KC"
cp /usr/bin/true "$tmp/probe"
with_search_list codesign --force --sign "$NAME" --keychain "$KC" --identifier com.agentscode.dev-signing-probe "$tmp/probe" \
  || fail "codesign could not sign with \"$NAME\". Your keychain search list is as it was."
say "Ready. $(codesign -d -r- "$tmp/probe" 2>&1 | grep designated)"
say "npm run dist:mac now signs with \"$NAME\"."
