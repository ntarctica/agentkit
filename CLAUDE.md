@AGENTS.md

## Claude Code

- Workflows are skills: `/brief` `/architecture` `/acceptance` `/execute` `/characterize` `/migrate` `/retro` `/map`.
- The Stop hook runs the dependency check and `verbs/check`, and blocks completion on failure. Fix the failure. Do not retry unchanged.
- Use subagents for broad searches. Keep the main context small.
- A PreToolUse hook denies installs and `npx` runs of packages not in `.agentkit/deps.json`. Ask the user to approve. Do not work around it.
