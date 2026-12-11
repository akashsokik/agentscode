#!/usr/bin/env bash
set -uo pipefail
platform=$1
repo=$2
evidence=$3
cd "$repo" || exit 2
umask 022
export GIT_CONFIG_GLOBAL="$evidence/gitconfig"
export GIT_CONFIG_NOSYSTEM=1
export PODCODE_HEAVY_DIR="$evidence/heavy-$platform"
export PODCODE_RUST_BIN="$repo/rust/target/release/podcode-core"
export PODCODE_CONTRACT_TARGET=rust
export PODCODE_CONTRACT_CORE=rust
unset PODCODE_CONTRACT_RECORD PODCODE_WRITE_GOLDEN PODCODE_CONTRACT_KEEP PODCODE_CONTRACT_URL
unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL
mkdir -p "$PODCODE_HEAVY_DIR"
{
  date -u '+%Y-%m-%dT%H:%M:%SZ'
  uname -sm
  node --version
  npm --version
  rustc --version
  cargo --version
  git rev-parse HEAD MERGE_HEAD
  git write-tree
} > "$evidence/$platform-corrected-environment.txt"
for mode in behind none; do
  export TMPDIR="$evidence/tmp-$platform-corrected-$mode"
  export PODCODE_CONTRACT_TS_SERVER="$mode"
  mkdir -p "$TMPDIR"
  args=(tests/contract/reviewSandboxTool.test.ts --core rust --strict --json "$evidence/$platform-corrected-$mode.json")
  if [[ "$mode" == none ]]; then args+=(--no-ts-server); fi
  date -u '+%Y-%m-%dT%H:%M:%SZ' > "$evidence/$platform-corrected-$mode.started"
  node scripts/contract-core-report.mjs "${args[@]}" > "$evidence/$platform-corrected-$mode.md" 2>&1
  result=$?
  printf '%s\n' "$result" > "$evidence/$platform-corrected-$mode.exit"
  date -u '+%Y-%m-%dT%H:%M:%SZ' > "$evidence/$platform-corrected-$mode.finished"
  printf '%s %s exit=%s\n' "$platform" "$mode" "$result"
done
