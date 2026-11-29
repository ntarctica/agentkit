---
name: architecture
description: After the brief is resolved. Propose a design for human review before any tests or code.
---

# architecture

Input: resolved brief.

Produce, in this order:

1. Components: files and modules added, changed, removed.
2. Interfaces: signatures, schemas, routes, events. Exact types.
3. Data flow: request path or state transitions, one line per hop.
4. Boundary changes: externally observable behavior that changes. Mark breaking changes.
5. Alternatives: at least two, one line each, with the tradeoff that rejected them.
6. Risks: what could regress, what is unverifiable by `verbs/contract`.
7. Test plan: which boundary tests `acceptance` will write.

Use a diagram (Mermaid) only when data flow has more than three hops.

Post the design to the human. Stop. Revise on feedback. Proceed to `acceptance` only on explicit approval.

Do not commit the design. If a decision should outlive this change, add one line to `.agentkit/project.md` under Decisions.
