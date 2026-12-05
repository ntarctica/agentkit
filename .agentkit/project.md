## Project

agentkit: CLI that syncs agent harness files into projects, runs evals, writes a project tour page.

- Runtime: Node 26 (mise.toml), TypeScript 7, run from source via type stripping. Erasable syntax only. Relative imports use `.ts`.
- One runtime dependency: elkjs (diagram layout at tour generation). Dev only: typescript, biome, @types/node.
- Layout: `src/core` sync engine, `src/eval` eval runner and stats, `src/arch` system map model, `src/tour` tour page generator, `kit/` payload rendered into projects.
- Contracts between modules: `src/types.ts`.
- Tests: `node:test`. Unit in `test/<module>/`, boundary in `test/contract/`.

## Decisions

- Strict ownership: managed files are overwritten on sync, never merged. Project content lives in project-owned files.
- AGENTS.md is canonical. Tool files (CLAUDE.md, skills, settings) are generated from kit + overlays.
- Gates are deterministic: git hooks and CI call verbs. Tool-specific hooks are accelerators only.
- Dependency policy is enforced by managed `.agentkit/bin/deps.ts`, called from managed hooks and CI, not from project verbs. Allowlist is project-owned `.agentkit/deps.json`.
- Cargo support parses Cargo.toml and Cargo.lock in `deps.ts` (own TOML subset parser). Hooks never require `cargo`; CI adds `cargo metadata --locked`.
- Eval trials from the CLI default to containers: setup on the default network, agent on an internal network behind the registry/egress proxy, grader with no network. The library `runEval` defaults to host.
- Each project's system map is project-owned `.agentkit/architecture.json` (parts, links, flows). The architecture step writes `architecture.proposed.json` (uncommitted) and commits the map on approval; the map's git history is the timeline. Drift warns, never blocks.
- Each project's tour is one generated HTML page (`agentkit tour`): stories first, grounded in code evidence and the project's records (hard problems, merged PRs and their review records); layout computed with elkjs at generation; no server.
- Agents ship through PRs as a GitHub App bot. The required `pr-policy` check computes the risk tier from `.agentkit/pr.json` rules (agent may raise, never lower); low risk auto-merges by squash, high risk needs a human approval. Every PR carries a verified review record with one recheck of fixes.
- CI runs `checks`, `audit` and the contract shards in parallel. A matrix names checks per shard, so the required check keeps the name `gate`: a summary job (`if: always()`) that fails unless `checks` and every shard succeeded. Rulesets need no change. Shard count is project config (`ci.contractShards`), passed to `verbs/contract` as `CONTRACT_SHARD=k/n`.
- CI is two workflows. `agentkit.yml` (checks, contract shards, audit, gate) runs only on pull_request opened, synchronize and reopened, with one run per PR at a time. Metadata events start no code jobs, so they create no skipped check that would count as passing, and the head commit's results stand. `agentkit-policy.yml` runs pr-policy on every PR event and review. No run on push to main: each merge is a squash of a PR whose head passed. Required checks are not strict, so if main moved in between, a semantic conflict surfaces in the next PR's run, not on main. Without main runs no main-scoped cache is written, so a PR's first run compiles cold; later pushes to the same PR reuse its own cache. Changing a PR's base branch (`edited`) does not re-run the code checks; push a commit or close and reopen to re-run them.
