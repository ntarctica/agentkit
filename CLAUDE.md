@AGENTS.md

## Claude Code

- Workflows are skills: `/brief` `/architecture` `/acceptance` `/execute` `/characterize` `/migrate` `/retro`.
- The Stop hook runs `verbs/check` and blocks completion on failure. Fix the failure. Do not retry unchanged.
- Use subagents for broad searches. Keep the main context small.
