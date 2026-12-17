---
name: retro
description: After a session that went badly, and once a month when the human asks. Fix the harness, not just the code.
---

# retro

## After a bad session

1. Identify the first turn where the session diverged from the intended outcome.
2. Classify the cause: missing context, misleading tool output, slow or absent feedback, ambiguous goal, wrong design approved, model error.
3. Propose the smallest harness change that would have prevented it:
   - project fact → diff to `.agentkit/project.md`
   - general rule → diff to agentkit `kit/` (applies to all projects)
   - feedback gap → new or faster verb, gate or contract test
4. If the failure is reproducible, propose an eval task (`agentkit eval mine`).

## Once a month

1. Measure the last 30 days of merged PRs with `gh pr list`, and compare with the 30 days before:
   - speed: median time from PR open to merge
   - quality: reverted PRs divided by merged PRs
2. Find the longest wait: approval before the PR, CI, review or human merge. If the records do not show a wait, say so; do not guess.
3. Propose one change, for that wait only. If quality got worse, propose a test or gate for the missed defects instead.
4. Name one rule, gate or workflow step that did no work in the period, and propose removing it.

Output diffs only. Do not apply without approval.
