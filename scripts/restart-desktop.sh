#!/bin/sh
# Restart the installed PodCode (macOS) onto the newest build in release/mac-arm64: quit it,
# keep the old app at /tmp/PodCode.app.prev, copy the new one in, open it.
#
#   scripts/restart-desktop.sh              restart now, unless an agent is mid-turn or a message waits
#                                           behind one: then nothing changes (exit 1)
#   scripts/restart-desktop.sh --force      restart now even so, saying what it cuts
#   scripts/restart-desktop.sh --when-idle  wait until no agent is mid-turn, no message is queued and
#                                           no build runs (two checks in a row, 30s apart; up to 4
#                                           hours), then restart; on giving up nothing changes (exit 1).
#                                           An agent whose turn only waits for your answer to a
#                                           question, with nothing else running, does not hold it up
#                                           (ACH-117): that turn stops with the "PodCode restarted"
#                                           note, and the agent can ask again. Nor does mail held for
#                                           the SuperAgent by its own limits (ACH-119): it is stored
#                                           and goes when they allow, restart or not
#
# A restart never cuts work silently (ACH-103): a turn it stops ends with a "PodCode restarted" note
# in that agent's transcript, peer mail waits and is delivered after the restart, but prompts queued
# behind a turn are dropped, so a plain restart refuses while there are any.
#
# Run it detached from the app (an agent's own process ends with the app). One waiter at a time:
# the lock is /tmp/podcode-restart-waiter.lock.
#
# Two ways it failed before, both handled here:
# - The app is found by its bundle id through LaunchServices, not a process pattern: pgrep never
#   sees the app's own process, but does match agent CLIs and comms MCP servers that run on its
#   binary and can outlive it a moment, so a quit looked like it had failed (2026-11-09 16:21).
# - Builds before the browser-holder fix hang on quit while an integrated-browser tab is open:
#   the server (so every agent) stops, then the window's close parks the tabs in a hidden window
#   that never closes, and the process ignores Cmd+Q (17:02). Up but with its server gone is that
#   hang: nothing is left to save, so the process is ended. If the server still answers,
#   something else holds the quit (a dialog, say) and the app is left running, untouched.
#
# A new app counts as up when its window signs in to its server, or, failing that within 3 minutes
# (a fresh copy's first launch is slow, a locked screen holds the window back), when its server is
# healthy and serves the new build's commit: then it is left running with a warning, never rolled
# back (ACH-103, 2026-11-24 13:15). Only a new app that is not serving its build is rolled back, and
# a rollback either completes (quit, a verified exit, swap, relaunch) or says ROLLBACK INCOMPLETE
# and exits 2.
#
# Exit status: 0 restarted (or up with only its window late), 1 not restarted (nothing changed, or
# rolled back to the previous app), 2 a rollback was attempted but did not finish.
#
# For tests, PODCODE_APP, PODCODE_PREV, PODCODE_NEW_BUILD, PODCODE_PORT, PODCODE_LOCK, PODCODE_TICK
# (seconds per wait step, default 1) and PODCODE_IDLE_CHECKS (--when-idle's checks before it gives
# up, default 480) override the defaults; the AGENTSCODE_* names still work.
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BID=com.agentscode.app
APP=${PODCODE_APP:-${AGENTSCODE_APP:-/Applications/PodCode.app}}
# Before 0.3.0 the app was AgentsCode.app, and an auto-update keeps that file name: restart that one
# when there is no PodCode.app.
if [ -z "${PODCODE_APP:-${AGENTSCODE_APP:-}}" ] && [ ! -e "$APP" ] && [ -e /Applications/AgentsCode.app ]; then APP=/Applications/AgentsCode.app; fi
PREV=${PODCODE_PREV:-${AGENTSCODE_PREV:-/tmp/PodCode.app.prev}}
NEW=${PODCODE_NEW_BUILD:-${AGENTSCODE_NEW_BUILD:-$ROOT/release/mac-arm64/PodCode.app}}
PORT=${PODCODE_PORT:-${AGENTSCODE_PORT:-4320}}
LOCK=${PODCODE_LOCK:-${AGENTSCODE_LOCK:-/tmp/podcode-restart-waiter.lock}}
# The lock an AgentsCode-era copy of this script takes; a live waiter holding it counts too.
LEGACY_LOCK=${PODCODE_LEGACY_LOCK:-/tmp/agentscode-restart-waiter.lock}
TICK=${PODCODE_TICK:-${AGENTSCODE_TICK:-1}}
CHECKS=${PODCODE_IDLE_CHECKS:-${AGENTSCODE_IDLE_CHECKS:-480}}
# ACH-214 managed restart slot: fixed argv hooks bracket the quit/start after idle waiting.
# This opt-in is never inherited by the new app, and never evaluated as shell text.
SLOT_RUNTIME= SLOT_ENTRY= SLOT_PLAN=
if [ "${2:-}" = "--slot-hook" ]; then
  if [ "$1" != "--when-idle" ] || [ "$#" != 5 ]; then echo 'A slot hook requires --when-idle, a runtime, entry and plan.' >&2; exit 1; fi
  SLOT_RUNTIME=$3; SLOT_ENTRY=$4; SLOT_PLAN=$5
  case "$SLOT_RUNTIME:$SLOT_ENTRY:$SLOT_PLAN" in *'\n'*) echo 'Invalid slot hook path.' >&2; exit 1 ;; esac
