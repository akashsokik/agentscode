#!/bin/sh
# PodCode push guard (ALL-D9): runs the repository's own hook.
orig_dir=$(git config --local --get core.hooksPath 2>/dev/null)
if [ -z "$orig_dir" ]; then orig_dir="$(git rev-parse --git-common-dir 2>/dev/null)/hooks"
else case "$orig_dir" in /*) ;; *) orig_dir="$(git rev-parse --show-toplevel 2>/dev/null)/$orig_dir";; esac
fi
self_dir="$(cd "$(dirname "$0")" && pwd)"
[ "$(cd "$orig_dir" 2>/dev/null && pwd)" = "$self_dir" ] && orig_dir=""
name=$(basename "$0")
if [ -n "$orig_dir" ] && [ -x "$orig_dir/$name" ]; then exec "$orig_dir/$name" "$@"; fi
exit 0
