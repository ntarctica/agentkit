#!/bin/sh
# Managed by agentkit. Do not edit.
# Claude Code PreToolUse hook (Edit|Write|MultiEdit): deny package.json and Cargo.toml edits that add
# a dependency outside .agentkit/deps.json. Accelerator only. The gate is `deps.ts check` in git hooks and CI.
cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" || exit 0

if command -v node >/dev/null 2>&1; then
  exec node .agentkit/bin/deps.ts guard
elif command -v mise >/dev/null 2>&1 && [ -f mise.toml ]; then
  exec mise exec -- node .agentkit/bin/deps.ts guard
fi
cat >/dev/null 2>&1
echo "agentkit: node not found; dependency guard skipped" >&2
exit 0
