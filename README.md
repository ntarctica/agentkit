# agentkit

Syncs an agent development harness into projects: instructions, workflows, deterministic gates, CI. Runs model × harness evals. Local web UI for both.

## Install

```sh
git clone git@github.com:ntarctica/agentkit.git ~/src/agentkit
cd ~/src/agentkit && mise install && npm install && npm link
```

## Use

```sh
agentkit init ~/src/project     # managed files + project-owned stubs
agentkit sync ~/src/project     # re-render after agentkit changes
agentkit verify                 # exit 1 on drift (CI runs this)
agentkit ui                     # http://127.0.0.1:4717, scans ~/src
```

After `init`: implement `verbs/*`, fill in `.agentkit/project.md`, set toolchain in `mise.toml`, run `agentkit sync`.

## Ownership

| Owner | Files | Sync behavior |
|---|---|---|
| agentkit | `AGENTS.md`, `CLAUDE.md`, `.agentkit/workflows/`, `.agentkit/hooks/`, `.claude/`, `.agents/skills/`, `.githooks/`, `.github/workflows/agentkit.yml`, `.vale.ini` | Overwritten. Local edits are conflicts. Listed in `.agentkit/lock.json`. |
| project | `.agentkit/project.md`, `.agentkit/config.json`, `.agentkit/overlays/`, `verbs/*`, `mise.toml`, `.devcontainer/` | Created once. Never touched. |

## Verbs

Agents, hooks, CI and evals call `verbs/{fmt,check,test,contract,build,run}`, never stack tools. A stack migration changes verb implementations, not callers. `verbs/contract` is the implementation-independent boundary suite that gates migrations.

## Workflow

`brief` → `architecture` (human approval) → `acceptance` (human approval) → `execute`. Migrations: `characterize` → `architecture` → `acceptance` → `migrate`. Definitions: `kit/workflows/`.

## Gates

| Tier | Trigger | Runs |
|---|---|---|
| Edit | Claude PostToolUse hook | `verbs/fmt` |
| Done | Claude Stop hook | `verbs/check`, blocks completion on failure, gives up after 3 |
| Commit | `.githooks/pre-commit` | `verbs/fmt --check`, `verbs/check` |
| Push | `.githooks/pre-push` | `verbs/contract` |
| Merge | CI | `agentkit verify`, `verbs/check`, `verbs/contract`, Vale |

Git hooks and CI apply to every agent. Claude hooks are an accelerator.

## Evals

```sh
agentkit eval mine ~/src/project <sha> --grader 'verbs/test'
agentkit eval run --agent claude:claude-sonnet-5-5 --agent codex:gpt-5.5 \
  --config default --config none --trials 5
agentkit eval report <runId> --k 3
```

Tasks are commits from your history: start at the parent, prompt from the commit message, grade with the commit's test files (hidden from the agent). Configs: `none` (no harness), `default` (current kit), or `evals/configs/<name>/` (overlay on `kit/`). Metrics: pass rate with Wilson 95% interval, pass@1, pass^k, $/success, out-of-scope edits. Comparisons: paired bootstrap over tasks.

Trials run in temp clones on the host, not containers. Agents run with permission prompts disabled.

## Develop

```sh
verbs/check
```
