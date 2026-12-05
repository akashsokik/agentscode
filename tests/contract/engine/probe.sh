# Sourced by bin/<engine> with $engine set (ACH-301). The start-up probes with a 15 s budget in the
# server (config.ts versionOf: `--version`; helpOf: orcacode `--help`) are answered here, in sh, with
# the same output and the same log line as stub.mjs, so a loaded machine never has to start node in
# time for them. Anything else returns, and the wrapper hands it to stub.mjs.

# One line in PODCODE_FAKE_ENGINE_LOG, as stub.mjs writes it: engine, argv, cwd, pid, env names.
probe_log() {
  [ -n "${PODCODE_FAKE_ENGINE_LOG:-}" ] || return 0
  argv=""
  for a in "$@"; do argv="$argv${argv:+,}\"$(probe_json "$a")\""; done
  names=""
  for n in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' | grep -E 'TOKEN|PODCODE|FAKE_' | sort -u); do names="$names${names:+,}\"$n\""; done
  printf '{"engine":"%s","argv":[%s],"cwd":"%s","pid":%s,"env":[%s]}\n' "$engine" "$argv" "$(probe_json "$(pwd -P)")" "$$" "$names" >> "$PODCODE_FAKE_ENGINE_LOG" 2>/dev/null || true
}

# A string's JSON escaping for the characters a path or an argument may hold here.
probe_json() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/	/\\t/g'
}

if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then
  probe_log "$@"
  printf '99.0.0-podcode-stub (%s)\n' "$engine"
  exit 0
fi
if [ "$engine" = "orcacode" ] && [ "$#" -eq 1 ] && [ "$1" = "--help" ]; then
  probe_log "$@"
  printf '%s\n' 'Usage: orcacode [options]' '' 'Options:' '  --json            JSON events on stdout' '  --prompt-file     read the prompt from a file' '  --add-dir <dir>   another folder the agent may use' '  --list-models     list models' '  --list-providers  list providers'
  exit 0
fi