fi
slot_hook() {
  [ -z "$SLOT_RUNTIME" ] && return 0
  "$SLOT_RUNTIME" "$SLOT_ENTRY" "$1" "$SLOT_PLAN"
}
# Read once above; nothing this script starts (the app it opens above all) may inherit them, or
# every agent and terminal in that app would carry these real paths (server/envHygiene.ts lists
# the same names).
unset PODCODE_APP AGENTSCODE_APP PODCODE_PREV AGENTSCODE_PREV PODCODE_NEW_BUILD \
   AGENTSCODE_NEW_BUILD PODCODE_PORT AGENTSCODE_PORT PODCODE_LOCK AGENTSCODE_LOCK \
   PODCODE_LEGACY_LOCK AGENTSCODE_LEGACY_LOCK PODCODE_TICK AGENTSCODE_TICK PODCODE_IDLE_CHECKS \
   AGENTSCODE_IDLE_CHECKS PODCODE_INSTALL_DIR \
   AGENTSCODE_INSTALL_DIR PODCODE_VERSION AGENTSCODE_VERSION PODCODE_NO_OPEN AGENTSCODE_NO_OPEN

say() { echo "$(date '+%H:%M:%S') $*"; }
wait_ticks() { sleep "$(awk "BEGIN { print $1 * $TICK }")"; }
running() { [ "$(osascript -e "application id \"$BID\" is running" 2>/dev/null)" = "true" ]; }
# Its pid from LaunchServices; else the process running exactly the app's binary with no arguments
# (-x: agent CLIs and MCP servers that run on the same binary always have arguments).
app_pid() {
  pid=$(lsappinfo info -only pid -app "$BID" 2>/dev/null | sed -n 's/.*"pid"=\([0-9][0-9]*\).*/\1/p')
  [ -n "$pid" ] || pid=$(pgrep -xf "$APP/Contents/MacOS/PodCode" 2>/dev/null | head -n 1)
  echo "$pid"
}
# Any answer counts (the health route needs no key; an older server answers it with 404).
server_answers() { curl -s --max-time 3 -o /dev/null "http://127.0.0.1:$PORT/api/health"; }
# The server is gone only when three probes, two steps apart, all go unanswered: one slow answer
# is not enough to end the app.
server_gone() {
  for _ in 1 2 3; do
    server_answers && return 1
    wait_ticks 2
  done
  return 0
}
# Agents working or waiting on the user, from the app's own state; -1 when it does not answer.
# Node, as this repo always has it (python3 can be a shim that asks to install developer tools).
# /api/health (no key needed) gives busyAgents. An app from before it answers that path with its
# page (HTML) or a 404, so only JSON with a numeric busyAgents counts; else ask /api/state, which
# such an app still answers without a key. Each is read on its own (Rhea M1).
busy_agents() {
  health=$(curl -s --max-time 5 "http://127.0.0.1:$PORT/api/health")
  count=$(printf '%s' "$health" | node -e "
let raw = '';
process.stdin.on('data', d => { raw += d; }).on('end', () => {
  try { const h = JSON.parse(raw); if (typeof h.busyAgents === 'number') { console.log(h.busyAgents); return; } } catch {}
  console.log('');
});
" 2>/dev/null)
  if [ -n "$count" ]; then echo "$count"; return; fi
  curl -s --max-time 5 "http://127.0.0.1:$PORT/api/state" | node -e "
let raw = '';
process.stdin.on('data', d => { raw += d; }).on('end', () => {
  // Only a real state counts: an agents list. A refusal (a newer app's 401) is not \"0 busy\" (Rhea L2).
  try { const s = JSON.parse(raw); console.log(Array.isArray(s.agents) ? s.agents.filter(a => a.status === 'working' || a.status === 'waiting').length : -1); }
  catch { console.log(-1); }
});
" 2>/dev/null || echo -1
}
# Messages waiting behind agents' turns, from /api/health's queued (ACH-103); -1 when unknown (no
# answer, or an app from before it reported them).
queued_messages() {
  curl -s --max-time 5 "http://127.0.0.1:$PORT/api/health" | node -e "
let raw = '';
process.stdin.on('data', d => { raw += d; }).on('end', () => {
  try { const h = JSON.parse(raw); console.log(typeof h.queued === 'number' ? h.queued : -1); } catch { console.log(-1); }
});
" 2>/dev/null || echo -1
}
# Mail held for the SuperAgent by its own limits (wake-ups off, quiet hours, a budget): /api/health's
# held (ACH-119). The app leaves it out of queued: it is stored, survives a restart and can wait for
# hours, so it never holds a restart. Shown in the log only; 0 when unknown (an app from before it).
held_messages() {
  curl -s --max-time 5 "http://127.0.0.1:$PORT/api/health" | node -e "
let raw = '';
process.stdin.on('data', d => { raw += d; }).on('end', () => {
  try { const h = JSON.parse(raw); console.log(Number.isInteger(h.held) && h.held > 0 ? h.held : 0); } catch { console.log(0); }
});
" 2>/dev/null || echo 0
}
# Of the busy agents, those whose turn only waits for the user's answer to a question, with nothing
# else running: /api/health's askingUser (ACH-117). 0 when unknown (an app from before it), so every
# busy agent still counts then.
asking_user() {
  curl -s --max-time 5 "http://127.0.0.1:$PORT/api/health" | node -e "
let raw = '';
process.stdin.on('data', d => { raw += d; }).on('end', () => {
  try { const h = JSON.parse(raw); console.log(Number.isInteger(h.askingUser) && h.askingUser > 0 ? h.askingUser : 0); } catch { console.log(0); }
});
" 2>/dev/null || echo 0
}
# The new app's window signed in to its server: /api/health says window:true (server/userAuth.ts).
window_signed_in() { curl -s --max-time 3 "http://127.0.0.1:$PORT/api/health" | grep -q '"window":true'; }
# The window's page threw an uncaught error or its renderer ended: /api/health's rendererError (ACH-201).
# Prints its message and succeeds; fails when there is none, or the app is from before it. A signed-in
# window is not proof the app rendered: the blank 0.4.2 builds signed in too (ACH-N160).
renderer_error() {
  curl -s --max-time 3 "http://127.0.0.1:$PORT/api/health" | node -e "
let raw = '';
process.stdin.on('data', d => { raw += d; }).on('end', () => {
  try { const e = JSON.parse(raw).rendererError; if (e && typeof e.message === 'string') { console.log(e.message.replace(/\\s+/g, ' ').slice(0, 300)); return; } } catch {}
  process.exit(1);
});
" 2>/dev/null
}
# How long a signed-in window's page gets to throw while it starts, in ticks, before the restart counts as done.
RENDER_SETTLE_TICKS=5
# The commit a bundle was built from (its build.json), or nothing.
build_commit() { sed -n 's/.*"commit":"\([^"]*\)".*/\1/p' "$1/Contents/Resources/app/out/dist/build.json" 2>/dev/null | head -n 1; }
# The running app is healthy and serves commit $1: /api/health says ok, and its build.json says $1.
serving() {
  [ -n "$1" ] || return 1
  curl -s --max-time 3 "http://127.0.0.1:$PORT/api/health" | grep -q '"ok":true' || return 1
  curl -s --max-time 3 "http://127.0.0.1:$PORT/build.json" | grep -q "\"commit\":\"$1\""
}
building() { pgrep -f "electron-builder|vite build --outDir|tsconfig.desktop.json" >/dev/null; }
# Waits up to $1 steps for the app to be gone; true when it is.
gone_within() { i=0; while [ "$i" -lt "$1" ]; do running || return 0; wait_ticks 1; i=$((i + 1)); done; ! running; }

restart() {
  if [ ! -x "$NEW/Contents/MacOS/PodCode" ]; then say "No build at $NEW; left as is."; return 1; fi
  # A restart replaces an installed app; a first install is done by hand.
  if [ ! -d "$APP" ]; then say "No app at $APP to replace; install it by hand. Nothing changed."; return 1; fi
  # No wait or build may be inserted between this barrier/snapshot and the quit.
  if ! slot_hook --before-quit; then say "Restart slot final barrier deferred or failed; nothing quit."; return 1; fi
  # Only ask a running app to quit, so AppleScript never has to find or start it.
  running && osascript -e "tell application id \"$BID\" to quit" >/dev/null 2>&1
  if ! gone_within 30; then
    # Still stopping its agents (the server has up to 8s), or held by something: give it longer.
    server_answers && gone_within 30
    if running && ! server_gone; then say "PodCode is still running and its server still answers after 60s (a dialog may be open); left as is."; return 1; fi
    if running; then
      pid=$(app_pid)
      say "PodCode stopped its server but did not exit (the browser-holder quit hang); ending process ${pid:-?}."
      if [ -n "$pid" ]; then
        kill -TERM "$pid" 2>/dev/null
        gone_within 10 || { kill -KILL "$pid" 2>/dev/null; gone_within 5; }
      fi
      if running; then say "PodCode would not exit; left as is."; return 1; fi
    fi
  fi
  wait_ticks 2 # its helpers finish exiting
  # The current app must be out of the way first: copying onto a bundle still there would nest
  # the new one inside it (and break its signature). If it cannot move, the old app reopens.
  if ! { rm -rf "$PREV" && mv "$APP" "$PREV"; }; then
    say "Could not move the current app to $PREV; reopening it as it is."
    open "$APP"
    return 1
  fi
  if ! ditto "$NEW" "$APP" || [ ! -x "$APP/Contents/MacOS/PodCode" ]; then
    say "Copying the new build failed; putting the previous one back."
    rm -rf "$APP"
    mv "$PREV" "$APP"
    open "$APP"
    return 1
  fi
  # Remember the physical source of this local installation without changing signed files.
  # Older or externally installed builds use the cleanup service's packaged-app fallback.
  source_dir=$(cd -P "$NEW" && cd -P .. && pwd -P)
  case "${source_dir%/*}" in
    */release) source_dir=${source_dir%/release/*} ;;
    *) while [ -n "$source_dir" ] && [ ! -e "$source_dir/.git" ]; do source_dir=${source_dir%/*}; done ;;
  esac
  if [ -n "$source_dir" ]; then
    /usr/bin/xattr -w com.podcode.build-root "$source_dir" "$APP" 2>/dev/null || true
  fi
  open "$APP"
  i=0; while [ "$i" -lt 30 ] && ! running; do wait_ticks 1; i=$((i + 1)); done
  if ! running; then say "Opened $APP, but it is not running yet."; return 0; fi
  # Snapshot comparison belongs immediately after start, before a slow window/grants wait.
  if ! slot_hook --after-start; then say "Restart slot mail check failed; outgoing app backup retained."; return 1; fi
  # Its window must sign in to its server (the key hand-off). A fresh copy's first launch can take
  # minutes (Gatekeeper checks the bundle; a locked screen holds the window back), so it gets 3.
  want=$(build_commit "$APP")
  i=0; while [ "$i" -lt 180 ] && ! window_signed_in; do wait_ticks 1; i=$((i + 1)); done
  if window_signed_in; then
    # Signed in, but did it render (ACH-201)? A page that threw while starting is blank: the previous app goes back.
    wait_ticks "$RENDER_SETTLE_TICKS"
    if failure=$(renderer_error); then
      say "The new app's window signed in but its page failed: $failure. See renderer-errors.log in the app's user data folder. Putting the previous app back."
      rollback
      return $?
    fi
    say "Restarted onto $NEW."; return 0
  fi
  # Healthy and serving the new build: up, with only its window late. Never rolled back (ACH-103).
  if serving "$want"; then
    say "Restarted onto $NEW: its server is healthy and serves $want, but its window has not signed in yet (a locked screen or a slow first launch). Left running; the previous app is in $PREV."
    return 0
  fi
  # Neither: the new app is broken (Rhea M2), so the previous one goes back.
  say "The new app's window never signed in and it is not serving ${want:-its build}; putting the previous app back."
  rollback
}

# Put the previous app back in place of a running new one that does not work. Either it completes
# (the new app exits, verified; swap; the previous app relaunches and runs) and returns 1, or it
# says ROLLBACK INCOMPLETE, leaves what it could not finish as it is, and returns 2.
rollback() {
  osascript -e "tell application id \"$BID\" to quit" >/dev/null 2>&1
  if ! gone_within 30; then
    pid=$(app_pid)
    if [ -n "$pid" ]; then
      kill -TERM "$pid" 2>/dev/null
      gone_within 10 || { kill -KILL "$pid" 2>/dev/null; gone_within 5; }
    fi
  fi
  # Never swap the bundle under a running app (Rhea L1).
  if running; then say "ROLLBACK INCOMPLETE: the new app would not exit, so nothing was swapped. It is still installed and running; the previous app is in $PREV."; return 2; fi
  wait_ticks 2 # its helpers finish exiting
  failed="$APP.failed-$$"
  if ! mv "$APP" "$failed"; then say "ROLLBACK INCOMPLETE: could not move the new app aside; it is still at $APP (not running), the previous app is in $PREV."; return 2; fi
  if ! mv "$PREV" "$APP"; then
    mv "$failed" "$APP"
    say "ROLLBACK INCOMPLETE: could not put the previous app back from $PREV; the new app is at $APP again (not running)."
    return 2
  fi
  rm -rf "$failed"
  open "$APP"
  i=0; while [ "$i" -lt 30 ] && ! running; do wait_ticks 1; i=$((i + 1)); done
  if ! running; then say "ROLLBACK INCOMPLETE: the previous app is back at $APP but has not started; open it by hand."; return 2; fi
  say "Rolled back: the previous app is back at $APP and running."
  return 1
}

# One waiter at a time. The lock holds its waiter's pid; a lock whose waiter is gone (killed with
# SIGKILL, say) is taken over. A lock with no pid (another script's) is taken over once 5 hours old.
take_lock() {
  mkdir "$LOCK" 2>/dev/null && return 0
  holder=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$holder" ]; then kill -0 "$holder" 2>/dev/null && return 1
  elif [ -z "$(find "$LOCK" -maxdepth 0 -mmin +300 2>/dev/null)" ]; then return 1
  fi
  say "Taking over a stale lock (${holder:-no pid})."
  rm -rf "$LOCK" && mkdir "$LOCK" 2>/dev/null
}
legacy_holder=$(cat "$LEGACY_LOCK/pid" 2>/dev/null)
if [ -n "$legacy_holder" ] && kill -0 "$legacy_holder" 2>/dev/null; then
  say "Another restart is waiting ($LEGACY_LOCK); leaving it to that one."; exit 0
fi
if ! take_lock; then say "Another restart is waiting ($LOCK); leaving it to that one."; exit 0; fi
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT
trap 'exit 1' INT TERM

if [ "$1" != "--when-idle" ]; then
  busy=$(busy_agents)
  queued=$(queued_messages)
  # Positive counts only: an app that does not answer (-1) has nothing left to cut, or hangs.
  if [ "$busy" -gt 0 ] 2>/dev/null || [ "$queued" -gt 0 ] 2>/dev/null; then
    count() { if [ "$1" -ge 0 ] 2>/dev/null; then echo "$1"; else echo 'an unknown number of'; fi; }
    cut="$(count "$busy") agent(s) mid-turn and $(count "$queued") message(s) queued"
    if [ "$1" != "--force" ]; then
      say "Not restarting: $cut. A restart now would stop those turns and drop the prompts queued behind them. Use --when-idle to wait for them, or --force. Nothing changed."
      exit 1
    fi
    say "Forcing a restart with $cut: those turns stop (each agent's transcript says PodCode restarted), peer mail waits for after the restart, and prompts queued behind the turns are dropped."
  fi
  restart; exit $?
fi
idle=0
for _ in $(seq 1 "$CHECKS"); do
  busy=$(busy_agents)
  asking=$(asking_user)
  queued=$(queued_messages)
  held=$(held_messages)
  if building; then build=1; else build=0; fi
  # An agent only waiting for the user's answer to a question is not working (ACH-117). The counts
  # are read apart, so asking is capped at busy, and an unknown busy (-1) stays unknown.
  working=$busy
  if [ "$busy" -gt 0 ] 2>/dev/null; then
    [ "$asking" -le "$busy" ] 2>/dev/null || asking=$busy
    working=$((busy - asking))
  else
    asking=0
  fi
  say "busy=$working asking=$asking queued=$queued building=$build held=$held"
  # Queued counts unless unknown (-1, an app from before it reported them): idle means nothing waits either.
  if [ "$working" = "0" ] && { [ "$queued" = "0" ] || [ "$queued" = "-1" ]; } && [ "$build" = "0" ]; then idle=$((idle + 1)); else idle=0; fi
  if [ "$idle" -ge 2 ]; then
    if [ "$asking" -gt 0 ]; then
      say "No agent mid-turn and no build running; $asking agent(s) only waiting for your answer to a question: restarting. Their turns stop with a PodCode restarted note; they can ask again."
    else
      say "No agent mid-turn and no build running: restarting."
    fi
    restart; exit $?
  fi
  wait_ticks 30
done
if [ "$CHECKS" = 480 ]; then waited='4 hours'; else waited="$CHECKS checks"; fi
say "Gave up after $waited: agents stayed busy or messages stayed queued. Nothing changed. The new build is in $NEW; restart by hand."
exit 1
