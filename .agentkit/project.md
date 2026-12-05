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
- Pull requests run only the cheap `checks` job (verify, deps, shape, cargo lockfile, `verbs/check`, Vale) and the required `gate` summary (`if: always()`, fails unless `checks` succeeded). `verbs/contract` and `verbs/audit` run in the pre-push hook, which `agentkit sync` installs (`core.hooksPath`) and Claude Code may not bypass (`--no-verify` is denied). They run in GitHub Actions only on manual dispatch (`agentkit-full.yml`, sharded by `ci.contractShards`, passed as `CONTRACT_SHARD=k/n`). Tradeoff: no independent CI run of contract or audit per PR. This is an owner decision against the deterministic-gates rule above, for minutes. A push without the hook (another agent or a person with `--no-verify`, a clone without `agentkit sync`, a web edit) reaches `gate` with contract and audit never run. Linux-only failures, merge skew and new advisories surface only when someone runs the full suite. Required checks are `gate` and `pr-policy`.
- CI is three workflows. `agentkit.yml` runs only on pull_request opened, synchronize and reopened, one run per PR at a time. Metadata events start no code workflow, so they create no skipped `gate`, which would count as passing, and the head commit's result stands. `agentkit-policy.yml` runs pr-policy on every PR event and review. `agentkit-full.yml` runs only on workflow_dispatch. No run on push to main or on a schedule. Changing a PR's base branch (`edited`) does not re-run `checks`; push a commit or close and reopen.
