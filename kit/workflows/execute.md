---
name: execute
description: Implement an approved design until all gates pass.
---

# execute

You slice, delegate and verify. Subagents implement. A one-line or trivial fix you make yourself; the handoff costs more than the work.

1. Split the approved design into slices. A slice is one behavior with its test, small enough for one agent to finish and commit.
2. Write a slice brief for each slice (format below). The brief is the subagent's whole context: name files, tests and gates, not your reasoning.
3. Delegate each slice to a subagent. You are the only coordinator: subagents report to you, not to each other.
   - In parallel, each in its own worktree on its own branch: slices that touch different files, need no result from each other and share no bottleneck (one database, port, rate limit or slow gate).
   - In order on the feature branch: everything else. Extra agents do not speed up dependent work.
   - Do shared groundwork (types, schema, test helpers) first, in one slice.
4. When a subagent stops, read its report and check the branch and working tree before rerunning anything: `git log`, `git diff` and `git status` since the slice started. Committed work is kept; a rerun starts from it.
5. Act on a `blocked` report by its kind:
   - `capability`: take the slice over yourself, at most once, from the commits and the report. If you are blocked too, ask the human.
   - `access` or `decision`: ask the human.
   - `design`: return to `plan`.
6. Integrate the slices on the feature branch. Run `verbs/check` and `verbs/contract` yourself; a subagent's report is not proof.
7. Do not modify frozen boundary tests. If one is wrong, stop and say why.
8. If the design does not survive contact with the code, stop and return to `plan`. Do not silently diverge.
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
