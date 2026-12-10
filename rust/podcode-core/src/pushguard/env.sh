# PodCode push guard (ALL-D9): keeps PodCode's git first on PATH.
if [ -n "${PODCODE_USER_BASH_ENV:-}" ] && [ -f "$PODCODE_USER_BASH_ENV" ] && ! grep -q 'PodCode push guard' "$PODCODE_USER_BASH_ENV" 2>/dev/null; then . "$PODCODE_USER_BASH_ENV"; fi
case "$PATH" in '@@BIN@@:'*) ;; *) PATH='@@BIN@@':"$PATH"; export PATH;; esac
