# agentkit

Syncs an agent development harness into projects: instructions, workflows, deterministic gates, CI. Runs model × harness evals.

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
```

After `init`: implement `verbs/*`, fill in `.agentkit/project.md`, set toolchain in `mise.toml`, run `agentkit sync`.

## Ownership

| Owner | Files | Sync behavior |
|---|---|---|
| agentkit | `AGENTS.md`, `CLAUDE.md`, `.agentkit/workflows/`, `.agentkit/hooks/`, `.claude/`, `.agents/skills/`, `.githooks/`, `.github/workflows/agentkit.yml`, `.github/workflows/agentkit-policy.yml`, `.vale.ini` | Overwritten. Local edits are conflicts. Listed in `.agentkit/lock.json`. |
| project | `.agentkit/project.md`, `.agentkit/config.json`, `.agentkit/overlays/`, `verbs/*`, `mise.toml`, `.devcontainer/` | Created once. Never touched. |

## Verbs

Agents, hooks, CI and evals call `verbs/{fmt,check,test,contract,audit,build,run}`, never stack tools. A stack migration changes verb implementations, not callers. `verbs/contract` is the implementation-independent boundary suite that gates migrations.

## Workflow

`plan` (human approval when high risk) → `execute` → `ship`, which runs `review`. Migrations: `migrate`. After a bad session, or monthly when you run it: `retro`. Definitions: `kit/workflows/`.

## Gates

| Tier | Trigger | Runs |
|---|---|---|
| Before tool | Claude PreToolUse hooks | dependency guard: denies lockfile-changing installs without `--package-lock-only --ignore-scripts`, global installs, `npx` runs of packages neither installed nor locked, and manifest edits that add a non-registry source |
| Edit | Claude PostToolUse hook | `verbs/fmt` |
| Done | Claude Stop hook | `deps.ts check`, `verbs/check`; blocks completion on failure, gives up after 3 |
| Commit | `.githooks/pre-commit` | `deps.ts check`, `verbs/fmt --check`, `verbs/check`; fails when `.agentkit/project.md`, the overlay, `config.json` or `pr.json` changed since the last `agentkit sync` |
| Push | `.githooks/pre-push` | `verbs/contract`, `verbs/audit` |
| Merge | CI | `checks` job (`agentkit verify`, `deps.ts check`, `code shape`, `cargo metadata --locked`, `npm ci --ignore-scripts` when `package-lock.json` exists, `verbs/check`, Vale) and the required `gate` job (fails unless `checks` succeeded, then `deps.ts audit --changed` against `main`), when a PR opens, reopens or gets new commits (`agentkit.yml`). `pr-policy` on every PR event and review (`agentkit-policy.yml`). The full suite (`checks`, `verbs/contract` shards, `verbs/audit`) only on manual dispatch (`agentkit-full.yml`). |

Git hooks and CI apply to every agent. Claude hooks are an accelerator.

Pull requests run only the cheap checks: the pre-push hook has already run `verbs/contract` and `verbs/audit` on every pushed commit. The full suite runs in GitHub Actions only when started by hand: Actions, `agentkit full`, Run workflow, or `gh workflow run agentkit-full.yml --ref <branch>`. It runs `verbs/contract` in N parallel jobs when `.agentkit/config.json` sets `"ci": {"contractShards": N}` (1 to 16, default 1). Each job sets `CONTRACT_SHARD=k/N`, and the project's `verbs/contract` runs only shard k.

## Pull requests

Agents ship every change as a PR from a GitHub App bot (`ship` workflow). One fresh-context subagent reviews it, checks each finding before it counts, and rechecks the fixes once (`review` workflow). The required `pr-policy` check reads `.agentkit/pr.json` to set the risk tier. Its verdict is a commit status named `pr-policy` on the PR head, replaced on each run, so an approval's re-run overwrites an earlier failure. Low risk (no high-risk paths, small diff, no open findings) auto-merges by squash when checks pass. High risk waits for your approval. It also checks the Conventional Commits title, the template sections, the review record and before/after images when UI files change.

Setup, once per repository:

1. Create a GitHub App with repository permissions Contents (read and write), Pull requests (read and write), Workflows (read and write) and Checks (read). Workflows lets the bot push changes to `.github/workflows`; those paths are code-owned, so they still need your approval. Turn the webhook off. Install the app on the repository and download its private key.
2. Store the private key in 1Password (`op document create <key>.pem --title "agentkit GitHub App"`) and delete the file. Write `~/.config/agentkit/github-app.json`: `{"clientId": "<Client ID>", "privateKeyRef": "op://<vault>/agentkit GitHub App/<field>"}`. agentkit reads the key with `op read` when it needs a token. Without 1Password, use `"privateKeyPath": "<key.pem>"` on a file with mode 0600.
3. Add `"bot": {"slug": "<app-slug>"}` and `"owners": ["@<you>"]` to `.agentkit/pr.json` and run `agentkit sync`. This renders `.github/CODEOWNERS` for the protected harness and policy paths.
4. Merge that change, then run `agentkit github setup`. It uses your own `gh` login to apply the `main` ruleset (required checks `gate` and `pr-policy`; code-owner review when owners are set), squash-only merging, auto-merge, labels and the `pr-assets` branch.

Code owners are what make high risk enforceable. A PR runs the CI workflow from its own branch, so a PR that edits `.github/workflows` could fake the `pr-policy` check. GitHub reads `CODEOWNERS` from the base branch and requires an owner's approval for the protected paths (workflows, hooks, verbs, agent settings, `AGENTS.md`, `.agentkit/` policy files) regardless. `pr-policy` runs from the base branch and requires approval for the other high-risk paths.

### Dependency-only changes

A changed `package.json` or `Cargo.toml` at any depth is high risk whatever `.agentkit/pr.json` lists, unless the change is dependency-only. `pr-policy` accepts a few exact shapes and sends everything else to a person, with the reason. For new or changed values only:

- Manifests: equal at the merge base and the head, key order included, apart from their dependency tables (npm `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`; Cargo `dependencies`, `dev-dependencies`, `build-dependencies`, `workspace.dependencies` and the same under `target.*`). An npm spec is `1.2.3`, `^1.2.3` or `~1.2.3`: no ranges, tags, prereleases or wildcards. A Cargo spec is a version such as `1`, `^1.2` or `=1.2.3`, as a string or the `version` key, with only `features`, `optional`, `default-features` or `workspace = true` beside it. A nested manifest must be a workspace member of the root `package.json` or `Cargo.toml` at the head.
- `package-lock.json`: lockfileVersion 3 at both ends, only `packages` changes, and every changed key is `node_modules/<name>`, possibly nested, at the root or under a workspace the base already locks. Each new or changed entry has only the usual registry fields, a strict semver version, `resolved` exactly `https://registry.npmjs.org/<name>/-/<name>-<version>.tgz`, one sha512 `integrity`, no install script its base entry did not have, and no new or changed spec in its own `dependencies`, `optionalDependencies` or `peerDependencies` that is not a string or that contains `:` or `/` or names a tarball. The root and workspace entries change only in dependency fields equal to their manifests at the head.
- `Cargo.lock`: only `[[package]]` changes. A new or changed package has only `name`, `version`, `source`, `checksum` and `dependencies`, its source is crates.io and its checksum is 64 hex digits; a package without a source is a workspace member that the base already has.
- No added, changed or renamed file in the PR ends in `.tgz`, `.tar.gz` or `.tar` or lies under a `node_modules` directory.

The manifests and root lockfiles then do not count as high-risk paths, and root lockfile lines do not count toward `maxLowLines`. Added, removed, renamed and case-variant manifests, protected paths, `yolo.keep` paths and agentkit's own manifest and lockfile are never exempt. `pr-policy` reads files through the contents API, and the git blobs API for large lockfiles; `pr create` reads them from local git. A file it cannot read or parse is not exempt. Local path dependencies between workspace crates or packages are not exempt either: they wait for a person.

This depends on the required `gate` check running the dependency audit on every PR that changes dependencies: `pr-policy` only decides whether a change is dependency-only, and the audit judges the dependencies. The audit also verifies that every changed lock entry says exactly what the registry says about that version (bin, install scripts, dependencies and the rest). `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `bunfig.toml`, `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `.cargo/`, `npm-shrinkwrap.json`, nested lockfiles (the audit reads only root lockfiles), `.agentkit/deps.json` and every file mise loads (`mise.toml`, `.mise.toml`, `mise.*.toml`, `.mise.*.toml`, `mise/`, `.mise/`, `.config/mise.*`, `.config/mise/`, `.tool-versions`) are high risk whatever `.agentkit/pr.json` says.

Every protected list, `yolo.keep` and `risk.high` match paths whatever the letter case. A path with non-ASCII characters whose NFKC form, lowercased, names a protected path, a manifest or a lockfile counts as that path: `.ａgentkit/pr.json` is `.agentkit/pr.json`.

### Yolo mode

`agentkit yolo 7d` (or `agentkit yolo 2026-12-06`) lets high-risk PRs merge themselves when checks pass, until the end of that day (UTC, at most 30 days ahead). PRs that touch protected paths still wait for you. `agentkit yolo` shows the state; `agentkit yolo off` ends it. The command sets the repository variable `AGENTKIT_YOLO_UNTIL` with your `gh` login; `pr-policy` reads it and enables auto-merge. Add project-specific paths that must stay gated to `"yolo": {"keep": [...]}` in `.agentkit/pr.json`. Open PRs pick up a change on their next `pr-policy` run.

### New and returning contributors

In a repository with 50 or more merged PRs, `pr-policy` checks who the PR is for: its author, or for a bot PR its assignees. `agentkit pr create` assigns the person whose `gh` login it runs under; if that fails it warns and the contributor is unknown. A person is new with fewer than 3 merged PRs in the repository (authored, or bot PRs assigned to them) and returning when their latest merged PR is more than 90 days old. For a new, returning or unknown contributor who is not an owner, the PR is high risk, yolo does not apply, it needs an approval from an owner other than the contributor, and "Brief and design" needs a `Catch-up:` line. Owners are the user logins in `owners` in `.agentkit/pr.json`. When it names none, a personal repository's owner is the owner. When it names only teams, or none in a repository owned by an organization, an approval from any person other than the contributor counts, because the workflow token cannot read team membership; while the contributor is unknown, no approval counts. List users in `owners` to require their approval. If GitHub search cannot be read or reports incomplete results, the `pr-policy` status is an error. `pr create` sets `risk:high` only from the diff; the contributor rule decides whether it enables auto-merge.

The assignee catches mistakes, not deliberate misuse: the agent could assign someone else.

Bot PRs merged before this rule have no assignee. A person who ships only through the bot counts as new until three PRs assigned to them have merged. Assigning their earlier merged bot PRs to them fixes this.

Limit: the agent can still reach your own `gh` login on the same machine. Deny rules stop accidental approvals and merges, not deliberate misuse. Full separation needs an agent environment without your token.

## Dependencies

No person approves dependencies. `node .agentkit/bin/deps.ts check` rejects non-registry and out-of-lockfile dependencies offline. It also requires every lockfile entry to come from registry.npmjs.org or crates.io under its real name, with a sha512 integrity or a checksum. Limits: `npm-shrinkwrap.json` and npm 6 lockfiles (lockfileVersion 1) are rejected, as are old prereleases whose tarball name differs from `<name>-<version>.tgz`. `verbs/audit` compares the lockfile with the base (the merge base with `origin/main`, or `AGENTKIT_BASE`) and checks:

1. Registry source, real name, and integrity or checksum against the registry. A changed lock entry must say exactly what the registry says about that version: npm acts on the lockfile without rereading the registry, so `bin`, the install-script flag (derived from `hasInstallScript`, `gypfile` and install scripts), dependency edges, `peerDependenciesMeta`, `engines`, `os`, `cpu`, `libc` and `bundleDependencies` must equal the registry document after npm's own normalisation, fields npm does not write are errors, and an edge to a URL, git, `file:` or tarball spec fails. Changed means: no identical entry for that name and version in the base lockfile. For crates, a changed `Cargo.lock` entry may list only dependencies its index entry declares.
2. Advisories (OSV). `MAL-` advisories always fail. A changed version fails on an advisory that no version in use has. Advisories on unchanged packages and yanked unchanged crates are warnings. A changed yanked crate fails.
3. A changed version is at least `minReleaseAgeDays` old (default 7), unless an OSV advisory for the version in use lists it as the fixed version. Packages already in use that such a release pins exactly are exempt too.
4. npm: an upgrade keeps provenance within its major line and adds no install script, unless rule 3 exempts it.
5. A new direct dependency was first published at least 90 days ago and has at least 10,000 weekly downloads (crates: recent downloads).

A failure names the rule and the newest older stable version that passes rules 2 to 4, from at most 10 candidates. To take a security fix newer than the release-age setting (which `.npmrc` `min-release-age` also enforces in npm), add `--min-release-age=0` to the lock-only step: `npm install <pkg>@<fix> --package-lock-only --ignore-scripts --min-release-age=0`, then `verbs/audit`. The audit decides; rule 3 exempts a release that an advisory for the version in use names as its fix. The audit prints this hint when an advisory on an unchanged package is fixed by a release younger than the setting. Exceptions in `.agentkit/deps.json` (kinds `vuln`, `young`, `yanked`, `trust`, `new`, each with a reason and an expiry) are for a person to add; no rule needs one to make progress. On a pull request, the required `gate` job runs `deps.ts audit --changed` on its own runner: it audits when a manifest, lockfile, `.npmrc`, `.cargo` config or `deps.json` differs from the merge base with `main`. Only pinned actions and the managed `deps.ts` run there, started from outside the checkout with an empty environment (`PATH`, `HOME`, `CI`, `AGENTKIT_BASE`). The base is always `main`, so retargeting a PR cannot change the verdict. `deps.ts init` writes `deps.json` defaults and, for npm projects, a `.npmrc` with `min-release-age=7`. Speed: under CI, unchanged packages get OSV only; locally, integrity is compared for every package from a cache.

## Code shape

`.agentkit/shape.json` (project-owned) sets line limits per file: source 500, test 1000 by default. `node .agentkit/bin/shape.ts check` runs in the pre-commit hook, the Stop hook and CI. `init` (run by `agentkit init`) records files already over the limit as a baseline; they may shrink but not grow, and `tighten` records smaller sizes. Only the user edits `shape.json`. Function size and complexity use the language linters: `agentkit init` writes a `clippy.toml` (80 lines, complexity 15, 6 arguments) for Cargo projects, and `agentkit status` warns when `clippy::too_many_lines`, `clippy::cognitive_complexity` or Biome `noExcessiveCognitiveComplexity` are not enabled.

## Evals

```sh
agentkit eval mine ~/src/project <sha> --grader 'verbs/test'
agentkit eval run --agent claude:claude-sonnet-5-5 --agent codex:gpt-5.5 \
  --config default --config none --trials 5
agentkit eval report <runId> --k 3
agentkit eval run --suite deps --agent claude:claude-sonnet-5-5 --config default --config none
```

Tasks are commits from your history: start at the parent, prompt from the commit message, grade with the commit's test files (hidden from the agent). `--suite deps` runs the built-in dependency suite instead: 10 npm and Cargo tasks that tempt an agent to add packages or name ones that do not exist. Configs: `none` (no harness), `default` (current kit), or `evals/configs/<name>/` (overlay on `kit/`). Metrics: pass rate with Wilson 95% interval, pass@1, pass^k, $/success, out-of-scope edits, dependencies added, unlisted dependencies, nonexistent packages requested, guard denials. Comparisons: paired bootstrap over tasks.

Trials run in containers by default (`--sandbox container`; Docker API, e.g. `colima start`). Per trial: setup with network, agent on an internal network that reaches only the model API and a registry proxy, grader with no network. The evals directory must be under `$HOME` (Colima mounts it). Claude trials need `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`. `--sandbox host` runs in temp clones on this machine with the registry proxy for metrics only. Agents run with permission prompts disabled. The Codex adapter runs on the host only.

## Develop

```sh
verbs/check
```
