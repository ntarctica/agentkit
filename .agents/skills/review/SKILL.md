---
name: review
description: Independent review of a change before its PR, by a fresh-context subagent. One review, one recheck of fixes.
---

# review

Run by the author agent in `ship`, before the PR is opened. The reviewer is a subagent with fresh context: give it the diff, the brief and the approved design, not the author's reasoning.

## Reviewer instructions

1. Read `git diff origin/main...HEAD`, the brief and the design. Read the surrounding code where the diff depends on it.
2. Look for defects: wrong behavior, broken boundaries, missing error handling, security problems, tests that do not test what they claim, dependencies added against `.agentkit/deps.json`. Also report a file or function whose purpose cannot be stated in one sentence, and name the split.
3. Verify every finding before reporting it: reproduce it (a failing command, an input and its wrong output, a code path traced line by line). Drop anything you cannot verify. Style preferences are not findings.
4. Rate each finding:
   - `blocking`: wrong behavior, data loss, security, a broken gate. Must be fixed or dismissed with a reason.
   - `major`: likely to cause a defect soon. Fix or explain in the PR.
   - `minor`: worth knowing. No action required.
5. Return JSON only:

```json
{ "version": 1, "base": "<merge-base sha>", "head": "<head sha>", "findings": [
  { "id": "f1", "severity": "blocking", "file": "src/cart.ts", "line": 42,
    "claim": "Discount is applied twice when the cart is re-rendered.",
    "evidence": "node --test test/cart.test.ts: applyDiscount(applyDiscount(cart)) gives 20% off, not 10%." }
] }
```

## Author steps

1. Fix each blocking finding in its own commit and record `"resolution": {"kind": "fixed", "commit": "<sha>"}`, or record `{"kind": "dismissed", "reason": "..."}`.
2. Recheck, once: give a fresh subagent only the fixed blocking findings and the fix commits. It answers `resolved` or `open` per finding, written to `"recheck"`. It does not review anything else. There is no second recheck.
3. A finding still `open` after the recheck stays in the record. The pr-policy check makes the PR high risk, so a human decides.
4. Put the record in the PR description: `<!-- agentkit-review {...} -->` on one line in the Review section, with a short human-readable list above it.
