#!/bin/sh
# Managed by agentkit. Do not edit.
# Claude Code Stop hook: run verbs/check. Exit 2 blocks the stop and sends stderr to the model.
# Loop guard: the third consecutive failure exits 0 so a gate that cannot pass does not trap the session.
cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" || exit 0
cat >/dev/null 2>&1

MAX=3
state=.agentkit/.state
counter=$state/stop-attempts

if [ ! -f verbs/check ] || grep -q 'agentkit: unimplemented' verbs/check; then
  echo "agentkit: verbs/check is a stub; stop gate skipped" >&2
  exit 0
fi

if command -v mise >/dev/null 2>&1 && [ -f mise.toml ]; then
  out=$(mise exec -- verbs/check 2>&1)
else
  out=$(verbs/check 2>&1)
fi
status=$?

if [ "$status" -eq 0 ]; then
  rm -f "$counter"
  exit 0
fi

n=$(cat "$counter" 2>/dev/null)
case $n in '' | *[!0-9]*) n=0 ;; esac
n=$((n + 1))

if [ "$n" -ge "$MAX" ]; then
  rm -f "$counter"
  echo "agentkit: verbs/check failed $n consecutive times; stop gate gave up. The change is not verified." >&2
  exit 0
fi

mkdir -p "$state"
echo "$n" >"$counter"
printf '%s\n' "$out" | tail -n 40 >&2
echo "agentkit: verbs/check failed (exit $status, attempt $n of $MAX). Fix the failure before stopping." >&2
exit 2
