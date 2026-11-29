---
name: brief
description: Start of any non-trivial change. Resolve the intent brief through questions before design.
---

# brief

Input: intent brief from the human (issue, PR description or message).

```
Goal:
Constraints:
Non-goals:
Done when:
Open questions:
```

1. Read the brief, then the code it touches.
2. List what is ambiguous, contradictory, or decided by default. Include questions the human did not anticipate: edge cases, failure modes, scale, migration of existing data, user-visible changes.
3. Ask. Batch questions. Offer options with a recommendation where one exists.
4. Repeat until every Done-when item is testable.
5. Output the resolved brief. Next: `architecture` (or `characterize` for migrations).

Do not write code or propose an implementation in this step.
