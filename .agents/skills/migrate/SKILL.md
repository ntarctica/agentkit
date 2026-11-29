---
name: migrate
description: Replace an implementation behind a fixed boundary using differential testing.
---

# migrate

Preconditions: `characterize` done, architecture approved, `verbs/contract` green on the old implementation.

1. Build the new implementation behind the same boundary.
2. Differential loop: run old and new on identical inputs (fixtures, then generated). Diff outputs.
3. Nonempty diff: fix new implementation, rerun. Do not edit fixtures to match new output.
4. A diff that reflects a bug in the old implementation: stop, report, wait for a decision.
5. Done when: fixture diff empty, N generated inputs diff empty (N from brief), `verbs/contract` green against new.
6. Switch verbs to the new implementation in a separate commit.
