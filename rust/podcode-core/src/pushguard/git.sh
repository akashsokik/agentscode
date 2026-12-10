#!@@SHELL@@
# PodCode push guard (ALL-D9): the git agents run.
real='@@REAL_GIT@@'
hooks='@@DIR@@'
url='@@URL@@'
no() {
  echo "PodCode refused this git command: $1." >&2
  echo "Pushes that overwrite or delete pushed history need the user's approval (take_action force_push). Push a new commit (a revert) instead." >&2
  exit 1
}
# A -c or --config-env that points core.hooksPath elsewhere matters only to a push: a push drops
# it below and runs with PodCode's hooks folder all the same. One that defines an alias or
# includes config is refused for a push or an alias (it could re-point the hooks after ours).
# init, commit, config and the rest run with any of them as usual (test fixtures do that).
sub=""; want=""; at=0; flagged=""; hookset=""
for a in "$@"; do
  at=$((at + 1))
  if [ -n "$want" ]; then
    case "$want$a" in
      c*[hH][oO][oO][kK][sS][pP][aA][tT][hH]*) hookset=1;;
      c[aA][lL][iI][aA][sS].*) flagged='define aliases in git config, not with -c, so PodCode can see what they run';;
      c[iI][nN][cC][lL][uU][dD][eE]*) flagged='include config with git config, not with -c';;
    esac
    want=""; continue
  fi
  case "$a" in
    -c|--config-env) want=c;;
    -C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source|--list-cmds) want=x;;
    *[hH][oO][oO][kK][sS][pP][aA][tT][hH]*) hookset=1;;
    -*) ;;
    *) sub="$a"; break;;
  esac
