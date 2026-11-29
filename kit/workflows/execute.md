---
name: execute
description: Implement an approved design until all gates pass.
---

# execute

You plan, slice, delegate and verify. Subagents implement. A one-line or trivial fix you make yourself; the handoff costs more than the work.

1. Split the approved design into slices. A slice is one behavior with its test, small enough for one agent to finish and commit.
2. Write a slice brief for each slice (format below). The brief is the subagent's whole context: name files, tests and gates, not your reasoning.
3. Delegate each slice to a subagent. Independent slices run in parallel, each in its own worktree on its own branch. Dependent slices run in order on the feature branch.
4. When a subagent stops, read its report and check the branch and working tree before rerunning anything: `git log`, `git diff` and `git status` since the slice started. Committed work is kept; a rerun starts from it.
5. Act on a `blocked` report by its kind:
   - `capability`: send the same brief one tier up, with the commits and the report. The top tier runs at most once per slice; if it is blocked too, ask the human.
   - `access` or `decision`: ask the human. A stronger model does not fix these.
   - `design`: return to `architecture`.
6. Integrate the slices on the feature branch. Run `verbs/check` and `verbs/contract` yourself; a subagent's report is not proof.
7. Do not modify frozen acceptance tests. If one is wrong, stop and say why.
8. If the design does not survive contact with the code, stop and return to `architecture`. Do not silently diverge.
9. Ship it with the `ship` workflow: a pull request with a review, never a direct push to `main`.
10. Report: what changed, gate results (last line of each), the PR link and risk tier, anything deferred or escalated.

## Slice brief

```
Goal: <one behavior, in one sentence>
Branch: <branch to commit on>
Files: <files to read and change>
Test first: <the failing test to write, and where>
Frozen: <tests and fixtures not to edit>
Gates: verbs/check
Out of scope: <what not to touch>
Stop when: the same failure twice (capability); credentials or access (access); a decision the brief does not make (decision); the design does not hold (design). Commit only when verbs/check passes, then report.
```

A slice that runs more than about 30 minutes without a new commit is stuck: check the branch and decide whether to stop it.
