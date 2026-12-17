## Project

agentkit: CLI that syncs agent harness files into projects and runs evals.

- Runtime: Node 26 (mise.toml), TypeScript 7, run from source via type stripping. Erasable syntax only. Relative imports use `.ts`.
- No runtime dependencies. Dev only: typescript, biome, @types/node.
- Layout: `src/core` sync engine, `src/eval` eval runner and stats, `src/github` PR flow and risk policy, `kit/` payload rendered into projects.
- Contracts between modules: `src/types.ts`.
- Tests: `node:test`. Unit in `test/<module>/`, boundary in `test/contract/`.

## Decisions

- Strict ownership: managed files are overwritten on sync, never merged. Project content lives in project-owned files.
- AGENTS.md is canonical. Tool files (CLAUDE.md, skills, settings) are generated from kit + overlays.
- Gates are deterministic: git hooks and CI call verbs. Tool-specific hooks are accelerators only.
- Dependency policy is enforced by managed `.agentkit/bin/deps.ts`, called from managed hooks and CI, not from project verbs. Allowlist is project-owned `.agentkit/deps.json`.
- Cargo support parses Cargo.toml and Cargo.lock in `deps.ts` (own TOML subset parser). Hooks never require `cargo`; CI adds `cargo metadata --locked`.
- Eval trials from the CLI default to containers: setup on the default network, agent on an internal network behind the registry/egress proxy, grader with no network. The library `runEval` defaults to host.
- Agents ship through PRs as a GitHub App bot. The required `pr-policy` check computes the risk tier from `.agentkit/pr.json` rules (agent may raise, never lower); low risk auto-merges by squash, high risk needs a human approval. Every PR carries a verified review record with one recheck of fixes.
- Pull requests run only the cheap `checks` job (verify, deps, shape, cargo lockfile, `verbs/check`, Vale) and the required `gate` summary (`if: always()`, fails unless `checks` succeeded). `verbs/contract` and `verbs/audit` run in the pre-push hook, which `agentkit sync` installs (`core.hooksPath`) and Claude Code may not bypass (`--no-verify` is denied). They run in GitHub Actions only on manual dispatch (`agentkit-full.yml`, sharded by `ci.contractShards`, passed as `CONTRACT_SHARD=k/n`). Tradeoff: no independent CI run of contract or audit per PR. This is an owner decision against the deterministic-gates rule above, for minutes. A push without the hook (another agent or a person with `--no-verify`, a clone without `agentkit sync`, a web edit) reaches `gate` with contract and audit never run. Linux-only failures, merge skew and new advisories surface only when someone runs the full suite. Required checks are `gate` and `pr-policy`.
- CI is three workflows. `agentkit.yml` runs only on pull_request opened, synchronize and reopened, one run per PR at a time. Metadata events start no code workflow, so they create no skipped `gate`, which would count as passing, and the head commit's result stands. `agentkit-policy.yml` runs pr-policy on every PR event and review. `agentkit-full.yml` runs only on workflow_dispatch. No run on push to main or on a schedule. Changing a PR's base branch (`edited`) does not re-run `checks`; push a commit or close and reopen.
- Contributor context: in a repository with 50 or more merged PRs, a PR whose contributor (author, or the assignees of a bot PR, recorded by `pr create` from the user's own token) is a non-owner with fewer than 3 merged PRs or none in 90 days is high risk, ignores yolo, and needs an owner's approval and a `Catch-up:` line. Thresholds are constants in code. Facts come from one REST search and, for established repositories, one GraphQL search query; unreadable facts fail closed. Tradeoff: the assignee is trusted, so it catches mistakes, not an agent naming someone else.
- Six workflows: `plan`, `execute`, `review`, `ship`, `migrate`, `retro`. One approval per change, only when the plan is high risk. Tradeoff: a low-risk plan that should have been high risk is caught by `review` and `pr-policy`, not before the code is written. One implementer on the session's model: model quality matters more than agent count, and tiers tied the harness to one vendor's model names.