done
# Guard the checkout named by git's -C option (or the current cwd). The hook itself
# distinguishes the shared checkout from linked worktrees before checking the repo lock.
if [ -x "$hooks/bin/podcode-merge-lock" ]; then "$hooks/bin/podcode-merge-lock" "$@" || exit $?; fi
case "$sub" in
  push) [ -n "$flagged" ] && no "$flagged";;
  send-pack|http-push) no "git $sub writes to a remote without the push check";;
  ''|add|am|annotate|apply|archive|bisect|blame|branch|bundle|cat-file|check-attr|check-ignore|check-mailmap|check-ref-format|checkout|checkout-index|cherry|cherry-pick|citool|clean|clone|column|commit|commit-graph|commit-tree|config|count-objects|credential|credential-cache|credential-osxkeychain|credential-store|describe|diff|diff-files|diff-index|diff-tree|difftool|fast-export|fast-import|fetch|fetch-pack|for-each-ref|for-each-repo|format-patch|fsck|gc|get-tar-commit-id|grep|gui|hash-object|help|hook|index-pack|init|instaweb|interpret-trailers|log|ls-files|ls-remote|ls-tree|lfs|mailinfo|mailsplit|maintenance|merge|merge-base|merge-file|merge-index|merge-tree|mergetool|mktag|mktree|multi-pack-index|mv|name-rev|notes|pack-objects|pack-redundant|pack-refs|patch-id|prune|prune-packed|pull|range-diff|read-tree|rebase|receive-pack|reflog|remote|repack|replace|rerere|reset|restore|rev-list|rev-parse|revert|rm|shortlog|show|show-branch|show-index|show-ref|sparse-checkout|stage|stash|status|stripspace|submodule|switch|symbolic-ref|tag|unpack-file|unpack-objects|update-index|update-ref|update-server-info|upload-archive|upload-pack|var|verify-commit|verify-pack|verify-tag|version|whatchanged|worktree|write-tree) exec "$real" "$@";;
  *)
    [ -n "$flagged" ] && no "$flagged"
    # An alias, followed through aliases of aliases (at most 5), so a=b, b=push --no-verify is seen.
    name="$sub"; alias=""; depth=0
    while next=$("$real" config --get "alias.$name" 2>/dev/null); do
      alias="$alias $next"; depth=$((depth + 1))
      [ "$depth" -ge 5 ] && no "the alias $sub nests too deep for PodCode to see what it runs"
      case "$next" in '!'*) break;; esac
      name=${next%% *}
      case "$name" in add|am|annotate|apply|archive|bisect|blame|branch|bundle|cat-file|check-attr|check-ignore|check-mailmap|check-ref-format|checkout|checkout-index|cherry|cherry-pick|citool|clean|clone|column|commit|commit-graph|commit-tree|config|count-objects|credential|credential-cache|credential-osxkeychain|credential-store|describe|diff|diff-files|diff-index|diff-tree|difftool|fast-export|fast-import|fetch|fetch-pack|for-each-ref|for-each-repo|format-patch|fsck|gc|get-tar-commit-id|grep|gui|hash-object|help|hook|index-pack|init|instaweb|interpret-trailers|log|ls-files|ls-remote|ls-tree|lfs|mailinfo|mailsplit|maintenance|merge|merge-base|merge-file|merge-index|merge-tree|mergetool|mktag|mktree|multi-pack-index|mv|name-rev|notes|pack-objects|pack-redundant|pack-refs|patch-id|prune|prune-packed|pull|range-diff|read-tree|rebase|receive-pack|reflog|remote|repack|replace|rerere|reset|restore|rev-list|rev-parse|revert|rm|shortlog|show|show-branch|show-index|show-ref|sparse-checkout|stage|stash|status|stripspace|submodule|switch|symbolic-ref|tag|unpack-file|unpack-objects|update-index|update-ref|update-server-info|upload-archive|upload-pack|var|verify-commit|verify-pack|verify-tag|version|whatchanged|worktree|write-tree|push|send-pack|http-push) break;; esac
    done
    [ -z "$alias" ] && exec "$real" "$@"
    case "$alias" in
      *send-pack*|*http-push*) no "the alias $sub writes to a remote without the push check";;
      *[hH][oO][oO][kK][sS][pP][aA][tT][hH]*) no "the alias $sub points core.hooksPath elsewhere";;
    esac
    case "$alias" in
      ' !'*) exec "$real" "$@";;
      *push*) case "$alias" in *--no-v*) no "the alias $sub skips the push check (--no-verify)";; esac;;
      *) exec "$real" "$@";;
    esac;;
esac
# A push: what it asks for, and then the push check, which runs before anything is sent.
n=0
for a in "$@"; do
  n=$((n + 1)); [ "$n" -le "$at" ] && continue
  case "$a" in
    --) break;;
    --no-v*) no 'git push --no-verify skips the push check';;
    --mi|--mir|--mirr|--mirro|--pru|--prun) no "spell out $a in full, so the push check sees it";;
  esac
done
if [ "$(cksum < "$hooks/pre-push" 2>/dev/null)" != '@@SUM@@' ]; then
  [ -n "$url" ] && curl -s -m 5 -o /dev/null -X POST "$url/api/push-guard/check" 2>/dev/null
  [ "$(cksum < "$hooks/pre-push" 2>/dev/null)" = '@@SUM@@' ] || no 'its push check was changed, and PodCode could not put it back'
fi
if [ -n "$hookset" ]; then
  i=0; total=$#; drop=""
  while [ "$i" -lt "$total" ]; do
    a=$1; shift; i=$((i + 1))
    if [ -n "$drop" ]; then drop=""; continue; fi
    if [ "$i" -lt "$at" ]; then
      case "$a" in
        -c|--config-env) case "$1" in *[hH][oO][oO][kK][sS][pP][aA][tT][hH]*) drop=1; continue;; esac;;
        *[hH][oO][oO][kK][sS][pP][aA][tT][hH]*) continue;;
      esac
    fi
    set -- "$@" "$a"
  done
fi
exec "$real" -c "core.hooksPath=$hooks" "$@"
