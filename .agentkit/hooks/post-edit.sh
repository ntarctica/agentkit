#!/bin/sh
# Managed by agentkit. Do not edit.
# Claude Code PostToolUse hook: format after edits. Never blocks.
cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" || exit 0
cat >/dev/null 2>&1

[ -f verbs/fmt ] || exit 0
grep -q 'agentkit: unimplemented' verbs/fmt && exit 0

if command -v mise >/dev/null 2>&1 && [ -f mise.toml ]; then
  mise exec -- verbs/fmt >/dev/null 2>&1
else
  verbs/fmt >/dev/null 2>&1
fi
exit 0
