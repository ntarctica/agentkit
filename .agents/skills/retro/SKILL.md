---
name: retro
description: After a session that went badly. Fix the harness, not just the code.
---

# retro

1. Identify the first turn where the session diverged from the intended outcome.
2. Classify the cause: missing context, misleading tool output, slow or absent feedback, ambiguous brief, wrong design approved, model error.
3. Propose the smallest harness change that would have prevented it:
   - project fact → diff to `.agentkit/project.md`
   - general rule → diff to agentkit `kit/` (applies to all projects)
   - feedback gap → new or faster verb, gate or contract test
4. If the failure is reproducible, propose an eval task (`agentkit eval mine`).
5. Output diffs only. Do not apply without approval.
