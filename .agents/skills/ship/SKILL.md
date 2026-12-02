---
name: ship
description: Ship a finished change as a pull request: branch, review, visuals, PR, then auto-merge (low risk) or wait for a human (high risk).
---

# ship

Every change reaches `main` through a pull request. Do not push to `main`, approve PRs or merge them.

1. Branch: `git switch -c <type>/<short-slug>` from an up-to-date `main` if you are not on one already.
2. Commit in Conventional Commits form: `type(scope): subject`, at most 72 characters. Types: feat, fix, refactor, perf, test, docs, build, ci, chore, revert. The `commit-msg` hook rejects anything else.
3. Gates: `verbs/check` and `verbs/contract` pass. Note their last lines.
4. Review: run the `review` workflow with a fresh-context subagent. Resolve blocking findings and recheck once.
5. Visuals: if the diff touches the UI paths in `.agentkit/pr.json`, capture Before (on `main`) and After (on the branch) screenshots of each changed view. If an interaction changed, record a short GIF. Upload after the PR exists: `agentkit pr assets <files>... --pr N`, then paste the printed links into Visuals with `agentkit pr update`.
6. Description: fill every section of `.github/pull_request_template.md` and include the review record. "Brief and design" holds the approved design in compact form: `Goal:`, `Design:`, `Alternatives:` (each with why it lost), `Risks:`. A change that skipped the design steps writes `Trivial: <reason>`. `pr-policy` fails a PR without a filled `Goal:` and `Alternatives:`, or `Trivial:`.
   Hard problems: if the change solves, changes or discovers a hard problem, add or update its entry in `docs/hard-problems.md` in the same PR.
7. Open: `agentkit pr create --title "<type(scope): subject>" --body-file <file>`. It pushes and opens the PR as the agent's GitHub App, labels the risk tier and enables auto-merge for low risk.
8. Follow-up commits (review fixes, CI fixes): commit, then `agentkit pr push`. Never `git push` to the PR yourself; that pushes as the human.
9. Report the PR link and tier. Low risk: it merges when the checks pass. High risk: tell the human it needs their approval and merge. `agentkit pr status` shows what is still failing.

Fix a failing `pr-policy` check by updating the PR, not by changing `.agentkit/pr.json`. Only a human edits that file.
