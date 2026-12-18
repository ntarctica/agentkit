#!/bin/sh
# Managed by agentkit. Do not edit.
# Claude Code PreToolUse hook (Bash): deny lockfile-changing installs that would run scripts, non-registry
# sources and global installs. Accelerator only. The gate is `deps.ts check` and `deps.ts audit`.
cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" || exit 0

if command -v node >/dev/null 2>&1; then
  exec node .agentkit/bin/deps.ts guard
elif command -v mise >/dev/null 2>&1 && [ -f mise.toml ]; then
  exec mise exec -- node .agentkit/bin/deps.ts guard
fi
cat >/dev/null 2>&1
echo "agentkit: node not found; dependency guard skipped" >&2
exit 0
