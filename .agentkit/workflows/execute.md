---
name: execute
description: Implement an approved design until all gates pass.
---

# execute

1. Implement in small steps. Run `verbs/check` after each.
2. Run `verbs/contract` before reporting done.
3. Do not modify frozen acceptance tests. If one is wrong, stop and say why.
4. If the design does not survive contact with the code, stop and return to `architecture`. Do not silently diverge.
5. Ship it with the `ship` workflow: a pull request with a review, never a direct push to `main`.
6. Report: what changed, gate results (last line of each), the PR link and risk tier, anything deferred.
