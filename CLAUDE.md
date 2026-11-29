@AGENTS.md

## Claude Code

- Workflows are skills: `/brief` `/architecture` `/acceptance` `/execute` `/characterize` `/migrate` `/retro` `/map` `/ship` `/review`.
- Run the `review` workflow as a subagent (Agent tool) with only the diff, brief and design, so it does not inherit your reasoning.
- The Stop hook runs the dependency check and `verbs/check`, and blocks completion on failure. Fix the failure. Do not retry unchanged.
- Use subagents for broad searches. Keep the main context small.
- `execute` delegates slices to the implementer subagents (`.claude/agents/`). `implementer` (Sonnet) is the default. `implementer-deep` (Opus) takes slices touching locking, concurrency, migrations, auth, security or protected paths. `implementer-max` (Fable) only takes a slice `implementer-deep` reported `blocked: capability`, once.
- On `status: blocked`, check the branch and working tree. Only `blocked: capability` goes one tier up; `access` and `decision` go to the human, `design` back to `architecture`. Run parallel slices with `isolation: worktree`.
- A PreToolUse hook denies installs and `npx` runs of packages not in `.agentkit/deps.json`. Ask the user to approve. Do not work around it.
