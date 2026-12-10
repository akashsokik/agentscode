#!/bin/sh
# PodCode push guard (ALL-D9): refuses pushes that overwrite or delete what the remote has.
orig_dir=$(git config --local --get core.hooksPath 2>/dev/null)
if [ -z "$orig_dir" ]; then orig_dir="$(git rev-parse --git-common-dir 2>/dev/null)/hooks"
else case "$orig_dir" in /*) ;; *) orig_dir="$(git rev-parse --show-toplevel 2>/dev/null)/$orig_dir";; esac
fi
self_dir="$(cd "$(dirname "$0")" && pwd)"
[ "$(cd "$orig_dir" 2>/dev/null && pwd)" = "$self_dir" ] && orig_dir=""
input=$(cat)
bad=""
while read lref lsha rref rsha; do
  [ -z "$rref" ] && continue
  case "$rsha" in *[!0]*) existing=1;; *) existing=0;; esac
  case "$lsha" in *[!0]*) deleting=0;; *) deleting=1;; esac
  [ "$existing" = 1 ] || continue
  if [ "$deleting" = 1 ]; then bad="$bad $rref(delete)"; continue; fi
  if ! git cat-file -e "$rsha^{commit}" 2>/dev/null || ! git merge-base --is-ancestor "$rsha" "$lsha" 2>/dev/null; then
    bad="$bad $rref(overwrite)"
  fi
done <<PODCODE_EOF
$input
PODCODE_EOF
# git does not list --mirror and --prune deletions here, so read the push's own command line.
parent=$(ps -o args= -p "$PPID" 2>/dev/null)
case " $parent " in *" --mirror "*|*" --prune "*|*" --mirror="*) bad="$bad (--mirror/--prune can delete remote branches)";; esac
if [ -n "$bad" ]; then
  token="$PODCODE_PUSH_OVERRIDE"
  case "$token" in ''|*[!a-f0-9]*) token="";; esac
  url='@@URL@@'
  # A token is good only if PodCode issued it for this push and it is unused: PodCode keeps it in
  # memory and answers once (a file here could be written by anyone, so none is trusted).
  code=""
  if [ -n "$token" ] && [ -n "$url" ]; then
    refs=$(printf '%s' "$bad" | tr -d '"\\')
    remote=$(printf '%s' "$2" | tr -d '"\\')
    answer=$(curl -s -m 5 -w '\n%{http_code}' -H 'content-type: application/json' --data "{\"token\":\"$token\",\"refs\":\"$refs\",\"remote\":\"$remote\"}" "$url/api/push-guard/redeem" 2>/dev/null)
    code=$(printf '%s' "$answer" | tail -n 1)
    why=$(printf '%s' "$answer" | sed -n 's/.*"why":"\([^"]*\)".*/\1/p' | head -n 1)
    [ -n "$why" ] && echo "PodCode did not take the token: $why." >&2
  fi
  if [ "$code" = 200 ]; then
    echo "PodCode: the force-push you approved, once:$bad" >&2
  else
    echo "PodCode refused this push: it would overwrite or delete what $1 already has:$bad" >&2
    echo "Force-pushes and deletes of pushed history need the user's approval (take_action force_push). Push a new commit (a revert) instead." >&2
    exit 1
  fi
fi
if [ -n "$orig_dir" ] && [ -x "$orig_dir/pre-push" ]; then printf '%s\n' "$input" | "$orig_dir/pre-push" "$@" || exit $?; fi
exit 0
