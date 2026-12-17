@AGENTS.md

## Claude Code

- Workflows are skills: `/plan` `/execute` `/review` `/ship` `/migrate` `/retro`.
- Run the `review` workflow as a subagent (Agent tool) with only the diff and the plan, so it does not inherit your reasoning.
- The Stop hook runs the dependency check and `verbs/check`, and blocks completion on failure. Fix the failure. Do not retry unchanged.
- Use subagents for broad searches. Keep the main context small.
- `execute` delegates slices to the `implementer` subagent (`.claude/agents/`), which runs on the session's model. Run parallel slices with `isolation: worktree`.
- A PreToolUse hook denies installs that change the lockfile without `--package-lock-only --ignore-scripts`, and `npx` runs of packages that are neither installed nor locked. Follow the sequence it gives. Do not work around it.
