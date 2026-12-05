# PodCode push guard (ALL-D9): runs your own @@NAME@@, then keeps PodCode's git first on PATH.
ZDOTDIR="${PODCODE_USER_ZDOTDIR:-$HOME}"
if [ -f "$ZDOTDIR/@@NAME@@" ]; then . "$ZDOTDIR/@@NAME@@"; fi
ZDOTDIR='@@ZDOT@@'
case "$PATH" in '@@BIN@@:'*) ;; *) PATH='@@BIN@@':"$PATH"; export PATH;; esac
