#!/usr/bin/env bash
# Optional Claude Code SessionStart / SessionEnd hook for Hem Vault (ai-mcp-brain).
# Fail-open: never blocks a session. SessionEnd captures today's own git commit subjects in the
# repo and logs the session (id, cwd, transcript path) for the nightly reflection; SessionStart
# prints the context briefing and, if the 19:00 reflection was missed, starts it in the background.
# Pass prose via `brain capture --text ...` or POST /api/ingest-session.
# Env: BRAIN_PASSIVE_CAPTURE=0 disables session-end capture; BRAIN_REFLECT_CATCHUP=0 disables the
# catch-up; BRAIN_REFLECT_CHILD=1 (set by the reflection job itself) makes every hook a no-op.
#
# Usage in ~/.claude/settings.json:
#   "hooks": {
#     "SessionStart": [{ "hooks": [{ "type": "command", "command": "/path/to/brain-hook.sh session-start" }] }],
#     "SessionEnd":   [{ "hooks": [{ "type": "command", "command": "/path/to/brain-hook.sh session-end" }] }]
#   }
set -u
# The reflection job runs `claude -p` itself. Its hooks must do nothing, or it would capture itself.
if [[ "${BRAIN_REFLECT_CHILD:-0}" == "1" ]]; then
  exit 0
fi
input=$(cat || true)
kind="${1:-session-start}"
repo_root="${BRAIN_REPO_ROOT:-__BRAIN_REPO_ROOT__}"

parsed=$(printf '%s' "$input" | node -e '
let s=""; process.stdin.on("data",d=>s+=d); process.stdin.on("end",()=>{
  try {
    const j=JSON.parse(s||"{}");
    const id=j.session_id||j.conversation_id||"";
    const cwd=j.cwd||"";
    const tp=j.transcript_path||"";
    const clean=(v)=>String(v).replace(/[\t\r\n]/g,"");
    process.stdout.write(clean(id)+"\t"+clean(cwd)+"\t"+clean(tp));
  } catch { process.stdout.write("\t\t"); }
});
' 2>/dev/null || true)

session="${parsed%%$'\t'*}"
rest="${parsed#*$'\t'}"
cwd="${rest%%$'\t'*}"
transcript="${rest#*$'\t'}"

if [[ -z "$repo_root" || "$repo_root" == "__BRAIN_REPO_ROOT__" || ! -f "$repo_root/src/cli.ts" ]]; then
  exit 0
fi

if command -v bun >/dev/null 2>&1; then
  cli_cmd=(bun "$repo_root/src/cli.ts")
elif [[ -x "$repo_root/node_modules/.bin/tsx" ]]; then
  cli_cmd=("$repo_root/node_modules/.bin/tsx" "$repo_root/src/cli.ts")
else
  cli_cmd=(npx --no-install tsx "$repo_root/src/cli.ts")
fi

run_with_timeout() {
  local secs="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$secs" "$@"
  else
    "$@"
  fi
}

cd "$repo_root" || exit 0
if [[ "$kind" == "session-start" ]]; then
  # Print compact token-budgeted context briefing for SessionStart injection
  run_with_timeout 8 "${cli_cmd[@]}" bootstrap --no-embed --max-chars 3200 ${cwd:+--cwd "$cwd"} 2>/dev/null || true
  if [[ "${BRAIN_REFLECT_CATCHUP:-1}" != "0" ]]; then
    # Silent and detached: stdout of this hook is injected into the session.
    (run_with_timeout 5 "${cli_cmd[@]}" reflect catchup >/dev/null 2>&1 || true) &
  fi
elif [[ "$kind" == "session-end" && "${BRAIN_PASSIVE_CAPTURE:-1}" != "0" ]]; then
  (run_with_timeout 10 "${cli_cmd[@]}" capture --fail-open --app claude ${session:+--session "$session"} ${cwd:+--cwd "$cwd"} ${transcript:+--transcript-path "$transcript"} >/dev/null 2>&1 || true) &
fi
exit 0
