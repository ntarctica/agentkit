#!/bin/sh
# Managed by agentkit. Do not edit.
# Claude Code Stop hook: run the dependency check, then verbs/check. Exit 2 blocks the stop and sends stderr to the model.
# Loop guard: the third consecutive failure exits 0 so a gate that cannot pass does not trap the session.
cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" || exit 0
cat >/dev/null 2>&1

MAX=3
state=.agentkit/.state
counter=$state/stop-attempts

run() {
  if command -v mise >/dev/null 2>&1 && [ -f mise.toml ]; then
    mise exec -- "$@"
  else
    "$@"
  fi
}

gate=""
status=0
if [ -f package.json ] || [ -f Cargo.toml ] || git ls-files -- '*package.json' '*Cargo.toml' ':!:.agentkit/**' 2>/dev/null | grep -q .; then
  gate="dependency check"
  if command -v mise >/dev/null 2>&1 && [ -f mise.toml ] || command -v node >/dev/null 2>&1; then
    out=$(run node .agentkit/bin/deps.ts check 2>&1)
    status=$?
  else
    out='agentkit: node not found; add node = "26" to mise.toml'
    status=1
  fi
fi

if [ "$status" -eq 0 ] && [ -f .agentkit/bin/shape.ts ]; then
  # Without node the check cannot run; CI still enforces it.
  if command -v mise >/dev/null 2>&1 && [ -f mise.toml ] || command -v node >/dev/null 2>&1; then
    gate="code shape"
    out=$(run node .agentkit/bin/shape.ts check 2>&1)
    status=$?
  else
    echo "agentkit: node not found; code shape check skipped" >&2
  fi
fi

if [ "$status" -eq 0 ]; then
  if [ ! -f verbs/check ] || grep -q 'agentkit: unimplemented' verbs/check; then
    rm -f "$counter"
    echo "agentkit: verbs/check is a stub; stop gate skipped" >&2
    exit 0
  fi
  out=$(run verbs/check 2>&1)
  status=$?
  gate="verbs/check"
fi

if [ "$status" -eq 0 ]; then
  rm -f "$counter"
  exit 0
fi

n=$(cat "$counter" 2>/dev/null)
case $n in '' | *[!0-9]*) n=0 ;; esac
n=$((n + 1))

if [ "$n" -ge "$MAX" ]; then
  rm -f "$counter"
  echo "agentkit: $gate failed $n consecutive times; stop gate gave up. The change is not verified." >&2
  exit 0
fi

mkdir -p "$state"
echo "$n" >"$counter"
printf '%s\n' "$out" | tail -n 40 >&2
echo "agentkit: $gate failed (exit $status, attempt $n of $MAX). Fix the failure before stopping." >&2
exit 2
