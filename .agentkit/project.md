## Project

agentkit: CLI that syncs agent harness files into projects, runs evals, serves a web UI.

- Runtime: Node 26 (mise.toml), TypeScript 7, run from source via type stripping. Erasable syntax only. Relative imports use `.ts`.
- Zero runtime dependencies. Dev only: typescript, biome, @types/node.
- Layout: `src/core` sync engine, `src/eval` eval runner and stats, `src/ui` HTTP server, `ui/` static frontend (no build), `kit/` payload rendered into projects.
- Contracts between modules: `src/types.ts`.
- Tests: `node:test`. Unit in `test/<module>/`, boundary in `test/contract/`.

## Decisions

- Strict ownership: managed files are overwritten on sync, never merged. Project content lives in project-owned files.
- AGENTS.md is canonical. Tool files (CLAUDE.md, skills, settings) are generated from kit + overlays.
- Gates are deterministic: git hooks and CI call verbs. Tool-specific hooks are accelerators only.
- Dependency policy is enforced by managed `.agentkit/bin/deps.ts`, called from managed hooks and CI, not from project verbs. Allowlist is project-owned `.agentkit/deps.json`.
- Cargo support parses Cargo.toml and Cargo.lock in `deps.ts` (own TOML subset parser). Hooks never require `cargo`; CI adds `cargo metadata --locked`.
- Eval trials from the CLI and UI default to containers: setup on the default network, agent on an internal network behind the registry/egress proxy, grader with no network. The library `runEval` defaults to host.
- Each project's system map is project-owned `.agentkit/architecture.json` (parts, links, flows). The architecture step writes `architecture.proposed.json` (uncommitted) and commits the map on approval; the map's git history is the timeline. Drift warns, never blocks.
- Agents ship through PRs as a GitHub App bot. The required `pr-policy` check computes the risk tier from `.agentkit/pr.json` rules (agent may raise, never lower); low risk auto-merges by squash, high risk needs a human approval. Every PR carries a verified review record with one recheck of fixes.
